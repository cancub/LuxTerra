"""
Simulation Orchestrator Service.
Coordinates elevation extraction, vectorized solar geometry, batch GPU ray-marching,
PV yield conversion, and daily integration.
"""

from typing import Optional, List
from datetime import datetime, date, time
import base64
import math
import threading
import zoneinfo
import numpy as np
import pandas as pd
import pvlib

from ..schemas.simulate import (
    SimulateRequest,
    SimulateResponse,
    SimulateMetadata,
    DailySummary,
    TimestepMetric,
    SolarPotentialSummary,
    AnnualSimulateRequest,
    AnnualSimulateResponse,
    MonthlyYieldEntry,
)
from ..schemas.domain import PVConfig, DeploymentMode, CloudOptimalTiltEntry
from ..constants import DEFAULT_TIMEZONE
from ..interfaces.elevation_source import ElevationProvider
from ..interfaces.solar_engine import SolarEngine
from ..interfaces.occlusion_engine import OcclusionEngine
from .elevation.geo_utils import transform_geometry, get_transformer
from .serializer import encode_masks_batch, encode_mask_bitmask
from .elevation.roof_mesh import rasterize_custom_roof_heights
from .solar.phenology import (
    calculate_canopy_transmittance,
    SUMMER_DIFFUSE,
    WINTER_DIFFUSE,
    WINTER_TRANSMITTANCE_BY_COVER,
)
from .solar.cloud_model import (
    cloud_direct_transmittance,
    apply_cloud_cover_to_irradiance,
    decompose_anisotropic_cloud_irradiance,
)
from .solar.quebec_climatology import (
    MONTH_LABELS,
    MONTH_DAYS,
    compute_fixed_annual_tilt,
    get_monthly_cloud_and_snow,
)
from ..telemetry import with_span
from .occlusion.ray_math import compute_canopy_transmittance_grid, quantize_canopy_shade_levels
from .pv.packing_engine import PVPackingEngine
from .pv.self_shading import (
    CELL_ROWS,
    CELL_COLS,
    calculate_array_self_shading_fraction,
    has_south_rack_obstruction,
    calculate_module_rack_sky_view_factor,
    compute_split_halfcut_modules_batch,
)

TZ_QUEBEC = zoneinfo.ZoneInfo(DEFAULT_TIMEZONE)
_SIMULATION_SEMAPHORE = threading.Semaphore(1)


class SimulationCancelledError(Exception):
    """Raised when an in-flight simulation is cancelled because the HTTP client disconnected."""


def _check_cancelled(cancel_event: Optional[threading.Event]) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise SimulationCancelledError("Simulation cancelled: client disconnected")


def compute_building_roof_heights(
    xs_2d: np.ndarray,
    ys_2d: np.ndarray,
    mask: np.ndarray,
    spec,
) -> np.ndarray:
    """
    Computes height above ground (meters) for every pixel inside `mask` for a
    parametric 3D building footprint.
    xs_2d, ys_2d are metric Easting / Northing coordinate arrays matching mask.shape.
    """
    eave_h = float(getattr(spec, "eave_height_m", 6.0) or 6.0)
    roof_type = str(getattr(spec, "roof_type", "gable") or "gable")
    pitch_deg = float(getattr(spec, "roof_pitch_deg", 30.0) or 0.0)
    az_deg = float(getattr(spec, "ridge_azimuth_deg", 0.0) or 0.0)

    heights = np.zeros_like(xs_2d, dtype=np.float64)
    if not np.any(mask):
        return heights

    if roof_type == "flat" or pitch_deg <= 0.1:
        heights[mask] = eave_h
        return heights

    # Ridge unit vector (u along ridge, v perpendicular to ridge)
    # Azimuth is clockwise from North (+y): ux = sin(az), uy = cos(az)
    az_rad = math.radians(az_deg)
    ux, uy = math.sin(az_rad), math.cos(az_rad)
    vx, vy = uy, -ux

    mx = xs_2d[mask]
    my = ys_2d[mask]
    u = mx * ux + my * uy
    v = mx * vx + my * vy

    u_min, u_max = float(np.min(u)), float(np.max(u))
    v_min, v_max = float(np.min(v)), float(np.max(v))
    u_mid = 0.5 * (u_min + u_max)
    v_mid = 0.5 * (v_min + v_max)
    half_l = max(0.5, 0.5 * (u_max - u_min))
    half_w = max(0.5, 0.5 * (v_max - v_min))
    tan_p = math.tan(math.radians(min(65.0, max(0.0, pitch_deg))))

    if roof_type == "shed":
        # Linear slope across v from v_min (eave) to v_max (high wall)
        rise = np.maximum(0.0, v - v_min) * tan_p
        z_vals = eave_h + np.minimum(rise, 25.0)
    elif roof_type == "gable":
        dist_from_eave = np.maximum(0.0, half_w - np.abs(v - v_mid))
        z_vals = eave_h + np.minimum(dist_from_eave * tan_p, 25.0)
    elif roof_type == "hip":
        dist_v = np.maximum(0.0, half_w - np.abs(v - v_mid))
        dist_u = np.maximum(0.0, half_l - np.abs(u - u_mid))
        dist_from_eave = np.minimum(dist_v, dist_u)
        z_vals = eave_h + np.minimum(dist_from_eave * tan_p, 25.0)
    elif roof_type == "gambrel":
        # Classic barn-style dual-slope roof: steep lower 45%, gentler upper 55%
        lower_tan = math.tan(math.radians(min(68.0, pitch_deg + 24.0)))
        upper_tan = math.tan(math.radians(max(8.0, pitch_deg - 10.0)))
        d = np.maximum(0.0, half_w - np.abs(v - v_mid))
        break_d = 0.45 * half_w
        lower_rise = np.minimum(d, break_d) * lower_tan
        upper_rise = np.maximum(0.0, d - break_d) * upper_tan
        z_vals = eave_h + np.minimum(lower_rise + upper_rise, 25.0)
    elif roof_type == "a_frame":
        # Low knee-wall at eaves rising steeply to peak
        knee_h = min(eave_h, 1.2)
        a_tan = math.tan(math.radians(max(45.0, min(68.0, pitch_deg + 15.0))))
        dist_from_eave = np.maximum(0.0, half_w - np.abs(v - v_mid))
        z_vals = knee_h + np.minimum(dist_from_eave * a_tan, 25.0)
    else:
        z_vals = np.full_like(u, eave_h, dtype=np.float64)

    heights[mask] = z_vals
    return heights


def _compute_heightfield_roof_normals(
    roof_h: np.ndarray,
    mask: np.ndarray,
    dx: float,
    dy: float,
) -> np.ndarray:
    """
    Compute per-pixel upward unit normals (nx, ny, nz) with nz > 0 from a
    2D roof heightfield `roof_h` inside `mask`, using only in-mask neighbors
    so footprint boundary cliffs do not corrupt edge slopes.
    """
    h, w = roof_h.shape
    normals = np.zeros((h, w, 3), dtype=np.float32)
    normals[:, :, 2] = 1.0
    if not np.any(mask) or dx <= 0 or dy <= 0:
        return normals

    dz_dx = np.zeros((h, w), dtype=np.float64)
    dz_dy = np.zeros((h, w), dtype=np.float64)

    # East-West gradient (+x = right / increasing col)
    has_l = np.zeros((h, w), dtype=bool)
    has_r = np.zeros((h, w), dtype=bool)
    if w > 1:
        has_l[:, 1:] = mask[:, :-1]
        has_r[:, :-1] = mask[:, 1:]
        both_x = mask & has_l & has_r
        left_only = mask & has_l & (~has_r)
        right_only = mask & (~has_l) & has_r
        if np.any(both_x):
            dz_dx[both_x] = (roof_h[:, 2:][both_x[:, 1:-1]] - roof_h[:, :-2][both_x[:, 1:-1]]) / (2.0 * dx)
        if np.any(left_only):
            dz_dx[left_only] = (roof_h[left_only] - np.roll(roof_h, 1, axis=1)[left_only]) / dx
        if np.any(right_only):
            dz_dx[right_only] = (np.roll(roof_h, -1, axis=1)[right_only] - roof_h[right_only]) / dx

    # North-South gradient (+y = up / decreasing row)
    has_u = np.zeros((h, w), dtype=bool)
    has_d = np.zeros((h, w), dtype=bool)
    if h > 1:
        has_u[1:, :] = mask[:-1, :]
        has_d[:-1, :] = mask[1:, :]
        both_y = mask & has_u & has_d
        up_only = mask & has_u & (~has_d)
        down_only = mask & (~has_u) & has_d
        if np.any(both_y):
            dz_dy[both_y] = (roof_h[:-2, :][both_y[1:-1, :]] - roof_h[2:, :][both_y[1:-1, :]]) / (2.0 * dy)
        if np.any(up_only):
            dz_dy[up_only] = (np.roll(roof_h, 1, axis=0)[up_only] - roof_h[up_only]) / dy
        if np.any(down_only):
            dz_dy[down_only] = (roof_h[down_only] - np.roll(roof_h, -1, axis=0)[down_only]) / dy

    nx = -dz_dx[mask]
    ny = -dz_dy[mask]
    nz = np.ones_like(nx)
    norm = np.sqrt(nx * nx + ny * ny + nz * nz)
    norm = np.maximum(norm, 1e-6)
    normals[mask, 0] = (nx / norm).astype(np.float32)
    normals[mask, 1] = (ny / norm).astype(np.float32)
    normals[mask, 2] = (nz / norm).astype(np.float32)
    return normals


def _apply_shade_overrides(
    dtm_grid: np.ndarray,
    dsm_grid: np.ndarray,
    chm_grid: Optional[np.ndarray],
    geo_info: dict,
    overrides: list,
    return_roof_normals: bool = False,
):
    """Apply polygon (or legacy circular) geology/canopy overrides onto writable copies of the elevation grids."""
    import rasterio
    import rasterio.features
    from shapely.geometry import Polygon as ShapelyPolygon

    dtm = dtm_grid.copy()
    dsm = dsm_grid.copy()
    chm = chm_grid.copy() if chm_grid is not None else None
    roof_mask_full = np.zeros(dtm.shape, dtype=bool) if return_roof_normals else None
    roof_normals_full = np.zeros((*dtm.shape, 3), dtype=np.float32) if return_roof_normals else None
    if roof_normals_full is not None:
        roof_normals_full[:, :, 2] = 1.0

    h, w = dtm.shape
    b_min_x, b_min_y, b_max_x, b_max_y = geo_info["buffered_bounds_metric"]
    dx = (b_max_x - b_min_x) / w
    dy = (b_max_y - b_min_y) / h
    transformer = get_transformer("EPSG:4326", geo_info["target_crs"])

    for ov in overrides:
        if getattr(ov, "polygon", None):
            poly_xy = [transformer.transform(float(pt[0]), float(pt[1])) for pt in ov.polygon]
            if len(poly_xy) < 3:
                continue
            xs_poly = [p[0] for p in poly_xy]
            ys_poly = [p[1] for p in poly_xy]
            min_x, max_x = min(xs_poly), max(xs_poly)
            min_y, max_y = min(ys_poly), max(ys_poly)

            c0 = max(0, int(np.floor((min_x - b_min_x) / dx)))
            c1 = min(w, int(np.ceil((max_x - b_min_x) / dx)))
            r0 = max(0, int(np.floor((b_max_y - max_y) / dy)))
            r1 = min(h, int(np.ceil((b_max_y - min_y) / dy)))
            if c1 <= c0 or r1 <= r0:
                continue

            sub_transform = rasterio.Affine(dx, 0.0, b_min_x + c0 * dx, 0.0, -dy, b_max_y - r0 * dy)
            mask = rasterio.features.rasterize(
                [ShapelyPolygon(poly_xy)],
                out_shape=(r1 - r0, c1 - c0),
                transform=sub_transform,
                fill=0,
                default_value=1,
                dtype=np.uint8,
            ).astype(bool)
        else:
            lon, lat = float(ov.center[0]), float(ov.center[1])
            r_m = float(ov.radius_m)
            cx, cy = transformer.transform(lon, lat)

            c0 = max(0, int(np.floor((cx - r_m - b_min_x) / dx)))
            c1 = min(w, int(np.ceil((cx + r_m - b_min_x) / dx)))
            r0 = max(0, int(np.floor((b_max_y - (cy + r_m)) / dy)))
            r1 = min(h, int(np.ceil((b_max_y - (cy - r_m)) / dy)))
            if c1 <= c0 or r1 <= r0:
                continue

            xs = b_min_x + (np.arange(c0, c1, dtype=np.float64) + 0.5) * dx
            ys = b_max_y - (np.arange(r0, r1, dtype=np.float64) + 0.5) * dy
            dist_sq = (xs[None, :] - cx) ** 2 + (ys[:, None] - cy) ** 2
            mask = dist_sq <= (r_m * r_m)

        if not np.any(mask):
            continue

        dtm_sub = dtm[r0:r1, c0:c1]
        dsm_sub = dsm[r0:r1, c0:c1]
        if ov.type == "to_geology":
            dtm_sub[mask] = np.maximum(dtm_sub[mask], dsm_sub[mask])
        elif ov.type == "building":
            spec = getattr(ov, "building", None)
            b_mode = getattr(spec, "mode", "from_canopy") if spec is not None else "from_canopy"
            if spec is not None and b_mode == "custom_mesh" and getattr(spec, "mesh_vertices", None):
                xs_1d = b_min_x + (np.arange(c0, c1, dtype=np.float64) + 0.5) * dx
                ys_1d = b_max_y - (np.arange(r0, r1, dtype=np.float64) + 0.5) * dy
                xs_2d, ys_2d = np.meshgrid(xs_1d, ys_1d)
                anchor_ll = getattr(spec, "anchor_lng_lat", None)
                if anchor_ll and len(anchor_ll) >= 2:
                    ax_m, ay_m = transformer.transform(float(anchor_ll[0]), float(anchor_ll[1]))
                else:
                    ax_m = 0.5 * (min_x + max_x)
                    ay_m = 0.5 * (min_y + max_y)
                if return_roof_normals:
                    roof_mask, roof_h, roof_n = rasterize_custom_roof_heights(
                        xs_2d, ys_2d, spec, ax_m, ay_m, return_normals=True
                    )
                else:
                    roof_mask, roof_h = rasterize_custom_roof_heights(xs_2d, ys_2d, spec, ax_m, ay_m)
                    roof_n = None
                eff_mask = roof_mask if np.any(roof_mask) else mask
                base_z = float(np.median(dtm_sub[eff_mask]))
                target_z = base_z + roof_h
                dtm_sub[eff_mask] = np.maximum(dtm_sub[eff_mask], target_z[eff_mask])
                dsm_sub[eff_mask] = np.maximum(dsm_sub[eff_mask], dtm_sub[eff_mask])
                if roof_mask_full is not None and roof_normals_full is not None:
                    roof_mask_full[r0:r1, c0:c1][eff_mask] = True
                    if roof_n is not None and np.any(roof_mask):
                        roof_normals_full[r0:r1, c0:c1][roof_mask] = roof_n[roof_mask]
            elif spec is not None and b_mode == "simulated":
                xs_1d = b_min_x + (np.arange(c0, c1, dtype=np.float64) + 0.5) * dx
                ys_1d = b_max_y - (np.arange(r0, r1, dtype=np.float64) + 0.5) * dy
                xs_2d, ys_2d = np.meshgrid(xs_1d, ys_1d)
                base_z = float(np.median(dtm_sub[mask]))
                roof_h = compute_building_roof_heights(xs_2d, ys_2d, mask, spec)
                target_z = base_z + roof_h
                dtm_sub[mask] = np.maximum(dtm_sub[mask], target_z[mask])
                dsm_sub[mask] = dtm_sub[mask]
                if roof_mask_full is not None and roof_normals_full is not None:
                    roof_mask_full[r0:r1, c0:c1][mask] = True
                    roof_n = _compute_heightfield_roof_normals(roof_h, mask, dx, dy)
                    roof_normals_full[r0:r1, c0:c1][mask] = roof_n[mask]
            elif spec is not None and getattr(spec, "use_denoised_roof", False):
                from .elevation.roof_analyzer import evaluate_denoised_roof_heights, _erode_mask_once, MIN_ERODED_PIXELS
                ridge_xy = None
                raw_ridge = getattr(spec, "ridge_line", None)
                if raw_ridge and len(raw_ridge) >= 2:
                    eroded = _erode_mask_once(mask)
                    work_m = eroded if int(np.sum(eroded)) >= MIN_ERODED_PIXELS else mask
                    wr, wc = np.nonzero(work_m)
                    mean_x = b_min_x + (c0 + float(np.mean(wc)) + 0.5) * dx
                    mean_y = b_max_y - (r0 + float(np.mean(wr)) + 0.5) * dy
                    ridge_xy = []
                    for pt in raw_ridge:
                        rx, ry = transformer.transform(float(pt[0]), float(pt[1]))
                        ridge_xy.append((rx - mean_x, ry - mean_y))
                denoised_h = evaluate_denoised_roof_heights(
                    dsm_sub, dtm_sub, mask, dx_m=dx, dy_m=dy, ridge_line_xy=ridge_xy
                )
                if denoised_h is not None:
                    base_z = float(np.median(dtm_sub[mask]))
                    target_z = base_z + denoised_h
                    dtm_sub[mask] = np.maximum(dtm_sub[mask], target_z[mask])
                    dsm_sub[mask] = dtm_sub[mask]
                else:
                    dtm_sub[mask] = np.maximum(dtm_sub[mask], dsm_sub[mask])
            else:
                dtm_sub[mask] = np.maximum(dtm_sub[mask], dsm_sub[mask])
        elif ov.type in ("remove_canopy", "already_cleared"):
            dsm_sub[mask] = dtm_sub[mask]

        if chm is not None:
            chm[r0:r1, c0:c1][mask] = 0.0

    if return_roof_normals:
        return dtm, dsm, chm, roof_mask_full, roof_normals_full
    return dtm, dsm, chm


