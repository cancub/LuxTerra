"""
GPU-accelerated Terrain Occlusion Engine using CuPy.
Dispatches parallel ray-marching across the local NVIDIA GPU (RTX 4070 Ti).
"""

import math
from typing import List, Optional, Tuple
import numpy as np

from ...interfaces.occlusion_engine import OcclusionEngine
from .cuda_kernels import (
    get_compiled_raymarch_kernel,
    get_compiled_dual_raymarch_kernel,
    get_compiled_ground_and_top_kernel,
    get_compiled_svf_kernel,
)
from .ray_math import (
    REFERENCE_TREE_PATH_M,
    calculate_ray_step,
    compute_canopy_shade_thresholds,
    compute_canopy_step_3d_m,
    validate_patch_slices,
)


class CuPyOcclusionEngine(OcclusionEngine):
    """
    High-performance GPU ray-marcher using compiled CUDA kernels via CuPy.
    Supports single-surface terrain, dual-surface terrain + canopy ray-marching,
    and 360-degree Horizon Sky View Factor (SVF) ambient occlusion.
    """

    def __init__(self):
        try:
            import cupy as cp
            self.cp = cp
            self.kernel = get_compiled_raymarch_kernel()
            self.dual_kernel = get_compiled_dual_raymarch_kernel()
            self.ground_and_top_kernel = get_compiled_ground_and_top_kernel()
            self.svf_kernel = get_compiled_svf_kernel()
            self._gpu_available = True
        except Exception as e:
            self._gpu_available = False
            raise RuntimeError(f"CuPy GPU acceleration initialization failed: {e}")

    def _validate_slices(self, elevation_grid: np.ndarray, patch_slice_y: slice, patch_slice_x: slice) -> Tuple[int, int, int, int]:
        return validate_patch_slices(elevation_grid, patch_slice_y, patch_slice_x)

    def _release_vram_pool(self) -> None:
        """Return unused CuPy memory pool blocks back to the GPU so idle VRAM is not hoarded."""
        try:
            self.cp.get_default_memory_pool().free_all_blocks()
            self.cp.get_default_pinned_memory_pool().free_all_blocks()
        except Exception:
            pass

    @staticmethod
    def _grid_dims(patch_W: int, patch_H: int) -> Tuple[Tuple[int, int, int], Tuple[int, int, int]]:
        block_dim = (16, 16, 1)
        grid_dim = (
            (patch_W + block_dim[0] - 1) // block_dim[0],
            (patch_H + block_dim[1] - 1) // block_dim[1],
            1,
        )
        return grid_dim, block_dim

    def compute_shadow_mask(
        self,
        elevation_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        solar_azimuth_deg: float,
        solar_elevation_deg: float,
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0
    ) -> np.ndarray:
        """
        Computes binary shadow mask for a single sun position.
        """
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(elevation_grid, patch_slice_y, patch_slice_x)
        ray_params = calculate_ray_step(solar_azimuth_deg, solar_elevation_deg, resolution_m, max_search_radius_m)

        if not ray_params.is_daylight:
            return np.zeros((patch_H, patch_W), dtype=np.uint8)

        cp = self.cp
        H, W = elevation_grid.shape

        try:
            d_elevation = cp.asarray(elevation_grid, dtype=cp.float32)
            d_mask = cp.empty((patch_H, patch_W), dtype=cp.uint8)

            grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

            self.kernel(
                grid_dim,
                block_dim,
                (
                    d_elevation,
                    d_mask,
                    np.int32(H),
                    np.int32(W),
                    np.int32(y_offset),
                    np.int32(x_offset),
                    np.int32(patch_H),
                    np.int32(patch_W),
                    np.float32(ray_params.step_dr),
                    np.float32(ray_params.step_dc),
                    np.float32(ray_params.tan_alpha),
                    np.float32(ray_params.step_dist),
                    np.int32(ray_params.max_steps),
                )
            )

            res = cp.asnumpy(d_mask)
            del d_elevation, d_mask
            return res
        finally:
            self._release_vram_pool()

    def compute_shadow_masks_batch(
        self,
        elevation_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0
    ) -> List[np.ndarray]:
        """
        Batch-computes shadow masks across multiple sun angles.
        Uploads elevation_grid to VRAM ONCE, minimizing PCIe host-to-device traffic.
        """
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(elevation_grid, patch_slice_y, patch_slice_x)
        cp = self.cp
        H, W = elevation_grid.shape

        try:
            # Single upload of elevation field to GPU
            d_elevation = cp.asarray(elevation_grid, dtype=cp.float32)
            d_mask = cp.empty((patch_H, patch_W), dtype=cp.uint8)

            grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

            results = []
            for azimuth, elevation in sun_angles:
                ray_params = calculate_ray_step(azimuth, elevation, resolution_m, max_search_radius_m)
                if not ray_params.is_daylight:
                    results.append(np.zeros((patch_H, patch_W), dtype=np.uint8))
                    continue

                self.kernel(
                    grid_dim,
                    block_dim,
                    (
                        d_elevation,
                        d_mask,
                        np.int32(H),
                        np.int32(W),
                        np.int32(y_offset),
                        np.int32(x_offset),
                        np.int32(patch_H),
                        np.int32(patch_W),
                        np.float32(ray_params.step_dr),
                        np.float32(ray_params.step_dc),
                        np.float32(ray_params.tan_alpha),
                        np.float32(ray_params.step_dist),
                        np.int32(ray_params.max_steps),
                    )
                )
                results.append(cp.asnumpy(d_mask))

            del d_elevation, d_mask
            return results
        finally:
            self._release_vram_pool()

    def compute_dual_shadow_mask(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        solar_azimuth_deg: float,
        solar_elevation_deg: float,
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        is_rooftop: bool = True,
        ground_stand_height_m: float = 1.5,
        include_tree_canopy: bool = True,
        top_of_canopy: bool = False
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        Computes dual binary shadow masks (terrain_mask, canopy_mask) for a single sun angle.
        - terrain_mask: 1 = unshaded by solid terrain, 0 = terrain shaded
        - canopy_mask: 1 = unshaded by tree canopy/structure, 0 = canopy shaded
        """
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(dtm_grid, patch_slice_y, patch_slice_x)
        ray_params = calculate_ray_step(solar_azimuth_deg, solar_elevation_deg, resolution_m, max_search_radius_m)

        if not ray_params.is_daylight:
            zeros = np.zeros((patch_H, patch_W), dtype=np.uint8)
            return zeros, zeros.copy()

        cp = self.cp
        H, W = dtm_grid.shape

        try:
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)
            d_terrain_mask = cp.empty((patch_H, patch_W), dtype=cp.uint8)
            d_canopy_mask = cp.empty((patch_H, patch_W), dtype=cp.uint8)

            grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

            step_3d_m = compute_canopy_step_3d_m(ray_params.step_dist, ray_params.tan_alpha)
            self.dual_kernel(
                grid_dim,
                block_dim,
                (
                    d_dtm,
                    d_dsm,
                    d_terrain_mask,
                    d_canopy_mask,
                    np.uintp(0),
                    np.int32(H),
                    np.int32(W),
                    np.int32(y_offset),
                    np.int32(x_offset),
                    np.int32(patch_H),
                    np.int32(patch_W),
                    np.float32(ray_params.step_dr),
                    np.float32(ray_params.step_dc),
                    np.float32(ray_params.tan_alpha),
                    np.float32(ray_params.step_dist),
                    np.float32(step_3d_m),
                    np.int32(ray_params.max_steps),
                    np.int32(1 if is_rooftop else 0),
                    np.float32(ground_stand_height_m),
                    np.int32(1 if include_tree_canopy else 0),
                    np.int32(1 if top_of_canopy else 0),
                )
            )

            res = cp.asnumpy(d_terrain_mask), cp.asnumpy(d_canopy_mask)
            del d_dtm, d_dsm, d_terrain_mask, d_canopy_mask
            return res
        finally:
            self._release_vram_pool()

    def compute_dual_shadow_masks_batch(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        is_rooftop: bool = True,
        ground_stand_height_m: float = 1.5,
        include_tree_canopy: bool = True,
        top_of_canopy: bool = False
    ) -> Tuple[List[np.ndarray], List[np.ndarray]]:
        t_list, c_list, _ = self.compute_dual_shadow_masks_with_path_batch(
            dtm_grid, dsm_grid, patch_slice_y, patch_slice_x, sun_angles,
            resolution_m, max_search_radius_m, is_rooftop, ground_stand_height_m,
            include_tree_canopy, top_of_canopy, include_path=False
        )
        return t_list, c_list

    def compute_dual_shadow_masks_with_path_batch(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        is_rooftop: bool = True,
        ground_stand_height_m: float = 1.5,
        include_tree_canopy: bool = True,
        top_of_canopy: bool = False,
        include_path: bool = True
    ) -> Tuple[List[np.ndarray], List[np.ndarray], List[np.ndarray]]:
        """
        Batch-computes dual shadow masks (and optional 3D canopy path length in meters)
        across multiple sun angles. Uploads both DTM and DSM fields to VRAM ONCE.
        """
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(dtm_grid, patch_slice_y, patch_slice_x)
        cp = self.cp
        H, W = dtm_grid.shape

        num_angles = len(sun_angles)
        if num_angles == 0:
            return [], [], []

        pixels_per_frame = max(1, patch_H * patch_W)
        batch_size = max(8, min(96, int((24 * 1024 * 1024) // pixels_per_frame)))

        t_list: List[np.ndarray] = []
        c_list: List[np.ndarray] = []
        p_list: List[np.ndarray] = []

        try:
            # Single upload of both DTM and DSM fields to GPU VRAM
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)
            grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

            for start in range(0, num_angles, batch_size):
                chunk = sun_angles[start:start + batch_size]
                n_c = len(chunk)
                d_terrain_batch = cp.zeros((n_c, patch_H, patch_W), dtype=cp.uint8)
                d_canopy_batch = cp.zeros((n_c, patch_H, patch_W), dtype=cp.uint8)
                d_path_batch = cp.zeros((n_c, patch_H, patch_W), dtype=cp.float32) if include_path else None

                for idx, (azimuth, elevation) in enumerate(chunk):
                    ray_params = calculate_ray_step(azimuth, elevation, resolution_m, max_search_radius_m)
                    if not ray_params.is_daylight:
                        continue

                    step_3d_m = compute_canopy_step_3d_m(ray_params.step_dist, ray_params.tan_alpha)
                    path_ptr = d_path_batch[idx] if include_path else np.uintp(0)

                    self.dual_kernel(
                        grid_dim,
                        block_dim,
                        (
                            d_dtm,
                            d_dsm,
                            d_terrain_batch[idx],
                            d_canopy_batch[idx],
                            path_ptr,
                            np.int32(H),
                            np.int32(W),
                            np.int32(y_offset),
                            np.int32(x_offset),
                            np.int32(patch_H),
                            np.int32(patch_W),
                            np.float32(ray_params.step_dr),
                            np.float32(ray_params.step_dc),
                            np.float32(ray_params.tan_alpha),
                            np.float32(ray_params.step_dist),
                            np.float32(step_3d_m),
                            np.int32(ray_params.max_steps),
                            np.int32(1 if is_rooftop else 0),
                            np.float32(ground_stand_height_m),
                            np.int32(1 if include_tree_canopy else 0),
                            np.int32(1 if top_of_canopy else 0),
                        )
                    )

                h_terrain = cp.asnumpy(d_terrain_batch)
                h_canopy = cp.asnumpy(d_canopy_batch)
                h_path = cp.asnumpy(d_path_batch) if include_path else None
                del d_terrain_batch, d_canopy_batch, d_path_batch
                self._release_vram_pool()

                t_list.extend(h_terrain[i] for i in range(n_c))
                c_list.extend(h_canopy[i] for i in range(n_c))
                if include_path and h_path is not None:
                    p_list.extend(h_path[i] for i in range(n_c))

            del d_dtm, d_dsm
        finally:
            self._release_vram_pool()

        return t_list, c_list, p_list

    def _launch_ground_and_top_batch(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        ground_stand_height_m: float = 1.5,
        d_dtm=None,
        d_dsm=None,
    ):
        """Launches the single-pass ground/top-of-canopy kernel and returns GPU arrays."""
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(dtm_grid, patch_slice_y, patch_slice_x)
        cp = self.cp
        H, W = dtm_grid.shape

        if d_dtm is None:
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
        if d_dsm is None:
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)

        grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

        num_angles = len(sun_angles)
        d_g_t = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.uint8)
        d_g_c = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.uint8)
        d_g_p = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.float32)
        d_t_t = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.uint8)
        d_t_c = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.uint8)
        d_t_p = cp.zeros((num_angles, patch_H, patch_W), dtype=cp.float32)

        for idx, (azimuth, elevation) in enumerate(sun_angles):
            ray_params = calculate_ray_step(azimuth, elevation, resolution_m, max_search_radius_m)
            if not ray_params.is_daylight:
                continue

            step_3d_m = compute_canopy_step_3d_m(ray_params.step_dist, ray_params.tan_alpha)
            self.ground_and_top_kernel(
                grid_dim,
                block_dim,
                (
                    d_dtm,
                    d_dsm,
                    d_g_t[idx],
                    d_g_c[idx],
                    d_g_p[idx],
                    d_t_t[idx],
                    d_t_c[idx],
                    d_t_p[idx],
                    np.int32(H),
                    np.int32(W),
                    np.int32(y_offset),
                    np.int32(x_offset),
                    np.int32(patch_H),
                    np.int32(patch_W),
                    np.float32(ray_params.step_dr),
                    np.float32(ray_params.step_dc),
                    np.float32(ray_params.tan_alpha),
                    np.float32(ray_params.step_dist),
                    np.float32(step_3d_m),
                    np.int32(ray_params.max_steps),
                    np.float32(ground_stand_height_m),
                )
            )

        return d_g_t, d_g_c, d_g_p, d_t_t, d_t_c, d_t_p

    def compute_ground_and_top_shadow_masks_batch(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        ground_stand_height_m: float = 1.5,
    ) -> Tuple[List[np.ndarray], List[np.ndarray], List[np.ndarray], List[np.ndarray], List[np.ndarray], List[np.ndarray]]:
        """
        Single-pass GPU ray-march computing both ground-level and top-of-canopy
        dual shadow masks and cumulative 3D canopy path lengths in one VRAM pass.
        """
        cp = self.cp
        num_angles = len(sun_angles)
        if num_angles == 0:
            return ([], [], [], [], [], [])

        batch_size = 96
        out_g_t: List[np.ndarray] = []
        out_g_c: List[np.ndarray] = []
        out_g_p: List[np.ndarray] = []
        out_t_t: List[np.ndarray] = []
        out_t_c: List[np.ndarray] = []
        out_t_p: List[np.ndarray] = []

        try:
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)
            for start in range(0, num_angles, batch_size):
                chunk = sun_angles[start:start + batch_size]
                d_g_t, d_g_c, d_g_p, d_t_t, d_t_c, d_t_p = self._launch_ground_and_top_batch(
                    dtm_grid, dsm_grid, patch_slice_y, patch_slice_x, chunk,
                    resolution_m, max_search_radius_m, ground_stand_height_m,
                    d_dtm=d_dtm, d_dsm=d_dsm,
                )
                h_g_t = cp.asnumpy(d_g_t)
                h_g_c = cp.asnumpy(d_g_c)
                h_g_p = cp.asnumpy(d_g_p)
                h_t_t = cp.asnumpy(d_t_t)
                h_t_c = cp.asnumpy(d_t_c)
                h_t_p = cp.asnumpy(d_t_p)
                del d_g_t, d_g_c, d_g_p, d_t_t, d_t_c, d_t_p
                self._release_vram_pool()

                n_c = len(chunk)
                out_g_t.extend(h_g_t[i] for i in range(n_c))
                out_g_c.extend(h_g_c[i] for i in range(n_c))
                out_g_p.extend(h_g_p[i] for i in range(n_c))
                out_t_t.extend(h_t_t[i] for i in range(n_c))
                out_t_c.extend(h_t_c[i] for i in range(n_c))
                out_t_p.extend(h_t_p[i] for i in range(n_c))
        finally:
            self._release_vram_pool()

        return (out_g_t, out_g_c, out_g_p, out_t_t, out_t_c, out_t_p)

    def compute_ground_and_top_sim_batch(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        sun_angles: List[Tuple[float, float]],
        canopy_transmittance: float,
        resolution_m: float = 1.0,
        max_search_radius_m: float = 1000.0,
        ground_stand_height_m: float = 1.5,
        reference_path_m: float = REFERENCE_TREE_PATH_M,
        clip_mask: Optional[np.ndarray] = None,
    ) -> Tuple[List[np.ndarray], List[np.ndarray], List[np.ndarray], np.ndarray, List[np.ndarray], List[np.ndarray], np.ndarray]:
        """
        Chunked single-pass GPU ray-march + Beer-Lambert transmittance and 4-bit nibble-packed
        shade-level quantization. Bounds peak VRAM usage well within GPU memory limits and
        guarantees VRAM pool release via try/finally.
        """
        cp = self.cp
        num_angles = len(sun_angles)
        patch_h = patch_slice_y.stop - patch_slice_y.start
        patch_w = patch_slice_x.stop - patch_slice_x.start
        packed_cols = (patch_h * patch_w + 1) // 2

        if num_angles == 0:
            empty_lvl = np.zeros((0, packed_cols), dtype=np.uint8)
            return ([], [], [], empty_lvl, [], [], empty_lvl.copy())

        tau = float(canopy_transmittance)
        thresholds = compute_canopy_shade_thresholds(tau, reference_path_m) if (0.0 < tau < 1.0) else ()
        mu = cp.float32(-math.log(tau) / max(0.5, float(reference_path_m))) if (0.0 < tau < 1.0) else None

        # Adaptive chunk size targeting <= ~250 MB VRAM per chunk
        pixels_per_frame = max(1, patch_h * patch_w)
        batch_size = max(8, min(96, int((16 * 1024 * 1024) // pixels_per_frame)))

        out_g_t: List[np.ndarray] = []
        out_g_c: List[np.ndarray] = []
        out_g_tau: List[np.ndarray] = []
        out_g_lvl = np.empty((num_angles, packed_cols), dtype=np.uint8)
        out_t_t: List[np.ndarray] = []
        out_t_c: List[np.ndarray] = []
        out_t_lvl = np.empty((num_angles, packed_cols), dtype=np.uint8)

        d_outside = None
        try:
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)
            if clip_mask is not None:
                d_outside = ~cp.asarray(clip_mask, dtype=cp.bool_)

            for start in range(0, num_angles, batch_size):
                chunk = sun_angles[start:start + batch_size]
                n_c = len(chunk)
                d_g_t, d_g_c, d_g_p, d_t_t, d_t_c, d_t_p = self._launch_ground_and_top_batch(
                    dtm_grid, dsm_grid, patch_slice_y, patch_slice_x, chunk,
                    resolution_m, max_search_radius_m, ground_stand_height_m,
                    d_dtm=d_dtm, d_dsm=d_dsm,
                )

                if tau >= 1.0:
                    d_g_tau = cp.ones(d_g_p.shape, dtype=cp.float32)
                    d_g_lvl = cp.zeros(d_g_p.shape, dtype=cp.uint8)
                    d_t_lvl = cp.zeros(d_t_p.shape, dtype=cp.uint8)
                elif tau <= 0.0:
                    d_g_tau = cp.where(d_g_p > 0.0, cp.float32(0.0), cp.float32(1.0)).astype(cp.float32)
                    d_g_lvl = cp.where(d_g_p > 0.0, cp.uint8(7), cp.uint8(0)).astype(cp.uint8)
                    d_t_lvl = cp.where(d_t_p > 0.0, cp.uint8(7), cp.uint8(0)).astype(cp.uint8)
                else:
                    d_g_tau = cp.exp(-mu * cp.maximum(d_g_p, cp.float32(0.0))).astype(cp.float32)
                    d_g_lvl = cp.zeros(d_g_p.shape, dtype=cp.uint8)
                    d_t_lvl = cp.zeros(d_t_p.shape, dtype=cp.uint8)
                    for thresh in thresholds:
                        t_val = cp.float32(thresh)
                        d_g_lvl += (d_g_p > t_val).astype(cp.uint8)
                        d_t_lvl += (d_t_p > t_val).astype(cp.uint8)

                if d_outside is not None:
                    d_g_lvl[:, d_outside] = 0
                    d_t_lvl[:, d_outside] = 0

                def _nibble_pack(arr_3d):
                    flat = arr_3d.reshape(n_c, -1)
                    if flat.shape[1] & 1:
                        flat = cp.pad(flat, ((0, 0), (0, 1)), mode="constant")
                    return ((flat[:, 0::2] << 4) | flat[:, 1::2]).astype(cp.uint8)

                d_g_lvl_packed = _nibble_pack(d_g_lvl)
                d_t_lvl_packed = _nibble_pack(d_t_lvl)
                del d_g_p, d_t_p, d_g_lvl, d_t_lvl

                h_g_t = cp.asnumpy(d_g_t)
                h_g_c = cp.asnumpy(d_g_c)
                h_g_tau = cp.asnumpy(d_g_tau)
                h_g_lvl = cp.asnumpy(d_g_lvl_packed)
                h_t_t = cp.asnumpy(d_t_t)
                h_t_c = cp.asnumpy(d_t_c)
                h_t_lvl = cp.asnumpy(d_t_lvl_packed)
                del d_g_t, d_g_c, d_g_tau, d_g_lvl_packed, d_t_t, d_t_c, d_t_lvl_packed
                self._release_vram_pool()

                out_g_t.extend(h_g_t[i] for i in range(n_c))
                out_g_c.extend(h_g_c[i] for i in range(n_c))
                out_g_tau.extend(h_g_tau[i] for i in range(n_c))
                out_g_lvl[start:start + n_c] = h_g_lvl
                out_t_t.extend(h_t_t[i] for i in range(n_c))
                out_t_c.extend(h_t_c[i] for i in range(n_c))
                out_t_lvl[start:start + n_c] = h_t_lvl
        finally:
            if d_outside is not None:
                del d_outside
            self._release_vram_pool()

        return (out_g_t, out_g_c, out_g_tau, out_g_lvl, out_t_t, out_t_c, out_t_lvl)

    def compute_sky_view_factor(
        self,
        dtm_grid: np.ndarray,
        dsm_grid: np.ndarray,
        patch_slice_y: slice,
        patch_slice_x: slice,
        resolution_m: float = 1.0,
        max_search_radius_m: float = 500.0,
        num_azimuths: int = 32,
        is_rooftop: bool = False,
        ground_stand_height_m: float = 1.5,
        include_tree_canopy: bool = True,
        canopy_transmittance: float = 0.15,
        roi_mask: np.ndarray | None = None,
    ) -> np.ndarray:
        """
        Computes a 2D Sky View Factor (SVF) map in [0.05, 1.0] across the patch on GPU.
        Integrates horizon elevation angles across `num_azimuths` directions around 360 degrees.
        """
        patch_H, patch_W, y_offset, x_offset = self._validate_slices(dtm_grid, patch_slice_y, patch_slice_x)
        cp = self.cp
        H, W = dtm_grid.shape

        max_steps = max(2, int(np.ceil(max_search_radius_m / max(0.1, resolution_m))))

        try:
            d_dtm = cp.asarray(dtm_grid, dtype=cp.float32)
            d_dsm = cp.asarray(dsm_grid, dtype=cp.float32)
            d_svf = cp.empty((patch_H, patch_W), dtype=cp.float32)
            if roi_mask is not None and roi_mask.shape == (patch_H, patch_W):
                d_roi = cp.asarray(roi_mask, dtype=cp.uint8)
                has_roi = np.int32(1)
            else:
                d_roi = cp.empty((1,), dtype=cp.uint8)
                has_roi = np.int32(0)

            grid_dim, block_dim = self._grid_dims(patch_W, patch_H)

            self.svf_kernel(
                grid_dim,
                block_dim,
                (
                    d_dtm,
                    d_dsm,
                    d_svf,
                    np.int32(H),
                    np.int32(W),
                    np.int32(y_offset),
                    np.int32(x_offset),
                    np.int32(patch_H),
                    np.int32(patch_W),
                    np.int32(max(4, num_azimuths)),
                    np.int32(max_steps),
                    np.float32(resolution_m),
                    np.int32(1 if is_rooftop else 0),
                    np.float32(ground_stand_height_m),
                    np.int32(1 if include_tree_canopy else 0),
                    np.float32(canopy_transmittance),
                    d_roi,
                    has_roi,
                )
            )

            res = cp.asnumpy(d_svf)
            del d_dtm, d_dsm, d_svf, d_roi
            return res
        finally:
            self._release_vram_pool()