def _optimize_row_tilts(
    layout,
    tables_by_row: dict,
    distinct_rows: list,
    discrete_modules: list,
    svf_grid: np.ndarray,
    daylight_angles: list,
    daylight_irradiance: list,
    daylight_masks: list,
    daylight_canopy_masks: list,
    daylight_canopy_transmittance: list,
    has_canopy: bool,
    canopy_transmittance: float,
    clear_sky_irradiance: Optional[list] = None,
    return_cloud_schedule: bool = False,
):
    """
    Optimize panel tilt per row (south-to-north) against full-day energy including
    terrain/canopy shading, row-to-row self-shading, and diffuse sky-view factor.
    Returns {row_index: optimal_tilt_deg}, or (row_tilts, cloud_optimal_tilts) when
    return_cloud_schedule=True.
    """
    if not distinct_rows or not daylight_angles or not daylight_irradiance or not discrete_modules:
        fallback = {r: 30.0 for r in distinct_rows}
        return (fallback, []) if return_cloud_schedule else fallback

    base_irr = clear_sky_irradiance if clear_sky_irradiance is not None else daylight_irradiance
    az_arr = np.array([a.azimuth_deg for a in daylight_angles], dtype=np.float64)
    el_arr = np.array([a.elevation_deg for a in daylight_angles], dtype=np.float64)
    zen_arr = np.array([a.zenith_deg for a in daylight_angles], dtype=np.float64)
    dni_arr = np.array([ir.dni_w_m2 for ir in base_irr], dtype=np.float64)
    dhi_arr = np.array([ir.dhi_w_m2 for ir in base_irr], dtype=np.float64)

    n_t = len(daylight_angles)
    az_delta_rad = np.radians(az_arr - 180.0)
    cos_az_delta = np.cos(az_delta_rad)
    tan_az_delta = np.where(cos_az_delta > 0.001, np.tan(az_delta_rad), 0.0)
    tan_alpha_p = np.where(
        (el_arr > 0.0) & (cos_az_delta > 0.001),
        np.tan(np.radians(el_arr)) / np.maximum(cos_az_delta, 1e-6),
        0.0
    )

    # Precompute per-module split/half-cut terrain + canopy direct transmission tau_lo[m, t], tau_hi[m, t]
    # Each half (lower 6 rows, upper 6 rows) has 3 two-column substrings; each substring's direct
    # transmission is 0 if any cell is terrain-shaded, else min(canopy_tau) across its 12 cells.
    n_mods = len(discrete_modules)
    all_cell_rows = np.stack([m["cell_rows"] for m in discrete_modules], axis=0)  # (n_mods, 12, 6)
    all_cell_cols = np.stack([m["cell_cols"] for m in discrete_modules], axis=0)  # (n_mods, 12, 6)
    tau_lo = np.ones((n_mods, n_t), dtype=np.float64)
    tau_hi = np.ones((n_mods, n_t), dtype=np.float64)

    for t_idx in range(n_t):
        t_lit = (daylight_masks[t_idx][all_cell_rows, all_cell_cols] > 0)  # (n_mods, 12, 6)
        if has_canopy and daylight_canopy_transmittance and t_idx < len(daylight_canopy_transmittance):
            c_tau = daylight_canopy_transmittance[t_idx][all_cell_rows, all_cell_cols]
        elif has_canopy and daylight_canopy_masks and t_idx < len(daylight_canopy_masks):
            c_lit = daylight_canopy_masks[t_idx][all_cell_rows, all_cell_cols] > 0
            c_tau = np.where(c_lit, 1.0, canopy_transmittance)
        else:
            c_tau = np.ones((n_mods, CELL_ROWS, CELL_COLS), dtype=np.float64)

        # Reshape (n_mods, 2 halves, 6 rows, 3 substrings, 2 cols)
        lit_sub = t_lit.reshape(n_mods, 2, 6, 3, 2).all(axis=(2, 4))  # (n_mods, 2, 3)
        tau_sub = c_tau.reshape(n_mods, 2, 6, 3, 2).min(axis=(2, 4))  # (n_mods, 2, 3)
        eff_sub = np.where(lit_sub, tau_sub, 0.0)
        # Half-module receives mean of its 3 substrings (each substring = 1/6 of module -> * 0.5 below)
        tau_lo[:, t_idx] = eff_sub[:, 0, :].mean(axis=1)
        tau_hi[:, t_idx] = eff_sub[:, 1, :].mean(axis=1)

    # Precompute for each module whether it has a south obstruction at each timestep
    south_obs_mat = np.zeros((n_mods, n_t), dtype=bool)
    row_pitch_m = float(layout.row_pitch_m or 10.0)
    for m_idx, mod in enumerate(discrete_modules):
        if mod["is_front_row"] or not mod["south_tables"]:
            continue
        obs = has_south_rack_obstruction(
            mod["center_lon"],
            mod["center_lat"],
            row_pitch_m,
            tan_az_delta,
            mod["south_tables"],
        )
        south_obs_mat[m_idx] = obs & (cos_az_delta > 0.001) & (el_arr > 0.0)

    # Group module indices by row_index
    mod_indices_by_row = {}
    for m_idx, mod in enumerate(discrete_modules):
        mod_indices_by_row.setdefault(mod["table_row_index"], []).append(m_idx)

    # Precompute per-row vectorized aggregates for fast joint DP + coordinate refinement
    row_agg = {}
    for r_idx in distinct_rows:
        m_idxs = mod_indices_by_row.get(r_idx, [])
        if not m_idxs:
            continue
        bot_obs_idxs = [m for m in m_idxs if not discrete_modules[m]["is_top"] and discrete_modules[m]["has_south_rack"]]
        bot_free_idxs = [m for m in m_idxs if not discrete_modules[m]["is_top"] and not discrete_modules[m]["has_south_rack"]]
        top_obs_idxs = [m for m in m_idxs if discrete_modules[m]["is_top"] and discrete_modules[m]["has_south_rack"]]
        top_free_idxs = [m for m in m_idxs if discrete_modules[m]["is_top"] and not discrete_modules[m]["has_south_rack"]]

        bot_all = bot_obs_idxs + bot_free_idxs
        top_all = top_obs_idxs + top_free_idxs

        tau_bot_lo_all = 0.5 * np.sum(tau_lo[bot_all], axis=0) if bot_all else np.zeros(n_t)
        tau_bot_lo_obs = 0.5 * np.sum(np.where(south_obs_mat[bot_all], tau_lo[bot_all], 0.0), axis=0) if bot_all else np.zeros(n_t)
        tau_bot_hi_all = 0.5 * np.sum(tau_hi[bot_all], axis=0) if bot_all else np.zeros(n_t)
        tau_bot_hi_obs = 0.5 * np.sum(np.where(south_obs_mat[bot_all], tau_hi[bot_all], 0.0), axis=0) if bot_all else np.zeros(n_t)

        tau_top_lo_all = 0.5 * np.sum(tau_lo[top_all], axis=0) if top_all else np.zeros(n_t)
        tau_top_lo_obs = 0.5 * np.sum(np.where(south_obs_mat[top_all], tau_lo[top_all], 0.0), axis=0) if top_all else np.zeros(n_t)
        tau_top_hi_all = 0.5 * np.sum(tau_hi[top_all], axis=0) if top_all else np.zeros(n_t)
        tau_top_hi_obs = 0.5 * np.sum(np.where(south_obs_mat[top_all], tau_hi[top_all], 0.0), axis=0) if top_all else np.zeros(n_t)

        def _svf_arr(idxs):
            if not idxs:
                return np.empty(0, dtype=np.float64)
            return np.array([float(svf_grid[discrete_modules[m]["row_idx"], discrete_modules[m]["col_idx"]]) for m in idxs], dtype=np.float64)

        row_agg[r_idx] = {
            "tau_bot_lo_all": tau_bot_lo_all,
            "tau_bot_lo_obs": tau_bot_lo_obs,
            "tau_bot_hi_all": tau_bot_hi_all,
            "tau_bot_hi_obs": tau_bot_hi_obs,
            "tau_top_lo_all": tau_top_lo_all,
            "tau_top_lo_obs": tau_top_lo_obs,
            "tau_top_hi_all": tau_top_hi_all,
            "tau_top_hi_obs": tau_top_hi_obs,
            "svf_bot_obs": _svf_arr(bot_obs_idxs),
            "svf_bot_free": _svf_arr(bot_free_idxs),
            "svf_top_obs": _svf_arr(top_obs_idxs),
            "svf_top_free": _svf_arr(top_free_idxs),
        }

    slant_h = float(layout.tables[0].slant_height_m or 4.56) if layout.tables else 4.56
    inv_tan_alpha_p = np.where(tan_alpha_p > 1e-5, 1.0 / np.maximum(tan_alpha_p, 1e-6), 0.0)
    valid_sun = tan_alpha_p > 1e-5

    _poa_cache = {}
    _rack_cache = {}
    _comp_cache = {}

    def _get_poa_dir(theta_deg: float):
        key = round(theta_deg, 2)
        cached = _poa_cache.get(key)
        if cached is None:
            aoi = pvlib.irradiance.aoi(key, 180.0, zen_arr, az_arr)
            cos_aoi = np.maximum(0.0, np.cos(np.radians(aoi)))
            cached = dni_arr * cos_aoi
            _poa_cache[key] = cached
        return cached

    def _get_rack_factors(theta_deg: float, south_tilt_deg: Optional[float]):
        if south_tilt_deg is None:
            return 0.0, 0.0, 0.0, 0.0
        key = (round(theta_deg, 2), round(south_tilt_deg, 2))
        cached = _rack_cache.get(key)
        if cached is None:
            tilt_rad = np.radians(key[0])
            south_rad = np.radians(key[1])
            d_gap = row_pitch_m - 0.5 * slant_h * (np.cos(south_rad) + np.cos(tilt_rad))
            h_rise = slant_h * np.sin(south_rad)
            s_y = h_rise * inv_tan_alpha_p
            denom = np.cos(tilt_rad) + np.sin(tilt_rad) * inv_tan_alpha_p
            rack_f = np.where(
                valid_sun & (s_y > d_gap) & (denom > 1e-5),
                np.clip(((s_y - d_gap) / np.maximum(denom, 1e-6)) / slant_h, 0.0, 1.0),
                0.0
            )
            cached = (
                (rack_f > 1e-4).astype(np.float64),
                (rack_f > 0.25 + 1e-4).astype(np.float64),
                (rack_f > 0.50 + 1e-4).astype(np.float64),
                (rack_f > 0.75 + 1e-4).astype(np.float64),
            )
            _rack_cache[key] = cached
        return cached

    def _get_row_components(r_idx: int, theta_deg: float, south_tilt_deg: Optional[float]):
        t_key = round(theta_deg, 2)
        s_key = None if south_tilt_deg is None else round(south_tilt_deg, 2)
        ckey = (r_idx, t_key, s_key)
        cached = _comp_cache.get(ckey)
        if cached is not None:
            return cached

        agg = row_agg.get(r_idx)
        if agg is None:
            return (0.0, 0.0)
        poa_dir = _get_poa_dir(t_key)
        bot_lo_f, bot_hi_f, top_lo_f, top_hi_f = _get_rack_factors(t_key, s_key)

        dir_e = float(
            np.sum(
                poa_dir * (
                    agg["tau_bot_lo_all"] - bot_lo_f * agg["tau_bot_lo_obs"]
                    + agg["tau_bot_hi_all"] - bot_hi_f * agg["tau_bot_hi_obs"]
                    + agg["tau_top_lo_all"] - top_lo_f * agg["tau_top_lo_obs"]
                    + agg["tau_top_hi_all"] - top_hi_f * agg["tau_top_hi_obs"]
                )
            )
        )

        tilt_sky_factor = 0.5 * (1.0 + float(np.cos(np.radians(t_key))))
        svf_sum = 0.0
        for is_top, has_obs, svf_arr in (
            (False, True, agg["svf_bot_obs"]),
            (False, False, agg["svf_bot_free"]),
            (True, True, agg["svf_top_obs"]),
            (True, False, agg["svf_top_free"]),
        ):
            if svf_arr.size == 0:
                continue
            r_svf = calculate_module_rack_sky_view_factor(
                row_pitch_m=row_pitch_m,
                slant_height_m=slant_h,
                tilt_deg=t_key,
                is_top_module=is_top,
                has_south_obstruction=has_obs,
                south_tilt_deg=s_key
            )
            svf_sum += float(np.sum(np.clip(svf_arr * r_svf, 0.05, 1.0)))

        dif_geom = tilt_sky_factor * svf_sum
        cached = (dir_e, dif_geom)
        _comp_cache[ckey] = cached
        return cached

    coarse_grid = [float(t) for t in np.arange(0.0, 86.0, 2.0)]
    n_g = len(coarse_grid)
    n_r = len(distinct_rows)

    # Prebuild vectorized coarse (dir, dif) tables once across the 2-deg grid
    coarse_dir_0 = np.zeros(n_g, dtype=np.float64)
    coarse_dif_0 = np.zeros(n_g, dtype=np.float64)
    r0 = distinct_rows[0]
    for j, th in enumerate(coarse_grid):
        coarse_dir_0[j], coarse_dif_0[j] = _get_row_components(r0, th, None)

    coarse_step_tables = []
    for k in range(1, n_r):
        rk = distinct_rows[k]
        is_adjacent_south = (rk - distinct_rows[k - 1] == 1)
        if not is_adjacent_south:
            d_vec = np.zeros(n_g, dtype=np.float64)
            f_vec = np.zeros(n_g, dtype=np.float64)
            for j, th in enumerate(coarse_grid):
                d_vec[j], f_vec[j] = _get_row_components(rk, th, None)
            coarse_step_tables.append((False, d_vec, f_vec))
        else:
            d_mat = np.zeros((n_g, n_g), dtype=np.float64)
            f_mat = np.zeros((n_g, n_g), dtype=np.float64)
            for j, th in enumerate(coarse_grid):
                for i, s_th in enumerate(coarse_grid):
                    d_mat[j, i], f_mat[j, i] = _get_row_components(rk, th, s_th)
            coarse_step_tables.append((True, d_mat, f_mat))

    def _solve_for_weights(w_dir: float, w_dif: float):
        dp = np.zeros((n_r, n_g), dtype=np.float64)
        back = np.zeros((n_r, n_g), dtype=np.intp)
        dp[0] = w_dir * coarse_dir_0 + w_dif * coarse_dif_0

        for k in range(1, n_r):
            is_adj, d_tab, f_tab = coarse_step_tables[k - 1]
            e_tab = w_dir * d_tab + w_dif * f_tab
            if not is_adj:
                best_i = int(np.argmax(dp[k - 1]))
                dp[k] = float(dp[k - 1, best_i]) + e_tab
                back[k, :] = best_i
            else:
                scores = dp[k - 1][None, :] + e_tab  # (n_g, n_g)
                best_i_arr = np.argmax(scores, axis=1)
                back[k] = best_i_arr
                dp[k] = scores[np.arange(n_g), best_i_arr]

        best_idx = int(np.argmax(dp[n_r - 1]))
        opt_tilts = [0.0] * n_r
        for k in range(n_r - 1, -1, -1):
            opt_tilts[k] = coarse_grid[best_idx]
            if k > 0:
                best_idx = int(back[k, best_idx])

        # 2. Coordinate Refinement (2 passes, 0.2 deg step) maximizing total array energy
        for _ in range(2):
            for k in range(n_r):
                rk = distinct_rows[k]
                s_th = opt_tilts[k - 1] if (k > 0 and rk - distinct_rows[k - 1] == 1) else None
                has_adj_north = (k + 1 < n_r and distinct_rows[k + 1] - rk == 1)
                n_th = opt_tilts[k + 1] if has_adj_north else None
                rk_next = distinct_rows[k + 1] if has_adj_north else None

                fine_lo = max(0.0, opt_tilts[k] - 2.0)
                fine_hi = min(85.0, opt_tilts[k] + 2.0)
                fine_grid = np.arange(fine_lo, fine_hi + 0.05, 0.2)

                best_t = opt_tilts[k]
                best_e = -1.0
                for t_cand in fine_grid:
                    tc = float(t_cand)
                    d1, f1 = _get_row_components(rk, tc, s_th)
                    e_pair = w_dir * d1 + w_dif * f1
                    if rk_next is not None and n_th is not None:
                        d2, f2 = _get_row_components(rk_next, n_th, tc)
                        e_pair += w_dir * d2 + w_dif * f2
                    if e_pair > best_e:
                        best_e = e_pair
                        best_t = tc
                opt_tilts[k] = best_t

        solved_tilts = {distinct_rows[k]: round(opt_tilts[k], 1) for k in range(n_r)}
        total_dif_geom = 0.0
        for k in range(n_r):
            rk = distinct_rows[k]
            s_th = solved_tilts[distinct_rows[k - 1]] if (k > 0 and rk - distinct_rows[k - 1] == 1) else None
            _, fg = _get_row_components(rk, solved_tilts[rk], s_th)
            total_dif_geom += fg
        return solved_tilts, total_dif_geom

    # Solve for the requested daylight_irradiance
    if clear_sky_irradiance is not None and clear_sky_irradiance is not daylight_irradiance:
        req_dni = np.array([ir.dni_w_m2 for ir in daylight_irradiance], dtype=np.float64)
        req_dhi = np.array([ir.dhi_w_m2 for ir in daylight_irradiance], dtype=np.float64)
        cs_dni_sum = float(np.sum(dni_arr))
        w_dir_req = float(np.sum(req_dni)) / cs_dni_sum if cs_dni_sum > 1e-6 else 1.0
        w_dif_req = float(np.sum(req_dhi))
    else:
        w_dir_req = 1.0
        w_dif_req = float(np.sum(dhi_arr))

    row_tilts, _ = _solve_for_weights(w_dir_req, w_dif_req)
    if not return_cloud_schedule:
        return row_tilts

    # Build 11-point cloud cover schedule (0.0, 0.1, ..., 1.0)
    row_panel_counts = {
        r_idx: sum((t.panel_count or 0) for t in tables_by_row.get(r_idx, []))
        for r_idx in distinct_rows
    }
    total_panels_count = max(1, sum(row_panel_counts.values()))

    cloud_schedule: List[CloudOptimalTiltEntry] = []
    base_dif_geom_0 = None
    for step_i in range(11):
        c_val = round(step_i * 0.1, 1)
        w_dir_c = cloud_direct_transmittance(c_val)
        _, _, dhi_iso_c = decompose_anisotropic_cloud_irradiance(dni_arr, dhi_arr, el_arr, c_val)
        w_dif_c = float(np.sum(dhi_iso_c))
        if c_val == 0.0 and w_dir_req == 1.0:
            c_tilts, c_dif_geom = _solve_for_weights(1.0, float(np.sum(dhi_arr)))
        else:
            c_tilts, c_dif_geom = _solve_for_weights(w_dir_c, w_dif_c)
        if base_dif_geom_0 is None:
            base_dif_geom_0 = max(1e-6, c_dif_geom)
        avg_t = sum(c_tilts[r] * row_panel_counts.get(r, 0) for r in distinct_rows) / total_panels_count
        gain = max(1.0, c_dif_geom / base_dif_geom_0)
        cloud_schedule.append(
            CloudOptimalTiltEntry(
                cloud_cover=c_val,
                row_tilts=c_tilts,
                avg_tilt_deg=round(avg_t, 1),
                diffuse_gain_factor=round(gain, 4),
            )
        )

    return row_tilts, cloud_schedule


def _resolve_patch_transform(elev_data, geo_info, patch_slice_x, patch_slice_y, patch_h: int, patch_w: int):
    """Resolve the patch-local rasterio Affine transform from elevation metadata."""
    import rasterio
    import rasterio.transform

    patch_transform = elev_data.get("patch_affine_transform")
    if patch_transform is None and elev_data.get("affine_transform") is not None:
        patch_transform = elev_data["affine_transform"] @ rasterio.Affine.translation(
            patch_slice_x.start, patch_slice_y.start
        )
    if patch_transform is None:
        p_min_x, p_min_y, p_max_x, p_max_y = geo_info["patch_bounds_metric"]
        patch_transform = rasterio.transform.from_bounds(
            p_min_x, p_min_y, p_max_x, p_max_y, patch_w, patch_h
        )
    return patch_transform


def _extract_active_polygons(polygon, polygons) -> list:
    if polygons and len(polygons) > 0:
        return [p for p in polygons if p and len(p) >= 3]
    if polygon and len(polygon) >= 3:
        return [polygon]
    return []


def _rasterize_domain_geom(geom_wgs84, target_crs: str, patch_transform, patch_h: int, patch_w: int):
    import rasterio.features

    geom_utm = transform_geometry(geom_wgs84, "EPSG:4326", target_crs)
    area_m2 = float(geom_utm.area)
    rast = rasterio.features.rasterize(
        [geom_utm],
        out_shape=(patch_h, patch_w),
        transform=patch_transform,
        fill=0,
        default_value=1,
        dtype=np.uint8,
    ).astype(bool)
    return (rast if np.any(rast) else None), area_m2


def _rasterize_active_polygons(active_polygons: list, target_crs: str, patch_transform, patch_h: int, patch_w: int):
    if not active_polygons:
        return None, None
    from shapely.geometry import Polygon as ShapelyPolygon
    from shapely.ops import unary_union

    shapely_polys = []
    for ring in active_polygons:
        p_wgs84 = ShapelyPolygon(ring)
        if not p_wgs84.is_valid:
            p_wgs84 = p_wgs84.buffer(0)
        if not p_wgs84.is_empty:
            shapely_polys.append(p_wgs84)
    if not shapely_polys:
        return None, None
    merged = unary_union(shapely_polys) if len(shapely_polys) > 1 else shapely_polys[0]
    return _rasterize_domain_geom(merged, target_crs, patch_transform, patch_h, patch_w)


def _build_pv_config(request) -> PVConfig:
    pv_kwargs = {"deployment_mode": request.deployment_mode}
    if request.module_efficiency is not None:
        pv_kwargs["module_efficiency"] = request.module_efficiency
    if request.system_derate is not None:
        pv_kwargs["system_derate"] = request.system_derate
    if request.gcr is not None:
        pv_kwargs["gcr"] = request.gcr
    return PVConfig(**pv_kwargs)


def _pack_ground_layout(packing_engine, deployment_mode, active_polygons: list, solar_bbox, center_lat: float, current_tilt_deg: float):
    if deployment_mode != DeploymentMode.GROUND_MOUNT:
        return None
    if len(active_polygons) > 1:
        return packing_engine.generate_multi_layout(
            polygons=active_polygons,
            latitude=center_lat,
            design_tilt_deg=30.0,
            current_tilt_deg=current_tilt_deg,
        )
    boundary_target = active_polygons[0] if active_polygons else solar_bbox
    return packing_engine.generate_layout(
        boundary=boundary_target,
        latitude=center_lat,
        design_tilt_deg=30.0,
        current_tilt_deg=current_tilt_deg,
    )


def _make_pair_geometry_fn(wgs84_to_utm, inv_patch_transform, patch_w: int, patch_h: int):
    """Build reusable helper mapping each 2-high PV table pair into 12x6 half-cut cell indices."""
    u_cells_base = (np.arange(CELL_COLS) + 0.5) / float(CELL_COLS)
    v_cells_b = 0.5 * ((np.arange(CELL_ROWS) + 0.5) / float(CELL_ROWS))
    v_cells_t = 0.5 + 0.5 * ((np.arange(CELL_ROWS) + 0.5) / float(CELL_ROWS))

    def _wgs84_to_rc(lon_arr, lat_arr):
        ux, uy = wgs84_to_utm.transform(lon_arr, lat_arr)
        col_f = inv_patch_transform.a * ux + inv_patch_transform.b * uy + inv_patch_transform.c
        row_f = inv_patch_transform.d * ux + inv_patch_transform.e * uy + inv_patch_transform.f
        cc = np.clip(np.floor(col_f).astype(np.intp), 0, patch_w - 1)
        rr = np.clip(np.floor(row_f).astype(np.intp), 0, patch_h - 1)
        return rr, cc

    def _compute_pair_geometry(corners, k: int, num_pairs: int):
        c0, c1, c2, c3 = corners[0], corners[1], corners[2], corners[3]
        t0 = k / float(num_pairs)
        t1 = (k + 1) / float(num_pairs)
        t_mid = (k + 0.5) / float(num_pairs)

        lon_bot = (1.0 - t_mid) * c0[0] + t_mid * c1[0]
        lat_bot = (1.0 - t_mid) * c0[1] + t_mid * c1[1]
        lon_top = (1.0 - t_mid) * c3[0] + t_mid * c2[0]
        lat_top = (1.0 - t_mid) * c3[1] + t_mid * c2[1]

        c_lon_b = 0.75 * lon_bot + 0.25 * lon_top
        c_lat_b = 0.75 * lat_bot + 0.25 * lat_top
        c_lon_t = 0.25 * lon_bot + 0.75 * lon_top
        c_lat_t = 0.25 * lat_bot + 0.75 * lat_top

        u_cells = t0 + u_cells_base * (t1 - t0)

        def _cell_grid_indices(v_vec):
            uu = u_cells[None, :]
            vv = v_vec[:, None]
            lon_s = (1.0 - uu) * c0[0] + uu * c1[0]
            lat_s = (1.0 - uu) * c0[1] + uu * c1[1]
            lon_n = (1.0 - uu) * c3[0] + uu * c2[0]
            lat_n = (1.0 - uu) * c3[1] + uu * c2[1]
            return _wgs84_to_rc((1.0 - vv) * lon_s + vv * lon_n, (1.0 - vv) * lat_s + vv * lat_n)

        cell_rows_b, cell_cols_b = _cell_grid_indices(v_cells_b)
        cell_rows_t, cell_cols_t = _cell_grid_indices(v_cells_t)
        row_b_arr, col_b_arr = _wgs84_to_rc(c_lon_b, c_lat_b)
        row_t_arr, col_t_arr = _wgs84_to_rc(c_lon_t, c_lat_t)
        return (
            c_lon_b, c_lat_b, int(row_b_arr), int(col_b_arr), cell_rows_b, cell_cols_b,
            c_lon_t, c_lat_t, int(row_t_arr), int(col_t_arr), cell_rows_t, cell_cols_t,
        )

    return _compute_pair_geometry


def _compute_uniform_rack_self_shading(
    dl_az: np.ndarray,
    dl_el: np.ndarray,
    ref_az: float,
    ref_slant: float,
    row_pitch_m: float,
    tilt_deg: float,
) -> np.ndarray:
    tilt_rad = np.radians(tilt_deg)
    dl_cos_az = np.cos(np.radians(dl_az - ref_az))
    dl_can_shade = (dl_cos_az > 0.001) & (dl_el > 0.0)
    dl_tan_el = np.tan(np.radians(np.maximum(dl_el, 1e-4)))
    d_gap = row_pitch_m - ref_slant * np.cos(tilt_rad)
    h_rise = ref_slant * np.sin(tilt_rad)
    tan_alpha_p = dl_tan_el / np.maximum(dl_cos_az, 1e-6)
    s_y = np.where(dl_can_shade & (tan_alpha_p > 1e-5), h_rise / np.maximum(tan_alpha_p, 1e-6), 0.0)
    denom = np.cos(tilt_rad) + np.sin(tilt_rad) / np.maximum(tan_alpha_p, 1e-6)
    return np.where(
        dl_can_shade & (tan_alpha_p > 1e-5) & (s_y > d_gap) & (denom > 1e-5),
        np.clip(((s_y - d_gap) / np.maximum(denom, 1e-6)) / ref_slant, 0.0, 1.0),
        0.0,
    )


class SimulationOrchestrator:
    """
    Coordinates end-to-end full-day simulation with vectorized solar operations and batch GPU ray-marching.
    """

    def __init__(
        self,
        elevation_provider: ElevationProvider,
        solar_engine: SolarEngine,
        occlusion_engine: OcclusionEngine,
        packing_engine: Optional[PVPackingEngine] = None
    ):
        self.elevation_provider = elevation_provider
        self.solar_engine = solar_engine
        self.occlusion_engine = occlusion_engine
        self.packing_engine = packing_engine or PVPackingEngine()

    def run_simulation(
        self,
        request: SimulateRequest,
        cancel_event: Optional[threading.Event] = None,
    ) -> SimulateResponse:
        """
        Executes a 24-hour simulation for the requested bounding box and date.
        """
        return self._run_simulation_impl(request, cancel_event=cancel_event)

    def _run_simulation_impl(
        self,
        request: SimulateRequest,
        cancel_event: Optional[threading.Event] = None,
    ) -> SimulateResponse:
        _check_cancelled(cancel_event)
        # 1. Extract elevation window (co-registered DTM, DSM, and CHM)
        # If a wider visual context bounding box is provided, use it for the patch window
        sim_bbox = request.context_bbox if request.context_bbox else request.bbox
        solar_bbox = request.bbox

        with with_span(
            "luxterra.simulation.elevation_fetch",
            {"has_context_expansion": bool(request.context_bbox is not None)},
        ):
            elev_data = self.elevation_provider.get_elevation_window(
                min_lon=sim_bbox.min_lon,
                min_lat=sim_bbox.min_lat,
                max_lon=sim_bbox.max_lon,
                max_lat=sim_bbox.max_lat,
                buffer_meters=request.buffer_meters,
                target_resolution_m=request.resolution_m
            )

        dtm_grid = elev_data.get("dtm", elev_data["buffered_elevation"])
        dsm_grid = elev_data.get("dsm", dtm_grid)
        has_canopy = bool(elev_data.get("has_canopy", False)) and request.include_tree_canopy and (request.canopy_mode.lower().strip() != "bare_terrain")
        dsm_tile_source = elev_data.get("dsm_tile_source")

        patch_slice_y = elev_data["patch_slice_y"]
        patch_slice_x = elev_data["patch_slice_x"]
        median_elev = elev_data["median_elevation_m"]
        geo_info = elev_data["geo_info"]

        patch_roof_mask = None
        patch_roof_normals = None
        if request.shade_overrides:
            dtm_grid, dsm_grid, overridden_chm, roof_mask_full, roof_normals_full = _apply_shade_overrides(
                dtm_grid, dsm_grid, elev_data.get("chm"), geo_info, request.shade_overrides, return_roof_normals=True
            )
            if overridden_chm is not None:
                elev_data["chm"] = overridden_chm
            if roof_mask_full is not None and np.any(roof_mask_full[patch_slice_y, patch_slice_x]):
                patch_roof_mask = roof_mask_full[patch_slice_y, patch_slice_x]
                patch_roof_normals = roof_normals_full[patch_slice_y, patch_slice_x]

        patch_h = patch_slice_y.stop - patch_slice_y.start
        patch_w = patch_slice_x.stop - patch_slice_x.start
        cell_area_m2 = request.resolution_m * request.resolution_m

        target_crs = elev_data["crs"]
        patch_transform = _resolve_patch_transform(
            elev_data, geo_info, patch_slice_x, patch_slice_y, patch_h, patch_w
        )
        wgs84_to_utm = get_transformer("EPSG:4326", target_crs)
        inv_patch_transform = ~patch_transform

        # Compute seasonal canopy transmittance
        transmittance = calculate_canopy_transmittance(request.date, mode=request.canopy_mode)
        canopy_transmittance = transmittance.direct

        # 1b. Rasterize inclusion mask for the solar panel generation domain
        polygon_mask = None
        polygon_area_m2 = None
        has_context_expansion = bool(request.context_bbox is not None)

        active_polygons = _extract_active_polygons(request.polygon, request.polygons)

        if active_polygons:
            polygon_mask, polygon_area_m2 = _rasterize_active_polygons(
                active_polygons, target_crs, patch_transform, patch_h, patch_w
            )
        elif has_context_expansion:
            from shapely.geometry import box as ShapelyBox
            polygon_mask, polygon_area_m2 = _rasterize_domain_geom(
                ShapelyBox(solar_bbox.min_lon, solar_bbox.min_lat, solar_bbox.max_lon, solar_bbox.max_lat),
                target_crs, patch_transform, patch_h, patch_w,
            )

        visual_clip_mask = None
        if has_context_expansion and request.context_polygon and len(request.context_polygon) >= 3:
            from shapely.geometry import Polygon as ShapelyPolygon
            ctx_poly_wgs84 = ShapelyPolygon(request.context_polygon)
            if not ctx_poly_wgs84.is_valid:
                ctx_poly_wgs84 = ctx_poly_wgs84.buffer(0)
            visual_clip_mask, _ = _rasterize_domain_geom(
                ctx_poly_wgs84, target_crs, patch_transform, patch_h, patch_w
            )
        elif not has_context_expansion:
            visual_clip_mask = polygon_mask

        # 2. Build 24-hour timestep intervals (robust against DST transitions)
        sim_date = date.fromisoformat(request.date)
        step_min = request.time_step_minutes
        
        start_dt = datetime.combine(sim_date, time(0, 0), tzinfo=TZ_QUEBEC)
        end_dt = datetime.combine(sim_date, time(23, 59, 59), tzinfo=TZ_QUEBEC)
        timestamps = pd.date_range(start=start_dt, end=end_dt, freq=f"{step_min}min")

        center_lon = (solar_bbox.min_lon + solar_bbox.max_lon) / 2.0
        center_lat = (solar_bbox.min_lat + solar_bbox.max_lat) / 2.0

        # 3. Vectorized calculation of all solar positions
        all_angles = self.solar_engine.calculate_solar_angles_series(timestamps, center_lat, center_lon)
        seasonal_tilt = round(all_angles[0].optimal_tilt_deg, 1) if all_angles else round(center_lat, 1)

        daylight_indices = []
        daylight_angle_pairs = []
        daylight_angles = []

        for idx, angles in enumerate(all_angles):
            if angles.elevation_deg > 0.0:
                daylight_indices.append(idx)
                daylight_angle_pairs.append((angles.azimuth_deg, angles.elevation_deg))
                daylight_angles.append(angles)

        # 4. Batch compute occlusion masks for daytime frames (single VRAM upload)
        if daylight_angle_pairs:
            is_rooftop = (request.deployment_mode == DeploymentMode.ROOFTOP)
            stand_height = 0.0 if is_rooftop else 1.5
            # When a Shadow Border (context_expansion) is active, designated building roofs are
            # already elevated into dtm_grid via shade overrides. Passing is_rooftop=False to
            # the ray-marcher keeps non-building forest pixels at ground elevation (under canopy)
            # instead of lifting treetops to unshaded receivers in the Solar Potential heatmap.
            ray_is_rooftop = is_rooftop and not has_context_expansion

            visual_daylight_masks = None
            visual_daylight_canopy_masks = None
            visual_daylight_paths = None
            daylight_canopy_transmittance = None
            ground_canopy_shade_levels_arr = None
            visual_canopy_shade_levels_arr = None

            _check_cancelled(cancel_event)
            with _SIMULATION_SEMAPHORE, with_span(
                "luxterra.simulation.raymarch",
                {
                    "engine": type(self.occlusion_engine).__name__,
                    "frame_count": len(daylight_angle_pairs),
                    "grid_rows": patch_h,
                    "grid_cols": patch_w,
                    "has_canopy": has_canopy,
                },
            ):
                if has_canopy and not ray_is_rooftop and hasattr(self.occlusion_engine, "compute_ground_and_top_sim_batch"):
                    (
                        daylight_masks,
                        daylight_canopy_masks,
                        daylight_canopy_transmittance,
                        ground_canopy_shade_levels_arr,
                        visual_daylight_masks,
                        visual_daylight_canopy_masks,
                        visual_canopy_shade_levels_arr,
                    ) = self.occlusion_engine.compute_ground_and_top_sim_batch(
                        dtm_grid=dtm_grid,
                        dsm_grid=dsm_grid,
                        patch_slice_y=patch_slice_y,
                        patch_slice_x=patch_slice_x,
                        sun_angles=daylight_angle_pairs,
                        canopy_transmittance=canopy_transmittance,
                        resolution_m=request.resolution_m,
                        max_search_radius_m=request.buffer_meters,
                        ground_stand_height_m=stand_height,
                        clip_mask=visual_clip_mask,
                    )
                    daylight_canopy_paths = []
                elif has_canopy and not ray_is_rooftop and hasattr(self.occlusion_engine, "compute_ground_and_top_shadow_masks_batch"):
                    (
                        daylight_masks,
                        daylight_canopy_masks,
                        daylight_canopy_paths,
                        visual_daylight_masks,
                        visual_daylight_canopy_masks,
                        visual_daylight_paths,
                    ) = self.occlusion_engine.compute_ground_and_top_shadow_masks_batch(
                        dtm_grid=dtm_grid,
                        dsm_grid=dsm_grid,
                        patch_slice_y=patch_slice_y,
                        patch_slice_x=patch_slice_x,
                        sun_angles=daylight_angle_pairs,
                        resolution_m=request.resolution_m,
                        max_search_radius_m=request.buffer_meters,
                        ground_stand_height_m=stand_height,
                    )
                elif has_canopy and hasattr(self.occlusion_engine, "compute_dual_shadow_masks_with_path_batch"):
                    daylight_masks, daylight_canopy_masks, daylight_canopy_paths = self.occlusion_engine.compute_dual_shadow_masks_with_path_batch(
                        dtm_grid=dtm_grid,
                        dsm_grid=dsm_grid,
                        patch_slice_y=patch_slice_y,
                        patch_slice_x=patch_slice_x,
                        sun_angles=daylight_angle_pairs,
                        resolution_m=request.resolution_m,
                        max_search_radius_m=request.buffer_meters,
                        is_rooftop=ray_is_rooftop,
                        ground_stand_height_m=stand_height,
                        include_tree_canopy=has_canopy
                    )
                else:
                    daylight_masks, daylight_canopy_masks = self.occlusion_engine.compute_dual_shadow_masks_batch(
                        dtm_grid=dtm_grid,
                        dsm_grid=dsm_grid,
                        patch_slice_y=patch_slice_y,
                        patch_slice_x=patch_slice_x,
                        sun_angles=daylight_angle_pairs,
                        resolution_m=request.resolution_m,
                        max_search_radius_m=request.buffer_meters,
                        is_rooftop=ray_is_rooftop,
                        ground_stand_height_m=stand_height,
                        include_tree_canopy=has_canopy
                    )
                    daylight_canopy_paths = []

            if daylight_canopy_transmittance is None:
                daylight_canopy_transmittance = [
                    compute_canopy_transmittance_grid(p, canopy_transmittance)
                    for p in daylight_canopy_paths
                ] if daylight_canopy_paths else []

            if has_canopy and ray_is_rooftop and daylight_canopy_paths and visual_daylight_paths is None:
                visual_daylight_paths = daylight_canopy_paths
            elif has_canopy and not ray_is_rooftop and visual_daylight_masks is None:
                with _SIMULATION_SEMAPHORE:
                    if hasattr(self.occlusion_engine, "compute_dual_shadow_masks_with_path_batch"):
                        visual_daylight_masks, visual_daylight_canopy_masks, visual_daylight_paths = self.occlusion_engine.compute_dual_shadow_masks_with_path_batch(
                            dtm_grid=dtm_grid,
                            dsm_grid=dsm_grid,
                            patch_slice_y=patch_slice_y,
                            patch_slice_x=patch_slice_x,
                            sun_angles=daylight_angle_pairs,
                            resolution_m=request.resolution_m,
                            max_search_radius_m=request.buffer_meters,
                            is_rooftop=ray_is_rooftop,
                            ground_stand_height_m=stand_height,
                            include_tree_canopy=True,
                            top_of_canopy=True
                        )
                    else:
                        visual_daylight_masks, visual_daylight_canopy_masks = self.occlusion_engine.compute_dual_shadow_masks_batch(
                            dtm_grid=dtm_grid,
                            dsm_grid=dsm_grid,
                            patch_slice_y=patch_slice_y,
                            patch_slice_x=patch_slice_x,
                            sun_angles=daylight_angle_pairs,
                            resolution_m=request.resolution_m,
                            max_search_radius_m=request.buffer_meters,
                            is_rooftop=ray_is_rooftop,
                            ground_stand_height_m=stand_height,
                            include_tree_canopy=True,
                            top_of_canopy=True
                        )

            # Apply tilted-roof back-face self-shading (where dot(sun_dir, roof_normal) <= 0)
            # onto upward-facing building roof pixels so sloped roofs accurately self-shade
            # in both shadow masks and downstream solar potential calculations.
            if patch_roof_mask is not None and patch_roof_normals is not None and daylight_angle_pairs:
                rn_x = patch_roof_normals[patch_roof_mask, 0]
                rn_y = patch_roof_normals[patch_roof_mask, 1]
                rn_z = patch_roof_normals[patch_roof_mask, 2]
                for k_idx, (az_deg, el_deg) in enumerate(daylight_angle_pairs):
                    az_r = math.radians(az_deg)
                    el_r = math.radians(el_deg)
                    cos_el = math.cos(el_r)
                    sx = cos_el * math.sin(az_r)
                    sy = cos_el * math.cos(az_r)
                    sz = math.sin(el_r)
                    back_lit = (rn_x * sx + rn_y * sy + rn_z * sz) <= 0.0
                    if np.any(back_lit):
                        if k_idx < len(daylight_masks):
                            dm = daylight_masks[k_idx]
                            dm_roof = dm[patch_roof_mask]
                            dm_roof[back_lit] = 0
                            dm[patch_roof_mask] = dm_roof
                        if visual_daylight_masks is not None and k_idx < len(visual_daylight_masks):
                            vm = visual_daylight_masks[k_idx]
                            vm_roof = vm[patch_roof_mask]
                            vm_roof[back_lit] = 0
                            vm[patch_roof_mask] = vm_roof

            # Vectorized calculation of irradiance (incorporating optional cloud cover) for all daytime frames
            daylight_times = timestamps[daylight_indices]
            if request.cloud_cover > 0.0:
                daylight_irradiance = self.solar_engine.calculate_irradiance_series(
                    daylight_times,
                    center_lat,
                    center_lon,
                    daylight_angles,
                    altitude_m=median_elev,
                    cloud_cover=request.cloud_cover,
                )
            else:
                daylight_irradiance = self.solar_engine.calculate_irradiance_series(
                    daylight_times, center_lat, center_lon, daylight_angles, altitude_m=median_elev
                )
        else:
            daylight_masks = []
            daylight_canopy_masks = []
            daylight_canopy_paths = []
            daylight_canopy_transmittance = []
            visual_daylight_masks = None
            visual_daylight_canopy_masks = None
            visual_daylight_paths = None
            ground_canopy_shade_levels_arr = None
            visual_canopy_shade_levels_arr = None
            daylight_irradiance = []

        # 4b. Synthesize maximal ground-mount solar panel layout (fixed civil layout with seasonal table tilt)
        with with_span(
            "luxterra.simulation.packing",
            {"has_polygon": bool(active_polygons), "polygon_count": len(active_polygons)},
        ):
            layout = _pack_ground_layout(
                self.packing_engine,
                request.deployment_mode,
                active_polygons,
                solar_bbox,
                center_lat,
                seasonal_tilt,
            )

        _check_cancelled(cancel_event)
        # 5. PV System Configuration
        pv_cfg = _build_pv_config(request)

        # 5b. Precompute 360-degree 3D local Sky View Factor (SVF) grid for diffuse sky radiation
        is_rooftop_mode = (request.deployment_mode == DeploymentMode.ROOFTOP)
        svf_is_rooftop = is_rooftop_mode and not has_context_expansion
        svf_roi_mask = visual_clip_mask if has_context_expansion else polygon_mask
        svf_grid = None
        if hasattr(self.occlusion_engine, "compute_sky_view_factor"):
            with _SIMULATION_SEMAPHORE, with_span("luxterra.simulation.svf", {"grid_rows": patch_h, "grid_cols": patch_w}):
                res_svf = self.occlusion_engine.compute_sky_view_factor(
                    dtm_grid=dtm_grid,
                    dsm_grid=dsm_grid,
                    patch_slice_y=patch_slice_y,
                    patch_slice_x=patch_slice_x,
                    resolution_m=request.resolution_m,
                    max_search_radius_m=min(request.buffer_meters, 500.0),
                    num_azimuths=32,
                    is_rooftop=svf_is_rooftop,
                    ground_stand_height_m=0.0 if is_rooftop_mode else 1.5,
                    include_tree_canopy=has_canopy,
                    canopy_transmittance=transmittance.diffuse,
                    roi_mask=svf_roi_mask,
                )
            if isinstance(res_svf, np.ndarray) and res_svf.shape == (patch_h, patch_w):
                svf_grid = res_svf
        if svf_grid is None:
            svf_grid = np.ones((patch_h, patch_w), dtype=np.float32)

        # 5c. Precompute discrete module locations and per-module Sky View Factors (terrain + canopy + front-rack occlusion)
        use_discrete_panels = bool(
            active_polygons
            and request.deployment_mode == DeploymentMode.GROUND_MOUNT
            and layout is not None
            and layout.total_panels > 0
        )

        discrete_modules = []
        module_conv = 0.0
        if layout is not None and layout.tables:
            module_area_m2 = layout.module_width_m * layout.module_length_m
            module_conv = module_area_m2 * pv_cfg.module_efficiency * pv_cfg.system_derate / 1000.0
            _compute_pair_geometry = _make_pair_geometry_fn(wgs84_to_utm, inv_patch_transform, patch_w, patch_h)

            tables_by_row = {}
            for tbl in layout.tables:
                tables_by_row.setdefault(tbl.row_index, []).append(tbl)
            distinct_rows = sorted(tables_by_row.keys())
            min_row_index = distinct_rows[0] if distinct_rows else 0

            for tbl in layout.tables:
                corners = tbl.corners_wgs84
                if not corners or len(corners) < 4:
                    continue

                panel_count = tbl.panel_count or 4
                num_pairs = max(1, panel_count // 2)
                south_tables = tables_by_row.get(tbl.row_index - 1, [])
                is_front_row = (tbl.row_index == min_row_index) or not south_tables
                table_svfs = []

                for k in range(num_pairs):
                    (
                        c_lon_b, c_lat_b, row_b, col_b, cell_rows_b, cell_cols_b,
                        c_lon_t, c_lat_t, row_t, col_t, cell_rows_t, cell_cols_t,
                    ) = _compute_pair_geometry(corners, k, num_pairs)

                    has_south_rack = False
                    if not is_front_row and south_tables:
                        for st in south_tables:
                            sc = st.corners_wgs84
                            if not sc or len(sc) < 4:
                                continue
                            st_min = min(sc[0][0], sc[3][0])
                            st_max = max(sc[1][0], sc[2][0])
                            if st_min <= c_lon_b <= st_max:
                                has_south_rack = True
                                break

                    rack_svf_b = calculate_module_rack_sky_view_factor(
                        row_pitch_m=layout.row_pitch_m,
                        slant_height_m=tbl.slant_height_m or 4.56,
                        tilt_deg=tbl.tilt_deg or 30.0,
                        is_top_module=False,
                        has_south_obstruction=has_south_rack
                    )
                    rack_svf_t = calculate_module_rack_sky_view_factor(
                        row_pitch_m=layout.row_pitch_m,
                        slant_height_m=tbl.slant_height_m or 4.56,
                        tilt_deg=tbl.tilt_deg or 30.0,
                        is_top_module=True,
                        has_south_obstruction=has_south_rack
                    )

                    svf_b = float(np.clip(float(svf_grid[row_b, col_b]) * rack_svf_b, 0.05, 1.0))
                    svf_t = float(np.clip(float(svf_grid[row_t, col_t]) * rack_svf_t, 0.05, 1.0))

                    table_svfs.append(round(svf_b, 4))
                    table_svfs.append(round(svf_t, 4))

                    if use_discrete_panels:
                        discrete_modules.append({
                            "row_idx": row_b,
                            "col_idx": col_b,
                            "cell_rows": cell_rows_b,
                            "cell_cols": cell_cols_b,
                            "table_row_index": tbl.row_index,
                            "is_front_row": is_front_row,
                            "is_top": False,
                            "has_south_rack": has_south_rack,
                            "center_lon": c_lon_b,
                            "center_lat": c_lat_b,
                            "south_tables": south_tables,
                            "svf": svf_b
                        })
                        discrete_modules.append({
                            "row_idx": row_t,
                            "col_idx": col_t,
                            "cell_rows": cell_rows_t,
                            "cell_cols": cell_cols_t,
                            "table_row_index": tbl.row_index,
                            "is_front_row": is_front_row,
                            "is_top": True,
                            "has_south_rack": has_south_rack,
                            "center_lon": c_lon_t,
                            "center_lat": c_lat_t,
                            "south_tables": south_tables,
                            "svf": svf_t
                        })

                tbl.module_svf = table_svfs

        # 5d. Optimize panel tilt per row against full-day real-world energy (plus 0..100% cloud cover schedule)
        row_tilts = {}
        south_tilt_by_row = {}
        cs_irr_for_tilts = daylight_irradiance
        if daylight_angles and request.cloud_cover > 0.0:
            cs_irr_for_tilts = self.solar_engine.calculate_irradiance_series(
                timestamps[daylight_indices],
                center_lat,
                center_lon,
                daylight_angles,
                altitude_m=median_elev,
            )
        if use_discrete_panels and discrete_modules and daylight_angles and daylight_irradiance:
            with with_span("luxterra.simulation.tilt_optimization", {"module_count": len(discrete_modules)}):
                row_tilts, cloud_optimal_tilts = _optimize_row_tilts(
                    layout=layout,
                    tables_by_row=tables_by_row,
                    distinct_rows=distinct_rows,
                    discrete_modules=discrete_modules,
                    svf_grid=svf_grid,
                    daylight_angles=daylight_angles,
                    daylight_irradiance=daylight_irradiance,
                    daylight_masks=daylight_masks,
                    daylight_canopy_masks=daylight_canopy_masks,
                    daylight_canopy_transmittance=daylight_canopy_transmittance,
                    has_canopy=has_canopy,
                    canopy_transmittance=transmittance.direct,
                    clear_sky_irradiance=cs_irr_for_tilts,
                    return_cloud_schedule=True,
                )
                layout.cloud_optimal_tilts = cloud_optimal_tilts
            for r_idx in distinct_rows:
                south_tilt_by_row[r_idx] = row_tilts.get(r_idx - 1)

            # Update layout table tilts, center-pivoted footprints, cell grids & per-module SVF
            utm_to_wgs84 = get_transformer(target_crs, "EPSG:4326")
            mod_cursor = 0
            total_tilt_weighted = 0.0
            total_mods_weighted = 0
            for tbl in layout.tables:
                corners = tbl.corners_wgs84
                if not corners or len(corners) < 4:
                    continue
                opt_t = row_tilts.get(tbl.row_index, seasonal_tilt)
                tbl.tilt_deg = opt_t
                slant_h = tbl.slant_height_m or 4.56
                actual_depth_m = round(slant_h * float(np.cos(np.radians(opt_t))), 2)
                tbl.depth_m = actual_depth_m
                if tbl.center_wgs84 and len(tbl.center_wgs84) >= 2 and tbl.width_m:
                    c_x, c_y = wgs84_to_utm.transform(tbl.center_wgs84[0], tbl.center_wgs84[1])
                    half_w = 0.5 * tbl.width_m
                    half_d = 0.5 * slant_h * float(np.cos(np.radians(opt_t)))
                    utmx = [c_x - half_w, c_x + half_w, c_x + half_w, c_x - half_w]
                    utmy = [c_y - half_d, c_y - half_d, c_y + half_d, c_y + half_d]
                    lons, lats = utm_to_wgs84.transform(utmx, utmy)
                    tbl.corners_wgs84 = [
                        [round(float(lo), 7), round(float(la), 7)]
                        for lo, la in zip(lons, lats)
                    ]
                    corners = tbl.corners_wgs84

                s_tilt = south_tilt_by_row.get(tbl.row_index)
                total_tilt_weighted += opt_t * tbl.panel_count
                total_mods_weighted += tbl.panel_count
                new_table_svfs = []
                num_pairs = max(1, (tbl.panel_count or 4) // 2)
                for k in range(num_pairs):
                    (
                        c_lon_b, c_lat_b, row_b, col_b, cell_rows_b, cell_cols_b,
                        c_lon_t, c_lat_t, row_t, col_t, cell_rows_t, cell_cols_t,
                    ) = _compute_pair_geometry(corners, k, num_pairs)
                    m_b = discrete_modules[mod_cursor]
                    m_t = discrete_modules[mod_cursor + 1]
                    mod_cursor += 2
                    m_b["center_lon"], m_b["center_lat"] = c_lon_b, c_lat_b
                    m_b["row_idx"], m_b["col_idx"] = row_b, col_b
                    m_b["cell_rows"], m_b["cell_cols"] = cell_rows_b, cell_cols_b
                    m_t["center_lon"], m_t["center_lat"] = c_lon_t, c_lat_t
                    m_t["row_idx"], m_t["col_idx"] = row_t, col_t
                    m_t["cell_rows"], m_t["cell_cols"] = cell_rows_t, cell_cols_t
                    r_svf_b = calculate_module_rack_sky_view_factor(
                        row_pitch_m=layout.row_pitch_m,
                        slant_height_m=slant_h,
                        tilt_deg=opt_t,
                        is_top_module=False,
                        has_south_obstruction=m_b["has_south_rack"],
                        south_tilt_deg=s_tilt
                    )
                    r_svf_t = calculate_module_rack_sky_view_factor(
                        row_pitch_m=layout.row_pitch_m,
                        slant_height_m=slant_h,
                        tilt_deg=opt_t,
                        is_top_module=True,
                        has_south_obstruction=m_t["has_south_rack"],
                        south_tilt_deg=s_tilt
                    )
                    m_b["svf"] = float(np.clip(float(svf_grid[row_b, col_b]) * r_svf_b, 0.05, 1.0))
                    m_t["svf"] = float(np.clip(float(svf_grid[row_t, col_t]) * r_svf_t, 0.05, 1.0))
                    new_table_svfs.extend([round(m_b["svf"], 4), round(m_t["svf"], 4)])
                tbl.module_svf = new_table_svfs

            if total_mods_weighted > 0:
                seasonal_tilt = round(total_tilt_weighted / total_mods_weighted, 1)

        if use_discrete_panels and discrete_modules:
            mod_svf_arr = np.array([m["svf"] for m in discrete_modules], dtype=np.float64)
            sum_mod_svf = float(mod_svf_arr.sum())
            avg_svf = sum_mod_svf / len(discrete_modules)
            all_cell_rows = np.stack([m["cell_rows"] for m in discrete_modules], axis=0)
            all_cell_cols = np.stack([m["cell_cols"] for m in discrete_modules], axis=0)
            mod_is_top_arr = np.array([m["is_top"] for m in discrete_modules], dtype=bool)
            row_to_pos = {r_idx: pos for pos, r_idx in enumerate(distinct_rows)}
            mod_row_pos = np.array([row_to_pos[m["table_row_index"]] for m in discrete_modules], dtype=np.intp)
        elif polygon_mask is not None:
            sum_mod_svf = 0.0
            avg_svf = float(np.mean(svf_grid[polygon_mask]))
        else:
            sum_mod_svf = 0.0
            avg_svf = float(np.mean(svf_grid))

        # 6. Compute power for all timesteps
        timeseries_metrics = []
        daylight_counter = 0

        peak_power_kw = 0.0
        peak_time = None
        sunrise_time = None
        sunset_time = None
        shaded_pct_list = []
        canopy_shaded_pct_list = []

        daylight_index_set = set(daylight_indices)

        # Precompute vectorized per-row irradiance, rack self-shading, and module obstruction across all daylight steps
        n_dl = len(daylight_indices)
        pre_poa_dir = None
        pre_poa_dif = None
        pre_rack_self = None
        pre_has_obs = None
        if use_discrete_panels and n_dl > 0:
            n_rows = len(distinct_rows)
            ref_slant = layout.tables[0].slant_height_m if layout.tables else 4.56
            ref_az = layout.tables[0].azimuth_deg if layout.tables else 180.0
            dl_zen = np.array([all_angles[i].zenith_deg for i in daylight_indices], dtype=np.float64)
            dl_az = np.array([all_angles[i].azimuth_deg for i in daylight_indices], dtype=np.float64)
            dl_el = np.array([all_angles[i].elevation_deg for i in daylight_indices], dtype=np.float64)
            dl_dni = np.array([irr.dni_w_m2 for irr in daylight_irradiance], dtype=np.float64)
            dl_dhi = np.array([irr.dhi_w_m2 for irr in daylight_irradiance], dtype=np.float64)
            dl_az_delta_rad = np.radians(dl_az - ref_az)
            dl_cos_az = np.cos(dl_az_delta_rad)
            dl_can_shade = (dl_cos_az > 0.001) & (dl_el > 0.0)
            dl_tan_el = np.tan(np.radians(np.maximum(dl_el, 1e-4)))
            dl_tan_az = np.where(np.cos(np.radians(dl_az - 180.0)) > 0.001, np.tan(np.radians(dl_az - 180.0)), 0.0)

            pre_poa_dir = np.empty((n_dl, n_rows), dtype=np.float64)
            pre_poa_dif = np.empty((n_dl, n_rows), dtype=np.float64)
            pre_rack_self = np.zeros((n_dl, n_rows), dtype=np.float64)

            for pos, r_idx in enumerate(distinct_rows):
                r_tilt = row_tilts.get(r_idx, seasonal_tilt)
                r_tilt_rad = np.radians(r_tilt)
                aoi_arr = pvlib.irradiance.aoi(r_tilt, ref_az, dl_zen, dl_az)
                pre_poa_dir[:, pos] = dl_dni * np.maximum(0.0, np.cos(np.radians(aoi_arr)))
                pre_poa_dif[:, pos] = dl_dhi * 0.5 * (1.0 + np.cos(r_tilt_rad))

                s_tilt = south_tilt_by_row.get(r_idx)
                s_tilt_rad = np.radians(s_tilt if s_tilt is not None else r_tilt)
                d_gap = layout.row_pitch_m - 0.5 * ref_slant * (np.cos(s_tilt_rad) + np.cos(r_tilt_rad))
                h_rise = ref_slant * np.sin(s_tilt_rad)
                tan_alpha_p = dl_tan_el / np.maximum(dl_cos_az, 1e-6)
                s_y = np.where(dl_can_shade & (tan_alpha_p > 1e-5), h_rise / np.maximum(tan_alpha_p, 1e-6), 0.0)
                denom = np.cos(r_tilt_rad) + np.sin(r_tilt_rad) / np.maximum(tan_alpha_p, 1e-6)
                pre_rack_self[:, pos] = np.where(
                    dl_can_shade & (tan_alpha_p > 1e-5) & (s_y > d_gap) & (denom > 1e-5),
                    np.clip(((s_y - d_gap) / np.maximum(denom, 1e-6)) / ref_slant, 0.0, 1.0),
                    0.0,
                )

            num_mods = len(discrete_modules)
            with with_span(
                "luxterra.simulation.discrete_pv_eval",
                {"module_count": num_mods, "row_count": len(distinct_rows)},
            ):
                pre_has_obs = np.zeros((n_dl, num_mods), dtype=bool)
                for i, m in enumerate(discrete_modules):
                    if m["is_front_row"] or not m["south_tables"]:
                        continue
                    row_pos = mod_row_pos[i]
                    active_dl = pre_rack_self[:, row_pos] > 1e-4
                    if not np.any(active_dl):
                        continue
                    pre_has_obs[active_dl, i] = has_south_rack_obstruction(
                        m["center_lon"],
                        m["center_lat"],
                        layout.row_pitch_m,
                        dl_tan_az[active_dl],
                        m["south_tables"],
                    )

        for idx, ts in enumerate(timestamps):
            py_dt = ts.to_pydatetime()
            ts_str = py_dt.isoformat()
            angles = all_angles[idx]

            if idx in daylight_index_set:
                if sunrise_time is None:
                    sunrise_time = ts_str
                sunset_time = ts_str

                mask = daylight_masks[daylight_counter]
                canopy_m = daylight_canopy_masks[daylight_counter] if has_canopy else None
                canopy_t_grid = (
                    daylight_canopy_transmittance[daylight_counter]
                    if (has_canopy and daylight_counter < len(daylight_canopy_transmittance))
                    else None
                )
                irradiance = daylight_irradiance[daylight_counter]

                if use_discrete_panels:
                    # Discrete module-level physics simulation (vectorized across all physical panels)
                    poa_dir_vec = pre_poa_dir[daylight_counter]
                    poa_dif_vec = pre_poa_dif[daylight_counter]
                    rack_self_vec = pre_rack_self[daylight_counter]

                    direct_mod_w = poa_dir_vec[mod_row_pos] * module_conv
                    mod_diffuse_w = poa_dif_vec[mod_row_pos] * module_conv * mod_svf_arr
                    rack_self_arr = rack_self_vec[mod_row_pos]

                    terrain_lit_cells = mask[all_cell_rows, all_cell_cols] > 0
                    if canopy_t_grid is not None:
                        canopy_tau_cells = canopy_t_grid[all_cell_rows, all_cell_cols]
                    elif canopy_m is not None:
                        canopy_tau_cells = np.where(canopy_m[all_cell_rows, all_cell_cols] > 0, 1.0, canopy_transmittance)
                    else:
                        canopy_tau_cells = np.ones((num_mods, CELL_ROWS, CELL_COLS), dtype=np.float64)

                    has_obstruction_arr = pre_has_obs[daylight_counter]

                    geo_frac, self_frac, canopy_frac, direct_frac = compute_split_halfcut_modules_batch(
                        terrain_lit_cells=terrain_lit_cells,
                        canopy_tau_cells=canopy_tau_cells,
                        rack_self_frac=rack_self_arr,
                        is_top=mod_is_top_arr,
                        has_obstruction=has_obstruction_arr,
                    )

                    incident_total = float(direct_mod_w.sum())
                    diffuse_total = float(mod_diffuse_w.sum())
                    num_terrain_shaded = float(geo_frac.sum())
                    num_canopy_shaded = float(
                        np.minimum(1.0, canopy_frac / max(1e-6, 1.0 - canopy_transmittance)).sum()
                    )
                    total_geo_loss_kw = float((direct_mod_w * geo_frac).sum())
                    total_self_loss_kw = float((direct_mod_w * self_frac).sum())
                    total_canopy_loss_kw = float((direct_mod_w * canopy_frac).sum())
                    total_power_kw = float(np.maximum(0.0, direct_mod_w * direct_frac + mod_diffuse_w).sum())

                    incident_power_kw = round(incident_total, 3)
                    diffuse_power_kw = round(diffuse_total, 3)
                    unshaded_power_kw = round(incident_power_kw + diffuse_power_kw, 3)
                    percent_shaded = round((num_terrain_shaded / num_mods) * 100.0, 2)
                    canopy_shaded_pct = round((num_canopy_shaded / num_mods) * 100.0, 2)
                    shaded_pct_list.append(percent_shaded)
                    canopy_shaded_pct_list.append(canopy_shaded_pct)

                    power_kw = round(total_power_kw, 3)
                    canopy_loss_kw = round(total_canopy_loss_kw, 3)
                    self_shading_loss_kw = round(total_self_loss_kw, 3)
                    geological_loss_kw = round(total_geo_loss_kw, 3)
                else:
                    total_active_cells = int(np.count_nonzero(polygon_mask)) if polygon_mask is not None else int(mask.size)
                    conv_factor = cell_area_m2 * pv_cfg.effective_gcr * pv_cfg.module_efficiency * pv_cfg.system_derate / 1000.0

                    incident_power_kw = round(
                        total_active_cells * irradiance.poa_direct_w_m2 * conv_factor,
                        3
                    )
                    diffuse_power_kw = round(
                        total_active_cells * irradiance.poa_diffuse_w_m2 * avg_svf * conv_factor,
                        3
                    )
                    unshaded_power_kw = round(incident_power_kw + diffuse_power_kw, 3)

                    if polygon_mask is not None:
                        t_unshaded = (mask > 0) & polygon_mask
                        t_unshaded_cells = int(np.count_nonzero(t_unshaded))
                        percent_shaded = round((1.0 - (t_unshaded_cells / total_active_cells)) * 100.0, 2) if total_active_cells > 0 else 0.0
                    else:
                        t_unshaded = mask > 0
                        t_unshaded_cells = int(np.count_nonzero(t_unshaded))
                        percent_shaded = round((1.0 - (t_unshaded_cells / mask.size)) * 100.0, 2) if mask.size > 0 else 0.0

                    direct_terrain_unshaded_kw = t_unshaded_cells * irradiance.poa_direct_w_m2 * conv_factor

                    # Calculate array self-shading fraction from 3D layout geometry (ground-mount racks only)
                    if request.deployment_mode == DeploymentMode.GROUND_MOUNT and layout is not None:
                        f_self = calculate_array_self_shading_fraction(layout, angles.azimuth_deg, angles.elevation_deg)
                    else:
                        f_self = 0.0

                    # Self-shading blocks f_self of direct beam on terrain-unshaded cells (opaque solid shade)
                    if f_self > 0.0 and irradiance.poa_direct_w_m2 > 0.001:
                        self_shading_loss_kw = round(float(f_self * direct_terrain_unshaded_kw), 3)
                    else:
                        self_shading_loss_kw = 0.0

                    unblocked_direct_kw = max(0.0, direct_terrain_unshaded_kw - self_shading_loss_kw)

                    # Vegetative tree canopy attenuates remaining unblocked direct beam
                    if canopy_m is not None and irradiance.poa_direct_w_m2 > 0.001:
                        c_shaded = t_unshaded & (~(canopy_m > 0))
                        canopy_shaded_cells = int(np.count_nonzero(c_shaded))
                        canopy_shaded_pct = round((canopy_shaded_cells / total_active_cells) * 100.0, 2) if total_active_cells > 0 else 0.0
                    else:
                        canopy_shaded_cells = 0
                        canopy_shaded_pct = 0.0

                    shaded_pct_list.append(percent_shaded)
                    canopy_shaded_pct_list.append(canopy_shaded_pct)

                    if t_unshaded_cells > 0:
                        if canopy_t_grid is not None:
                            avg_canopy_loss_frac = float(np.mean(1.0 - canopy_t_grid[t_unshaded]))
                            canopy_loss_kw = round(unblocked_direct_kw * avg_canopy_loss_frac, 3)
                        else:
                            canopy_loss_kw = round(
                                (canopy_shaded_cells / t_unshaded_cells) * unblocked_direct_kw * (1.0 - canopy_transmittance),
                                3
                            )
                    else:
                        canopy_loss_kw = 0.0

                    direct_reaching_kw = max(0.0, unblocked_direct_kw - canopy_loss_kw)
                    power_kw = round(direct_reaching_kw + diffuse_power_kw, 3)
                    geological_loss_kw = round(
                        max(0.0, incident_power_kw - direct_terrain_unshaded_kw),
                        3
                    )

                if power_kw > peak_power_kw:
                    peak_power_kw = power_kw
                    peak_time = ts_str

                is_diffuse_only = bool(angles.elevation_deg > 0.0 and irradiance.poa_direct_w_m2 <= 0.001 and unshaded_power_kw > 0.0)

                timeseries_metrics.append(
                    TimestepMetric(
                        timestamp=ts_str,
                        solar_azimuth_deg=round(angles.azimuth_deg, 2),
                        solar_elevation_deg=round(angles.elevation_deg, 2),
                        power_kw=power_kw,
                        unshaded_power_kw=unshaded_power_kw,
                        incident_power_kw=incident_power_kw,
                        diffuse_power_kw=diffuse_power_kw,
                        dni_w_m2=round(irradiance.dni_w_m2, 2),
                        dhi_w_m2=round(irradiance.dhi_w_m2, 2),
                        canopy_loss_kw=canopy_loss_kw,
                        geological_loss_kw=geological_loss_kw,
                        self_shading_loss_kw=self_shading_loss_kw,
                        percent_shaded=percent_shaded,
                        canopy_shaded_pct=canopy_shaded_pct,
                        is_daylight=True,
                        mask_index=daylight_counter,
                        optimal_tilt_deg=seasonal_tilt,
                        is_diffuse_only=is_diffuse_only
                    )
                )
                daylight_counter += 1
            else:
                # Nighttime frame
                timeseries_metrics.append(
                    TimestepMetric(
                        timestamp=ts_str,
                        solar_azimuth_deg=round(angles.azimuth_deg, 2),
                        solar_elevation_deg=round(angles.elevation_deg, 2),
                        power_kw=0.0,
                        unshaded_power_kw=0.0,
                        incident_power_kw=0.0,
                        diffuse_power_kw=0.0,
                        canopy_loss_kw=0.0,
                        geological_loss_kw=0.0,
                        self_shading_loss_kw=0.0,
                        percent_shaded=100.0,
                        canopy_shaded_pct=0.0,
                        is_daylight=False,
                        mask_index=None,
                        optimal_tilt_deg=seasonal_tilt,
                        is_diffuse_only=False
                    )
                )

        # Numerical integration using trapezoidal rule over 24h curve
        power_values = [m.power_kw for m in timeseries_metrics]
        unshaded_power_values = [m.unshaded_power_kw for m in timeseries_metrics]
        canopy_loss_values = [m.canopy_loss_kw for m in timeseries_metrics]
        self_shading_values = [m.self_shading_loss_kw for m in timeseries_metrics]

        total_daily_kwh = float(np.trapezoid(power_values, dx=step_min / 60.0))
        unshaded_daily_kwh = float(np.trapezoid(unshaded_power_values, dx=step_min / 60.0))
        canopy_loss_kwh = float(np.trapezoid(canopy_loss_values, dx=step_min / 60.0))
        canopy_loss_pct = float(round((canopy_loss_kwh / unshaded_daily_kwh * 100.0), 1)) if unshaded_daily_kwh > 0 else 0.0
        self_shading_loss_kwh = float(np.trapezoid(self_shading_values, dx=step_min / 60.0))
        self_shading_loss_pct = float(round((self_shading_loss_kwh / unshaded_daily_kwh * 100.0), 1)) if unshaded_daily_kwh > 0 else 0.0
        unshaded_peak_kw = float(max(unshaded_power_values)) if unshaded_power_values else 0.0

        # 7. Encode daytime masks
        # When context_expansion is active, keep full-frame shading across the entire context window!
        # Only when NO context expansion is present and an oblong polygon is selected do we clip shadows to the polygon.
        def _clip_and_encode(t_masks, c_masks):
            if visual_clip_mask is not None and t_masks:
                outside = ~visual_clip_mask
                for m, cm in zip(t_masks, c_masks):
                    m[outside] = 1  # 1 = transparent in UI canvas
                    cm[outside] = 1
            return encode_masks_batch(t_masks), encode_masks_batch(c_masks)

        with with_span("luxterra.simulation.encode_masks", {"frame_count": len(daylight_masks)}):
            encoded_masks, encoded_canopy_masks = _clip_and_encode(daylight_masks, daylight_canopy_masks)
        encoded_visual_masks = None
        encoded_visual_canopy_masks = None
        if visual_daylight_masks is not None and visual_daylight_canopy_masks is not None:
            encoded_visual_masks, encoded_visual_canopy_masks = _clip_and_encode(
                visual_daylight_masks, visual_daylight_canopy_masks
            )

        def _encode_shade_levels(paths, precomputed_arr=None):
            if precomputed_arr is not None:
                return [base64.b64encode(precomputed_arr[i].tobytes()).decode("ascii") for i in range(precomputed_arr.shape[0])]
            if not paths:
                return None
            out = []
            for p_grid in paths:
                lvl = quantize_canopy_shade_levels(p_grid, canopy_transmittance)
                if visual_clip_mask is not None:
                    lvl = lvl.copy()
                    lvl[~visual_clip_mask] = 0
                flat = lvl.ravel()
                if flat.size & 1:
                    flat = np.pad(flat, (0, 1), mode="constant")
                packed = ((flat[0::2] << 4) | flat[1::2]).astype(np.uint8)
                out.append(base64.b64encode(packed.tobytes()).decode("ascii"))
            return out

        encoded_canopy_shade_levels = _encode_shade_levels(visual_daylight_paths, visual_canopy_shade_levels_arr)
        if (
            visual_daylight_paths is daylight_canopy_paths
            and visual_canopy_shade_levels_arr is None
            and ground_canopy_shade_levels_arr is None
        ):
            encoded_ground_canopy_shade_levels = encoded_canopy_shade_levels
        else:
            encoded_ground_canopy_shade_levels = _encode_shade_levels(daylight_canopy_paths, ground_canopy_shade_levels_arr)

        # Encode nighttime masks (0 = shaded inside shape, 1 = transparent outside)
        # When context_expansion is active, night covers the whole visual context boundary!
        night_grid = np.zeros((patch_h, patch_w), dtype=np.uint8)
        night_canopy_grid = np.ones((patch_h, patch_w), dtype=np.uint8)
        if visual_clip_mask is not None:
            night_grid[~visual_clip_mask] = 1
            night_canopy_grid[~visual_clip_mask] = 1
        encoded_night_mask = encode_mask_bitmask(night_grid)
        encoded_night_canopy_mask = encode_mask_bitmask(night_canopy_grid)

        # 8. Daily Summary
        daylight_hours = round(len(daylight_indices) * (step_min / 60.0), 2)
        avg_shaded = round(float(np.mean(shaded_pct_list)), 2) if shaded_pct_list else 0.0
        avg_canopy_shaded = round(float(np.mean(canopy_shaded_pct_list)), 2) if canopy_shaded_pct_list else 0.0

        daily_summary = DailySummary(
            total_daily_kwh=round(total_daily_kwh, 2),
            unshaded_daily_kwh=round(unshaded_daily_kwh, 2),
            canopy_loss_kwh=round(canopy_loss_kwh, 2),
            canopy_loss_pct=round(canopy_loss_pct, 1),
            self_shading_loss_kwh=round(self_shading_loss_kwh, 2),
            self_shading_loss_pct=round(self_shading_loss_pct, 1),
            peak_power_kw=round(peak_power_kw, 2),
            unshaded_peak_kw=round(unshaded_peak_kw, 2),
            peak_time=peak_time,
            sunrise_time=sunrise_time,
            sunset_time=sunset_time,
            daylight_hours=daylight_hours,
            avg_shaded_pct=avg_shaded,
            avg_canopy_shaded_pct=avg_canopy_shaded,
            avg_sky_view_factor=round(avg_svf, 3),
            optimal_tilt_deg=seasonal_tilt,
            total_panels=layout.total_panels if layout else None,
            installed_dc_kw=layout.installed_dc_kw if layout else None
        )

        effective_area = polygon_area_m2 if polygon_area_m2 is not None else geo_info["patch_area_m2"]

        metadata = SimulateMetadata(
            patch_width_m=round(geo_info["patch_width_m"], 2),
            patch_height_m=round(geo_info["patch_height_m"], 2),
            patch_area_m2=round(effective_area, 2),
            patch_bounds_wgs84=list(geo_info["patch_bounds_wgs84"]),
            grid_rows=patch_h,
            grid_cols=patch_w,
            median_elevation_m=round(median_elev, 2),
            crs=elev_data["crs"],
            tile_source=elev_data["tile_source"],
            dsm_tile_source=dsm_tile_source,
            has_canopy_data=has_canopy,
            include_tree_canopy=request.include_tree_canopy,
            canopy_mode=request.canopy_mode,
            canopy_transmittance=round(canopy_transmittance, 3),
            cloud_cover=round(float(request.cloud_cover), 3),
            avg_sky_view_factor=round(avg_svf, 3),
            date=request.date,
            time_step_minutes=step_min,
            buffer_meters=request.buffer_meters,
            resolution_m=request.resolution_m,
            deployment_mode=pv_cfg.deployment_mode.value,
            effective_gcr=pv_cfg.effective_gcr,
            module_efficiency=pv_cfg.module_efficiency,
            system_derate=pv_cfg.system_derate,
            optimal_tilt_deg=seasonal_tilt
        )

        # Quantize Canopy Height Model (CHM) in 0.5m units for front-end shadow ray-marching & Canopy overlay
        chm_base64 = None
        if has_canopy and "chm" in elev_data:
            patch_chm = elev_data["chm"][patch_slice_y, patch_slice_x]
            # Quantize to 0.5m units in uint8 (0..127.5m)
            chm_uint8 = np.clip(np.round(patch_chm * 2.0), 0, 255).astype(np.uint8)
            if visual_clip_mask is not None:
                chm_uint8[~visual_clip_mask] = 0
            chm_base64 = base64.b64encode(chm_uint8.tobytes()).decode("ascii")

        # Compute shaded-relief Geology grid (0..254, 255=outside) from post-override dtm_grid
        patch_dtm = dtm_grid[patch_slice_y, patch_slice_x].astype(np.float32)
        if patch_dtm.size > 0 and patch_h >= 2 and patch_w >= 2:
            res_m = max(0.25, float(request.resolution_m))
            dz_dy, dz_dx = np.gradient(patch_dtm, res_m, res_m)
            slope = np.arctan(np.hypot(dz_dx, dz_dy))
            aspect = np.arctan2(-dz_dx, dz_dy)
            # NW sun (azimuth 315 deg, altitude 45 deg) for natural cartographic hillshade
            az_rad = np.radians(315.0)
            alt_rad = np.radians(45.0)
            hs = (
                np.sin(alt_rad) * np.cos(slope)
                + np.cos(alt_rad) * np.sin(slope) * np.cos(az_rad - aspect)
            )
            hs_norm = np.clip(0.5 * (hs + 1.0) if np.min(hs) < 0 else hs, 0.0, 1.0)
            if visual_clip_mask is not None and np.any(visual_clip_mask):
                dtm_vals = patch_dtm[visual_clip_mask]
            else:
                dtm_vals = patch_dtm
            e_min = float(np.min(dtm_vals))
            e_max = float(np.max(dtm_vals))
            e_span = max(1.0, e_max - e_min)
            elev_norm = np.clip((patch_dtm - e_min) / e_span, 0.0, 1.0)
            rel_val = 0.65 * hs_norm + 0.35 * elev_norm
            geology_u8 = np.clip(np.round(rel_val * 254.0), 0, 254).astype(np.uint8)
        else:
            geology_u8 = np.full((patch_h, patch_w), 128, dtype=np.uint8)
        if visual_clip_mask is not None:
            geology_u8[~visual_clip_mask] = 255
        geology_u8_b64 = base64.b64encode(geology_u8.tobytes()).decode("ascii")

        # 9. Compute spatial daily solar potential map across the Shadow Box when context_bbox is active
        solar_potential: Optional[SolarPotentialSummary] = None
        if has_context_expansion and daylight_angles:
            with with_span("luxterra.simulation.solar_potential", {"grid_rows": patch_h, "grid_cols": patch_w}):
                cs_irradiance = cs_irr_for_tilts

                sin_elev_arr = np.sin(np.radians([a.elevation_deg for a in daylight_angles])).astype(np.float32)
                dni_cs_arr = np.array([ir.dni_w_m2 for ir in cs_irradiance], dtype=np.float32)
                bhi_cs = dni_cs_arr * sin_elev_arr
                dhi_cs = np.array([ir.dhi_w_m2 for ir in cs_irradiance], dtype=np.float32)
                step_hours = step_min / 60.0
                cs_direct_wh_m2 = float(np.sum(bhi_cs) * step_hours)
                cs_diffuse_wh_m2 = float(np.sum(dhi_cs) * step_hours)

                has_roof_normals = patch_roof_mask is not None and patch_roof_normals is not None and np.any(patch_roof_mask)
                if has_roof_normals:
                    rn_x_sp = patch_roof_normals[patch_roof_mask, 0]
                    rn_y_sp = patch_roof_normals[patch_roof_mask, 1]
                    rn_z_sp = patch_roof_normals[patch_roof_mask, 2]

                acc_direct = np.zeros((patch_h, patch_w), dtype=np.float32)
                total_bhi_cs = float(np.sum(bhi_cs))
                if total_bhi_cs > 1e-6:
                    for k, w_bhi in enumerate(bhi_cs):
                        if w_bhi <= 0.0:
                            continue
                        t_mask = (daylight_masks[k] > 0).astype(np.float32)
                        if has_canopy and daylight_canopy_transmittance and k < len(daylight_canopy_transmittance):
                            t_mask *= daylight_canopy_transmittance[k]
                        elif has_canopy and daylight_canopy_masks and k < len(daylight_canopy_masks):
                            c_lit = daylight_canopy_masks[k] > 0
                            t_mask *= np.where(c_lit, 1.0, float(canopy_transmittance)).astype(np.float32)
                        if has_roof_normals:
                            ang = daylight_angles[k]
                            az_r = math.radians(ang.azimuth_deg)
                            el_r = math.radians(ang.elevation_deg)
                            cos_el = math.cos(el_r)
                            sx = cos_el * math.sin(az_r)
                            sy = cos_el * math.cos(az_r)
                            sz = math.sin(el_r)
                            cos_inc = np.maximum(0.0, rn_x_sp * sx + rn_y_sp * sy + rn_z_sp * sz).astype(np.float32)
                            acc_direct += float(w_bhi) * t_mask
                            # Replace horizontal BHI contribution on roof pixels with true tilted-plane POA direct beam
                            acc_direct[patch_roof_mask] += (
                                float(dni_cs_arr[k]) * cos_inc - float(w_bhi)
                            ) * t_mask[patch_roof_mask]
                        else:
                            acc_direct += float(w_bhi) * t_mask
                    direct_ratio_grid = np.clip(acc_direct / total_bhi_cs, 0.0, 1.0)
                else:
                    direct_ratio_grid = np.zeros((patch_h, patch_w), dtype=np.float32)

                diffuse_svf_grid = np.clip(svf_grid, 0.0, 1.0).astype(np.float32)
                if has_roof_normals:
                    # Liu & Jordan tilted-plane sky view factor (1 + cos(tilt)) / 2
                    diffuse_svf_grid = diffuse_svf_grid.copy()
                    diffuse_svf_grid[patch_roof_mask] *= (0.5 * (1.0 + rn_z_sp)).astype(np.float32)

                bhi_beam, dhi_circum, dhi_iso = decompose_anisotropic_cloud_irradiance(
                    [ir.dni_w_m2 for ir in cs_irradiance],
                    [ir.dhi_w_m2 for ir in cs_irradiance],
                    [a.elevation_deg for a in daylight_angles],
                    request.cloud_cover,
                )
                eff_directional_sum = float(np.sum(bhi_beam + dhi_circum))
                eff_isotropic_sum = float(np.sum(dhi_iso))
                cs_total = max(1e-6, total_bhi_cs + float(np.sum(dhi_cs)))
                potential_grid = np.clip(
                    (eff_directional_sum * direct_ratio_grid + eff_isotropic_sum * diffuse_svf_grid) / cs_total,
                    0.0,
                    1.0,
                )

                direct_u8 = np.clip(np.round(direct_ratio_grid * 100.0), 0, 100).astype(np.uint8)
                diffuse_u8 = np.clip(np.round(diffuse_svf_grid * 100.0), 0, 100).astype(np.uint8)
                potential_u8 = np.clip(np.round(potential_grid * 100.0), 0, 100).astype(np.uint8)
                if visual_clip_mask is not None:
                    outside_ctx = ~visual_clip_mask
                    direct_u8[outside_ctx] = 255
                    diffuse_u8[outside_ctx] = 255
                    potential_u8[outside_ctx] = 255

                solar_potential = SolarPotentialSummary(
                    potential_u8_b64=base64.b64encode(potential_u8.tobytes()).decode("ascii"),
                    direct_ratio_u8_b64=base64.b64encode(direct_u8.tobytes()).decode("ascii"),
                    diffuse_svf_u8_b64=base64.b64encode(diffuse_u8.tobytes()).decode("ascii"),
                    clear_sky_direct_wh_m2=round(cs_direct_wh_m2, 2),
                    clear_sky_diffuse_wh_m2=round(cs_diffuse_wh_m2, 2),
                )

        return SimulateResponse(
            metadata=metadata,
            daily_summary=daily_summary,
            timeseries=timeseries_metrics,
            mask_encoding="bitmask_base64",
            masks=encoded_masks,
            canopy_masks=encoded_canopy_masks,
            visual_masks=encoded_visual_masks,
            visual_canopy_masks=encoded_visual_canopy_masks,
            canopy_shade_levels=encoded_canopy_shade_levels,
            ground_canopy_shade_levels=encoded_ground_canopy_shade_levels,
            canopy_transmittance=canopy_transmittance,
            layout=layout,
            night_mask=encoded_night_mask,
            night_canopy_mask=encoded_night_canopy_mask,
            chm_base64=chm_base64,
            geology_u8_b64=geology_u8_b64,
            solar_potential=solar_potential,
        )

    def run_annual_simulation(
        self,
        request: AnnualSimulateRequest,
        cancel_event: Optional[threading.Event] = None,
    ) -> AnnualSimulateResponse:
        """
        Executes a fast, site-specific 12-month climatology-weighted simulation using
        the site's actual HRDEM LiDAR DTM/DSM, canopy phenology (refined by MRNF forest cover),
        shade overrides, 3D Sky View Factor, and row self-shading.
        """
        return self._run_annual_simulation_impl(request, cancel_event=cancel_event)

    def _run_annual_simulation_impl(
        self,
        request: AnnualSimulateRequest,
        cancel_event: Optional[threading.Event] = None,
    ) -> AnnualSimulateResponse:
        _check_cancelled(cancel_event)
        solar_bbox = request.bbox
        center_lon = (solar_bbox.min_lon + solar_bbox.max_lon) / 2.0
        center_lat = (solar_bbox.min_lat + solar_bbox.max_lat) / 2.0
        is_rooftop = (request.deployment_mode == DeploymentMode.ROOFTOP)
        stand_height = 0.0 if is_rooftop else 1.5
        cover_type = request.forest_cover_type

        with with_span("luxterra.annual.elevation_fetch", {"year": request.year}):
            elev_data = self.elevation_provider.get_elevation_window(
                min_lon=solar_bbox.min_lon,
                min_lat=solar_bbox.min_lat,
                max_lon=solar_bbox.max_lon,
                max_lat=solar_bbox.max_lat,
                buffer_meters=request.buffer_meters,
                target_resolution_m=request.resolution_m,
            )

        dtm_grid = elev_data.get("dtm", elev_data["buffered_elevation"])
        dsm_grid = elev_data.get("dsm", dtm_grid)
        has_canopy = (
            bool(elev_data.get("has_canopy", False))
            and request.include_tree_canopy
            and (request.canopy_mode.lower().strip() != "bare_terrain")
        )
        patch_slice_y = elev_data["patch_slice_y"]
        patch_slice_x = elev_data["patch_slice_x"]
        median_elev = elev_data["median_elevation_m"]
        geo_info = elev_data["geo_info"]

        patch_roof_mask = None
        patch_roof_normals = None
        if request.shade_overrides:
            dtm_grid, dsm_grid, overridden_chm, roof_mask_full, roof_normals_full = _apply_shade_overrides(
                dtm_grid, dsm_grid, elev_data.get("chm"), geo_info, request.shade_overrides, return_roof_normals=True
            )
            if overridden_chm is not None:
                elev_data["chm"] = overridden_chm
            if roof_mask_full is not None and np.any(roof_mask_full[patch_slice_y, patch_slice_x]):
                patch_roof_mask = roof_mask_full[patch_slice_y, patch_slice_x]
                patch_roof_normals = roof_normals_full[patch_slice_y, patch_slice_x]

        patch_h = patch_slice_y.stop - patch_slice_y.start
        patch_w = patch_slice_x.stop - patch_slice_x.start
        cell_area_m2 = request.resolution_m * request.resolution_m

        target_crs = elev_data["crs"]
        patch_transform = _resolve_patch_transform(
            elev_data, geo_info, patch_slice_x, patch_slice_y, patch_h, patch_w
        )
        wgs84_to_utm = get_transformer("EPSG:4326", target_crs)
        inv_patch_transform = ~patch_transform

        active_polygons = _extract_active_polygons(request.polygon, request.polygons)
        polygon_mask, polygon_area_m2 = _rasterize_active_polygons(
            active_polygons, target_crs, patch_transform, patch_h, patch_w
        )

        fixed_tilt_deg = 30.0 if is_rooftop else compute_fixed_annual_tilt(center_lat)
        layout = _pack_ground_layout(
            self.packing_engine,
            request.deployment_mode,
            active_polygons,
            solar_bbox,
            center_lat,
            fixed_tilt_deg,
        )
        pv_cfg = _build_pv_config(request)

        # Resolve cover-specific winter diffuse transmittance for seasonal SVF interpolation
        _, cover_winter_diffuse = WINTER_TRANSMITTANCE_BY_COVER.get(
            (cover_type or "").lower().strip(), (0.60, WINTER_DIFFUSE)
        )

        # Prepare discrete module cell grids (ground-mount with polygons)
        use_discrete_panels = bool(
            active_polygons
            and request.deployment_mode == DeploymentMode.GROUND_MOUNT
            and layout is not None
            and layout.total_panels > 0
        )

        discrete_modules = []
        module_conv = 0.0
        tables_by_row = {}
        distinct_rows = []
        if use_discrete_panels and layout is not None and layout.tables:
            module_area_m2 = layout.module_width_m * layout.module_length_m
            module_conv = module_area_m2 * pv_cfg.module_efficiency * pv_cfg.system_derate / 1000.0
            _compute_pair_geometry = _make_pair_geometry_fn(wgs84_to_utm, inv_patch_transform, patch_w, patch_h)

            for tbl in layout.tables:
                tables_by_row.setdefault(tbl.row_index, []).append(tbl)
            distinct_rows = sorted(tables_by_row.keys())
            min_row_index = distinct_rows[0] if distinct_rows else 0

            for tbl in layout.tables:
                corners = tbl.corners_wgs84
                if not corners or len(corners) < 4:
                    continue
                panel_count = tbl.panel_count or 4
                num_pairs = max(1, panel_count // 2)
                south_tables = tables_by_row.get(tbl.row_index - 1, [])
                is_front_row = (tbl.row_index == min_row_index) or not south_tables

                for k in range(num_pairs):
                    (
                        c_lon_b, c_lat_b, row_b, col_b, cell_rows_b, cell_cols_b,
                        c_lon_t, c_lat_t, row_t, col_t, cell_rows_t, cell_cols_t,
                    ) = _compute_pair_geometry(corners, k, num_pairs)

                    has_south_rack = False
                    if not is_front_row and south_tables:
                        for st in south_tables:
                            sc = st.corners_wgs84
                            if not sc or len(sc) < 4:
                                continue
                            if min(sc[0][0], sc[3][0]) <= c_lon_b <= max(sc[1][0], sc[2][0]):
                                has_south_rack = True
                                break

                    discrete_modules.append({
                        "row_idx": row_b,
                        "col_idx": col_b,
                        "cell_rows": cell_rows_b,
                        "cell_cols": cell_cols_b,
                        "is_front_row": is_front_row,
                        "is_top": False,
                        "has_south_rack": has_south_rack,
                        "center_lon": c_lon_b,
                        "center_lat": c_lat_b,
                        "south_tables": south_tables,
                        "slant_height_m": tbl.slant_height_m or 4.56,
                    })
                    discrete_modules.append({
                        "row_idx": row_t,
                        "col_idx": col_t,
                        "cell_rows": cell_rows_t,
                        "cell_cols": cell_cols_t,
                        "is_front_row": is_front_row,
                        "is_top": True,
                        "has_south_rack": has_south_rack,
                        "center_lon": c_lon_t,
                        "center_lat": c_lat_t,
                        "south_tables": south_tables,
                        "slant_height_m": tbl.slant_height_m or 4.56,
                    })

        # Build 12 monthly representative days (15th of each month) and gather all daylight angles
        step_min = request.time_step_minutes
        step_hours = step_min / 60.0
        month_specs = []
        all_angle_pairs = []
        tilts_by_month = []
        ref_slant = layout.tables[0].slant_height_m if layout and layout.tables else 4.56
        ref_az = layout.tables[0].azimuth_deg if layout and layout.tables else 180.0
        row_pitch_m = float(layout.row_pitch_m or 10.0) if layout else 10.0
        interior_row_frac = (
            sum(1 for m in discrete_modules if not m["is_front_row"]) / max(1, len(discrete_modules))
            if discrete_modules else 0.0
        )

        for m in range(1, 13):
            rep_date = date(request.year, m, 15)
            start_dt = datetime.combine(rep_date, time(0, 0), tzinfo=TZ_QUEBEC)
            end_dt = datetime.combine(rep_date, time(23, 59, 59), tzinfo=TZ_QUEBEC)
            ts = pd.date_range(start=start_dt, end=end_dt, freq=f"{step_min}min")
            angles_all = self.solar_engine.calculate_solar_angles_series(ts, center_lat, center_lon)

            dl_indices = [i for i, a in enumerate(angles_all) if a.elevation_deg > 0.0]
            dl_angles = [angles_all[i] for i in dl_indices]
            dl_times = ts[dl_indices] if dl_indices else pd.DatetimeIndex([], tz=TZ_QUEBEC)

            if request.tilt_strategy == "seasonal_monthly" and not is_rooftop and dl_angles:
                noon_tilt = round(float(np.clip(dl_angles[0].optimal_tilt_deg, 15.0, 68.0)), 1)
                if interior_row_frac > 0.05 and noon_tilt > fixed_tilt_deg:
                    # Pick the highest-yield tilt from candidates accounting for inter-row self-shading
                    dl_zen_c = np.array([a.zenith_deg for a in dl_angles], dtype=np.float64)
                    dl_az_c = np.array([a.azimuth_deg for a in dl_angles], dtype=np.float64)
                    dl_el_c = np.array([a.elevation_deg for a in dl_angles], dtype=np.float64)
                    sin_w = np.maximum(0.0, np.sin(np.radians(dl_el_c)))
                    best_tilt = fixed_tilt_deg
                    best_score = -1.0
                    for cand in sorted({fixed_tilt_deg, round(min(noon_tilt, 50.0), 1), noon_tilt}):
                        aoi_c = pvlib.irradiance.aoi(cand, ref_az, dl_zen_c, dl_az_c)
                        cos_c = np.maximum(0.0, np.cos(np.radians(aoi_c)))
                        self_c = _compute_uniform_rack_self_shading(
                            dl_az_c, dl_el_c, ref_az, ref_slant, row_pitch_m, cand
                        )
                        eff_dir = cos_c * (1.0 - interior_row_frac * self_c)
                        score = float(np.sum(sin_w * (0.78 * eff_dir + 0.22 * 0.5 * (1.0 + np.cos(np.radians(cand))))))
                        if score > best_score:
                            best_score = score
                            best_tilt = cand
                    m_tilt = best_tilt
                else:
                    m_tilt = noon_tilt
            else:
                m_tilt = fixed_tilt_deg
            tilts_by_month.append(m_tilt)

            offset_start = len(all_angle_pairs)
            for a in dl_angles:
                all_angle_pairs.append((a.azimuth_deg, a.elevation_deg))
            offset_end = len(all_angle_pairs)

            trans = calculate_canopy_transmittance(
                rep_date, mode=request.canopy_mode, forest_cover_type=cover_type
            )
            month_specs.append({
                "month": m,
                "label": MONTH_LABELS[m - 1],
                "days": MONTH_DAYS[m - 1],
                "tilt_deg": m_tilt,
                "trans": trans,
                "dl_times": dl_times,
                "dl_angles": dl_angles,
                "slice": (offset_start, offset_end),
            })

        climate_profile, monthly_clouds, monthly_snow = get_monthly_cloud_and_snow(
            center_lat,
            center_lon,
            tilts_by_month,
            snow_loss_mode=request.snow_loss_mode,
        )

        # Acquire GPU/occlusion semaphore ONLY for SVF + batched ray-marching (releases during I/O & CPU aggregation)
        def _compute_svf(diff_tau: float) -> np.ndarray:
            if hasattr(self.occlusion_engine, "compute_sky_view_factor"):
                res = self.occlusion_engine.compute_sky_view_factor(
                    dtm_grid=dtm_grid,
                    dsm_grid=dsm_grid,
                    patch_slice_y=patch_slice_y,
                    patch_slice_x=patch_slice_x,
                    resolution_m=request.resolution_m,
                    max_search_radius_m=min(request.buffer_meters, 500.0),
                    num_azimuths=32,
                    is_rooftop=is_rooftop,
                    ground_stand_height_m=1.5,
                    include_tree_canopy=has_canopy,
                    canopy_transmittance=diff_tau,
                    roi_mask=polygon_mask,
                )
                if isinstance(res, np.ndarray) and res.shape == (patch_h, patch_w):
                    return res
            return np.ones((patch_h, patch_w), dtype=np.float32)

        _check_cancelled(cancel_event)
        all_terrain_masks = []
        all_canopy_masks = []
        all_canopy_paths = []
        with _SIMULATION_SEMAPHORE:
            if has_canopy and request.canopy_mode == "seasonal" and abs(cover_winter_diffuse - SUMMER_DIFFUSE) > 1e-4:
                svf_summer = _compute_svf(SUMMER_DIFFUSE)
                svf_winter = _compute_svf(cover_winter_diffuse)
            else:
                ref_tau = calculate_canopy_transmittance(
                    f"{request.year}-06-15", mode=request.canopy_mode, forest_cover_type=cover_type
                ).diffuse
                svf_summer = _compute_svf(ref_tau)
                svf_winter = svf_summer

            if all_angle_pairs:
                with with_span(
                    "luxterra.annual.raymarch",
                    {"total_frames": len(all_angle_pairs), "grid_rows": patch_h, "grid_cols": patch_w},
                ):
                    if has_canopy and hasattr(self.occlusion_engine, "compute_dual_shadow_masks_with_path_batch"):
                        all_terrain_masks, all_canopy_masks, all_canopy_paths = (
                            self.occlusion_engine.compute_dual_shadow_masks_with_path_batch(
                                dtm_grid=dtm_grid,
                                dsm_grid=dsm_grid,
                                patch_slice_y=patch_slice_y,
                                patch_slice_x=patch_slice_x,
                                sun_angles=all_angle_pairs,
                                resolution_m=request.resolution_m,
                                max_search_radius_m=request.buffer_meters,
                                is_rooftop=is_rooftop,
                                ground_stand_height_m=stand_height,
                                include_tree_canopy=has_canopy,
                            )
                        )
                    else:
                        all_terrain_masks, all_canopy_masks = (
                            self.occlusion_engine.compute_dual_shadow_masks_batch(
                                dtm_grid=dtm_grid,
                                dsm_grid=dsm_grid,
                                patch_slice_y=patch_slice_y,
                                patch_slice_x=patch_slice_x,
                                sun_angles=all_angle_pairs,
                                resolution_m=request.resolution_m,
                                max_search_radius_m=request.buffer_meters,
                                is_rooftop=is_rooftop,
                                ground_stand_height_m=stand_height,
                                include_tree_canopy=has_canopy,
                            )
                        )

        # Pre-stack discrete module arrays
        if use_discrete_panels and discrete_modules:
            all_cell_rows = np.stack([m["cell_rows"] for m in discrete_modules], axis=0)
            all_cell_cols = np.stack([m["cell_cols"] for m in discrete_modules], axis=0)
            mod_is_top_arr = np.array([m["is_top"] for m in discrete_modules], dtype=bool)
            num_mods = len(discrete_modules)
        else:
            all_cell_rows = None
            all_cell_cols = None
            mod_is_top_arr = None
            num_mods = 0

        total_active_cells = (
            int(np.count_nonzero(polygon_mask))
            if polygon_mask is not None
            else (patch_h * patch_w)
        )
        grid_conv_factor = (
            cell_area_m2 * pv_cfg.effective_gcr * pv_cfg.module_efficiency * pv_cfg.system_derate / 1000.0
        )

        # Evaluate each month
        monthly_entries: List[MonthlyYieldEntry] = []
        annual_energy_kwh = 0.0
        unshaded_annual_kwh = 0.0
        clear_sky_annual_kwh = 0.0
        annual_terrain_loss_kwh = 0.0
        annual_canopy_loss_kwh = 0.0
        annual_self_loss_kwh = 0.0
        annual_snow_loss_kwh = 0.0

        for idx, spec in enumerate(month_specs):
            m_tilt = spec["tilt_deg"]
            m_tilt_rad = np.radians(m_tilt)
            trans = spec["trans"]
            c_frac = monthly_clouds[idx]
            snow_frac = monthly_snow[idx]
            s_start, s_end = spec["slice"]
            dl_angles = spec["dl_angles"]
            dl_times = spec["dl_times"]
            n_dl = len(dl_angles)

            # Interpolate monthly SVF between summer (leaf-on) and cover-specific winter (leaf-off)
            if has_canopy and request.canopy_mode == "seasonal" and (cover_winter_diffuse > SUMMER_DIFFUSE):
                w_winter = float(
                    np.clip((trans.diffuse - SUMMER_DIFFUSE) / (cover_winter_diffuse - SUMMER_DIFFUSE), 0.0, 1.0)
                )
                svf_month = svf_summer + w_winter * (svf_winter - svf_summer)
            else:
                svf_month = svf_summer

            if n_dl == 0:
                monthly_entries.append(MonthlyYieldEntry(
                    month=spec["month"],
                    label=spec["label"],
                    days=spec["days"],
                    cloud_cover=c_frac,
                    snow_loss_pct=round(snow_frac * 100.0, 1),
                    canopy_transmittance=round(trans.direct, 3),
                    tilt_deg=m_tilt,
                    energy_kwh=0.0,
                    unshaded_kwh=0.0,
                    clear_sky_kwh=0.0,
                ))
                continue

            cs_irr = self.solar_engine.calculate_irradiance_series(
                dl_times, center_lat, center_lon, dl_angles, altitude_m=median_elev
            )
            dl_zen = np.array([a.zenith_deg for a in dl_angles], dtype=np.float64)
            dl_az = np.array([a.azimuth_deg for a in dl_angles], dtype=np.float64)
            dl_el = np.array([a.elevation_deg for a in dl_angles], dtype=np.float64)
            dni_cs = np.array([ir.dni_w_m2 for ir in cs_irr], dtype=np.float64)
            dhi_cs = np.array([ir.dhi_w_m2 for ir in cs_irr], dtype=np.float64)

            # Two-regime Quebec climatology expectation: (1 - c) clear days + c cloudy days (c_cloud=0.72)
            dni_ov, dhi_ov = apply_cloud_cover_to_irradiance(dni_cs, dhi_cs, dl_el, 0.72)
            dni_cl = (1.0 - c_frac) * dni_cs + c_frac * dni_ov
            dhi_cl = (1.0 - c_frac) * dhi_cs + c_frac * dhi_ov

            aoi_arr = pvlib.irradiance.aoi(m_tilt, ref_az, dl_zen, dl_az)
            cos_aoi = np.maximum(0.0, np.cos(np.radians(aoi_arr)))
            sky_tilt_factor = 0.5 * (1.0 + np.cos(m_tilt_rad))

            poa_dir_cl = dni_cl * cos_aoi
            poa_dif_cl = dhi_cl * sky_tilt_factor
            poa_dir_cs = dni_cs * cos_aoi
            poa_dif_cs = dhi_cs * sky_tilt_factor

            day_net_kwh = 0.0
            day_unshaded_kwh = 0.0
            day_clear_sky_kwh = 0.0
            day_terrain_loss_kwh = 0.0
            day_canopy_loss_kwh = 0.0
            day_self_loss_kwh = 0.0

            if use_discrete_panels and num_mods > 0:
                mod_svf_month = np.empty(num_mods, dtype=np.float64)
                for m_i, mod in enumerate(discrete_modules):
                    r_svf = calculate_module_rack_sky_view_factor(
                        row_pitch_m=row_pitch_m,
                        slant_height_m=mod["slant_height_m"],
                        tilt_deg=m_tilt,
                        is_top_module=mod["is_top"],
                        has_south_obstruction=mod["has_south_rack"],
                        south_tilt_deg=m_tilt,
                    )
                    mod_svf_month[m_i] = float(
                        np.clip(float(svf_month[mod["row_idx"], mod["col_idx"]]) * r_svf, 0.05, 1.0)
                    )

                dl_tan_az = np.where(np.cos(np.radians(dl_az - 180.0)) > 0.001, np.tan(np.radians(dl_az - 180.0)), 0.0)
                rack_self_steps = _compute_uniform_rack_self_shading(
                    dl_az, dl_el, ref_az, ref_slant, row_pitch_m, m_tilt
                )

                pre_has_obs = np.zeros((n_dl, num_mods), dtype=bool)
                active_self_mask = rack_self_steps > 1e-4
                if np.any(active_self_mask):
                    for i_m, mod in enumerate(discrete_modules):
                        if mod["is_front_row"] or not mod["south_tables"]:
                            continue
                        pre_has_obs[active_self_mask, i_m] = has_south_rack_obstruction(
                            mod["center_lon"],
                            mod["center_lat"],
                            row_pitch_m,
                            dl_tan_az[active_self_mask],
                            mod["south_tables"],
                        )

                for local_k in range(n_dl):
                    global_k = s_start + local_k
                    t_mask = all_terrain_masks[global_k]
                    terrain_lit_cells = t_mask[all_cell_rows, all_cell_cols] > 0

                    # Slice module cells FIRST before evaluating exponential Beer-Lambert canopy transmittance
                    if has_canopy and all_canopy_paths and global_k < len(all_canopy_paths):
                        sampled_paths = all_canopy_paths[global_k][all_cell_rows, all_cell_cols]
                        canopy_tau_cells = compute_canopy_transmittance_grid(sampled_paths, trans.direct)
                    elif has_canopy and global_k < len(all_canopy_masks):
                        c_lit = all_canopy_masks[global_k][all_cell_rows, all_cell_cols] > 0
                        canopy_tau_cells = np.where(c_lit, 1.0, trans.direct)
                    else:
                        canopy_tau_cells = np.ones((num_mods, CELL_ROWS, CELL_COLS), dtype=np.float64)

                    rack_self_vec = np.full(num_mods, rack_self_steps[local_k], dtype=np.float64)
                    geo_frac, self_frac, canopy_frac, direct_frac = compute_split_halfcut_modules_batch(
                        terrain_lit_cells=terrain_lit_cells,
                        canopy_tau_cells=canopy_tau_cells,
                        rack_self_frac=rack_self_vec,
                        is_top=mod_is_top_arr,
                        has_obstruction=pre_has_obs[local_k],
                    )

                    dir_cl_kw = poa_dir_cl[local_k] * module_conv
                    dif_cl_kw_vec = poa_dif_cl[local_k] * module_conv * mod_svf_month
                    dir_cs_kw = poa_dir_cs[local_k] * module_conv
                    dif_cs_kw_vec = poa_dif_cs[local_k] * module_conv * mod_svf_month

                    step_unshaded_kw = float(num_mods * dir_cl_kw + num_mods * poa_dif_cl[local_k] * module_conv)
                    step_net_kw = float(np.maximum(0.0, dir_cl_kw * direct_frac + dif_cl_kw_vec).sum())
                    step_cs_kw = float(np.maximum(0.0, dir_cs_kw * direct_frac + dif_cs_kw_vec).sum())

                    day_unshaded_kwh += step_unshaded_kw * step_hours
                    day_net_kwh += step_net_kw * step_hours
                    day_clear_sky_kwh += step_cs_kw * step_hours
                    day_terrain_loss_kwh += float((dir_cl_kw * geo_frac).sum()) * step_hours
                    day_canopy_loss_kwh += float((dir_cl_kw * canopy_frac).sum()) * step_hours
                    day_self_loss_kwh += float((dir_cl_kw * self_frac).sum()) * step_hours
            else:
                avg_svf = float(np.mean(svf_month[polygon_mask])) if polygon_mask is not None else float(np.mean(svf_month))
                for local_k in range(n_dl):
                    global_k = s_start + local_k
                    t_mask = all_terrain_masks[global_k]
                    if polygon_mask is not None:
                        t_unshaded = (t_mask > 0) & polygon_mask
                    else:
                        t_unshaded = t_mask > 0
                    t_unshaded_cells = int(np.count_nonzero(t_unshaded))
                    t_shaded_cells = max(0, total_active_cells - t_unshaded_cells)

                    if has_canopy and all_canopy_paths and global_k < len(all_canopy_paths):
                        eff_lit_cells = (
                            float(np.sum(compute_canopy_transmittance_grid(all_canopy_paths[global_k][t_unshaded], trans.direct)))
                            if t_unshaded_cells > 0 else 0.0
                        )
                    elif has_canopy and global_k < len(all_canopy_masks):
                        c_unshaded = t_unshaded & (all_canopy_masks[global_k] > 0)
                        c_lit_cells = int(np.count_nonzero(c_unshaded))
                        c_shaded_cells = max(0, t_unshaded_cells - c_lit_cells)
                        eff_lit_cells = c_lit_cells + c_shaded_cells * trans.direct
                    else:
                        eff_lit_cells = float(t_unshaded_cells)

                    f_self = 0.0
                    if request.deployment_mode == DeploymentMode.GROUND_MOUNT and layout is not None:
                        f_self = calculate_array_self_shading_fraction(
                            layout,
                            dl_angles[local_k].azimuth_deg,
                            dl_angles[local_k].elevation_deg,
                            tilt_deg_override=m_tilt,
                        )

                    dir_unit_cl = poa_dir_cl[local_k] * grid_conv_factor
                    dif_unit_cl = poa_dif_cl[local_k] * grid_conv_factor
                    dir_unit_cs = poa_dir_cs[local_k] * grid_conv_factor
                    dif_unit_cs = poa_dif_cs[local_k] * grid_conv_factor

                    unshaded_kw = total_active_cells * (dir_unit_cl + dif_unit_cl)
                    geo_loss_kw = t_shaded_cells * dir_unit_cl
                    self_loss_kw = f_self * t_unshaded_cells * dir_unit_cl
                    canopy_loss_kw = max(0.0, (1.0 - f_self) * (t_unshaded_cells - eff_lit_cells) * dir_unit_cl)
                    net_dir_cl = max(0.0, (1.0 - f_self) * eff_lit_cells * dir_unit_cl)
                    net_dif_cl = total_active_cells * dif_unit_cl * avg_svf
                    net_dir_cs = max(0.0, (1.0 - f_self) * eff_lit_cells * dir_unit_cs)
                    net_dif_cs = total_active_cells * dif_unit_cs * avg_svf

                    day_unshaded_kwh += unshaded_kw * step_hours
                    day_net_kwh += (net_dir_cl + net_dif_cl) * step_hours
                    day_clear_sky_kwh += (net_dir_cs + net_dif_cs) * step_hours
                    day_terrain_loss_kwh += geo_loss_kw * step_hours
                    day_canopy_loss_kwh += canopy_loss_kw * step_hours
                    day_self_loss_kwh += self_loss_kw * step_hours

            days = spec["days"]
            pre_snow_kwh = day_net_kwh * days
            pre_snow_unshaded_kwh = day_unshaded_kwh * days
            m_clear_sky_kwh = day_clear_sky_kwh * days
            m_snow_loss_kwh = pre_snow_kwh * snow_frac
            m_energy_kwh = pre_snow_kwh * (1.0 - snow_frac)
            m_unshaded_kwh = pre_snow_unshaded_kwh * (1.0 - snow_frac)
            m_terrain_loss = day_terrain_loss_kwh * days * (1.0 - snow_frac)
            m_canopy_loss = day_canopy_loss_kwh * days * (1.0 - snow_frac)
            m_self_loss = day_self_loss_kwh * days * (1.0 - snow_frac)
            m_shade_loss_pct = (
                max(0.0, (1.0 - m_energy_kwh / m_unshaded_kwh) * 100.0)
                if m_unshaded_kwh > 1e-6 else 0.0
            )

            annual_energy_kwh += m_energy_kwh
            unshaded_annual_kwh += m_unshaded_kwh
            clear_sky_annual_kwh += m_clear_sky_kwh
            annual_terrain_loss_kwh += m_terrain_loss
            annual_canopy_loss_kwh += m_canopy_loss
            annual_self_loss_kwh += m_self_loss
            annual_snow_loss_kwh += m_snow_loss_kwh

            monthly_entries.append(MonthlyYieldEntry(
                month=spec["month"],
                label=spec["label"],
                days=days,
                cloud_cover=round(c_frac, 3),
                snow_loss_pct=round(snow_frac * 100.0, 1),
                canopy_transmittance=round(trans.direct, 3),
                tilt_deg=m_tilt,
                energy_kwh=round(m_energy_kwh, 1),
                unshaded_kwh=round(m_unshaded_kwh, 1),
                clear_sky_kwh=round(m_clear_sky_kwh, 1),
                shade_loss_pct=round(m_shade_loss_pct, 1),
                terrain_loss_kwh=round(m_terrain_loss, 1),
                canopy_loss_kwh=round(m_canopy_loss, 1),
                self_shading_loss_kwh=round(m_self_loss, 1),
                snow_loss_kwh=round(m_snow_loss_kwh, 1),
            ))

        effective_area = polygon_area_m2 if polygon_area_m2 is not None else geo_info["patch_area_m2"]
        total_panels = layout.total_panels if layout else 0
        installed_dc_kw = (
            float(layout.installed_dc_kw)
            if (layout and layout.installed_dc_kw and layout.installed_dc_kw > 0)
            else round(effective_area * pv_cfg.effective_gcr * pv_cfg.module_efficiency, 2)
        )
        specific_yield = (annual_energy_kwh / installed_dc_kw) if installed_dc_kw > 1e-6 else 0.0
        capacity_factor_pct = (
            (annual_energy_kwh / (installed_dc_kw * 8760.0)) * 100.0
            if installed_dc_kw > 1e-6 else 0.0
        )
        annual_shade_loss_pct = (
            max(0.0, (1.0 - annual_energy_kwh / unshaded_annual_kwh) * 100.0)
            if unshaded_annual_kwh > 1e-6 else 0.0
        )

        return AnnualSimulateResponse(
            year=request.year,
            tilt_strategy=request.tilt_strategy,
            snow_loss_mode=request.snow_loss_mode,
            fixed_tilt_deg=fixed_tilt_deg,
            climate_zone=climate_profile.zone_name,
            snow_load_kpa=climate_profile.snow_load_kpa,
            deployment_mode=pv_cfg.deployment_mode.value,
            total_panels=total_panels,
            installed_dc_kw=round(installed_dc_kw, 2),
            annual_energy_kwh=round(annual_energy_kwh, 1),
            unshaded_annual_kwh=round(unshaded_annual_kwh, 1),
            clear_sky_annual_kwh=round(clear_sky_annual_kwh, 1),
            specific_yield_kwh_per_kwp=round(specific_yield, 1),
            capacity_factor_pct=round(capacity_factor_pct, 1),
            annual_shade_loss_pct=round(annual_shade_loss_pct, 1),
            annual_terrain_loss_kwh=round(annual_terrain_loss_kwh, 1),
            annual_canopy_loss_kwh=round(annual_canopy_loss_kwh, 1),
            annual_self_shading_loss_kwh=round(annual_self_loss_kwh, 1),
            annual_snow_loss_kwh=round(annual_snow_loss_kwh, 1),
            monthly=monthly_entries,
        )
