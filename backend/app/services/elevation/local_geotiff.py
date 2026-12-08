"""
Local GeoTIFF Elevation Provider.
Performs windowed extraction of LiDAR DTM rasters with perimeter buffering.
"""

from collections import OrderedDict
import hashlib
import logging
import threading
from typing import Dict, Any, List, Optional, Tuple
from pathlib import Path
import numpy as np
import rasterio
from rasterio.warp import reproject, Resampling
from shapely.geometry import box

from ...interfaces.elevation_source import ElevationProvider
from .tile_cache import TileCacheManager
from .geo_utils import buffer_bounding_box_meters

logger = logging.getLogger(__name__)

# Minimum elevation offset above ground to classify as tree canopy or elevated structure (NRCan standard)
MIN_CANOPY_HEIGHT_METERS = 1.5


def _reproject_raster_to_grid(
    raster_path: Path,
    dst_transform: Any,
    dst_crs: Any,
    desired_h: int,
    desired_w: int,
    floor_grid: Optional[np.ndarray] = None,
    return_invalid: bool = False,
):
    """
    Reprojects band 1 of a GeoTIFF raster into a target (desired_h, desired_w) metric UTM grid.
    Handles nodata, NaN, and out-of-bounds elevation clamping.
    If floor_grid is provided, clamps output values to be >= floor_grid and fills invalid cells from floor_grid.
    """
    if not raster_path.exists():
        empty_inv = np.ones((desired_h, desired_w), dtype=bool)
        out = floor_grid.copy() if floor_grid is not None else np.zeros((desired_h, desired_w), dtype=np.float32)
        return (out, False, empty_inv) if return_invalid else (out, False)

    with rasterio.open(raster_path) as src:
        nodata_val = src.nodata if src.nodata is not None else -9999.0
        grid = np.full((desired_h, desired_w), nodata_val, dtype=np.float32)

        reproject(
            source=rasterio.band(src, 1),
            destination=grid,
            src_transform=src.transform,
            src_crs=src.crs,
            src_nodata=nodata_val,
            dst_transform=dst_transform,
            dst_crs=dst_crs,
            dst_nodata=nodata_val,
            resampling=Resampling.bilinear
        )

        invalid = (~np.isfinite(grid)) | (grid == nodata_val) | (grid < -500.0) | (grid > 10000.0)
        if not return_invalid and np.any(invalid):
            if floor_grid is not None:
                grid[invalid] = floor_grid[invalid]
            else:
                valid_pixels = grid[~invalid]
                fallback_elev = float(np.median(valid_pixels)) if valid_pixels.size > 0 else 100.0
                grid[invalid] = fallback_elev

        if floor_grid is not None:
            if return_invalid:
                valid = ~invalid
                grid[valid] = np.maximum(floor_grid[valid], grid[valid])
            else:
                grid = np.maximum(floor_grid, grid)

        if return_invalid:
            return grid, True, invalid
        return grid, True


class LocalGeoTIFFProvider(ElevationProvider):
    """
    Retrieves elevation grids from locally cached Quebec LiDAR GeoTIFFs.
    """

    def __init__(self, cache_manager: Optional[TileCacheManager] = None):
        self.cache_manager = cache_manager or TileCacheManager()
        self._window_cache: OrderedDict[tuple, Dict[str, Any]] = OrderedDict()
        self._window_cache_lock = threading.RLock()

    def _resolve_tile_path(self, tile: Dict[str, Any]) -> Path:
        """
        Resolves a tile's path relative to cache_dir first for container portability,
        falling back to the absolute path stored in the manifest.
        """
        if "filename" in tile:
            candidate = self.cache_manager.cache_dir / tile["filename"]
            if candidate.exists():
                return candidate
        return Path(tile["path"])

    def find_covering_tile_pair(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float
    ) -> Tuple[Optional[Path], Optional[Path]]:
        """
        Locates the cached DTM and DSM tile pair covering the requested bounding box.
        Returns (dtm_path, dsm_path). If DSM is missing, returns (dtm_path, None).
        """
        dtm_path, dsm_path = self.cache_manager.get_tile_pair(min_lon, min_lat, max_lon, max_lat)
        if dtm_path and dtm_path.exists():
            return (dtm_path, dsm_path)

        patch_box = box(min_lon, min_lat, max_lon, max_lat)
        manifest = self.cache_manager.load_manifest()
        matching_tiles: List[Tuple[Path, Optional[Path]]] = []

        for tile in manifest.get("tiles", []):
            tile_wgs84 = box(*tile["bounds_wgs84"])
            if tile_wgs84.intersects(patch_box):
                tile_path = self._resolve_tile_path(tile)
                if tile_path.exists():
                    candidate_dsm = self.cache_manager.dsm_dir / tile_path.name.replace("dtm", "dsm")
                    dsm_p = candidate_dsm if (candidate_dsm.exists() and candidate_dsm.stat().st_size > 0) else None
                    if dsm_p is not None:
                        return (tile_path, dsm_p)
                    matching_tiles.append((tile_path, dsm_p))

        if matching_tiles:
            return matching_tiles[0]

        return (None, None)

    def find_covering_tile(self, min_lon: float, min_lat: float, max_lon: float, max_lat: float) -> Optional[Path]:
        """
        Finds the best local GeoTIFF tile that intersects the requested bounding box.
        """
        dtm_path, _ = self.find_covering_tile_pair(min_lon, min_lat, max_lon, max_lat)
        return dtm_path

    def acquire_covering_tile_pair(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float,
        buffer_meters: float = 1000.0,
        skip_dtm: bool = False,
        existing_dtm_name: Optional[str] = None,
    ) -> Tuple[Optional[Path], Optional[Path]]:
        """
        Dynamically discovers and acquires a 1m LiDAR DTM and paired DSM raster from official NRCan STAC & S3 COG catalog
        covering the requested bounding box and perimeter buffer.
        """
        try:
            from .nrcan_client import NRCanClient
            with NRCanClient(timeout=20) as client:
                logger.info(f"Querying NRCan STAC for LiDAR DTM/DSM covering [{min_lon:.4f}, {min_lat:.4f}, {max_lon:.4f}, {max_lat:.4f}]...")
                tiles = client.query_tiles_by_bbox(min_lon, min_lat, max_lon, max_lat, limit=5)
            if not tiles:
                logger.warning(f"No NRCan LiDAR tiles found for bbox [{min_lon}, {min_lat}, {max_lon}, {max_lat}]")
                return (None, None)

            dtm_url = None
            dsm_url = None
            for t in tiles:
                if t.get("dtm_url"):
                    dtm_url = t["dtm_url"]
                    dsm_url = t.get("dsm_url")
                    break

            if not dtm_url:
                logger.warning("No DTM asset URL found in matching NRCan STAC records")
                return (None, None)

            # Always acquire at least a 1,000m raymarch buffer (+200m margin) so small-buffer callers
            # like /api/site/constraints or /select-object never poison the cache with tiny tiles.
            acq_buffer = max(float(buffer_meters), 1000.0)
            geo_info = buffer_bounding_box_meters(
                min_lon, min_lat, max_lon, max_lat, buffer_meters=acq_buffer + 200.0
            )
            wgs84_buffered = geo_info["buffered_bounds_wgs84"]

            center_lon = (min_lon + max_lon) / 2.0
            center_lat = (min_lat + max_lat) / 2.0
            buf_tag = int(round(acq_buffer))
            bounds_sig = hashlib.sha1(
                f"{wgs84_buffered[0]:.4f},{wgs84_buffered[1]:.4f},{wgs84_buffered[2]:.4f},{wgs84_buffered[3]:.4f}".encode()
            ).hexdigest()[:6]
            dtm_filename = f"dtm_auto_{center_lat:.3f}_{center_lon:.3f}_b{buf_tag}_{bounds_sig}.tif"
            if skip_dtm and existing_dtm_name:
                dsm_filename = existing_dtm_name.replace("dtm", "dsm").replace("DTM", "DSM")
            else:
                dsm_filename = f"dsm_auto_{center_lat:.3f}_{center_lon:.3f}_b{buf_tag}_{bounds_sig}.tif"

            cached_dtm = None
            if not skip_dtm:
                logger.info(f"Extracting on-demand LiDAR DTM window for [{center_lat:.4f}, {center_lon:.4f}] from {dtm_url}...")
                cached_dtm = self.cache_manager.extract_cog_window(
                    cog_url=dtm_url,
                    wgs84_bbox=list(wgs84_buffered),
                    filename=dtm_filename,
                    layer="dtm"
                )

            cached_dsm = None
            if dsm_url:
                try:
                    logger.info(f"Extracting on-demand LiDAR DSM window for [{center_lat:.4f}, {center_lon:.4f}] from {dsm_url}...")
                    cached_dsm = self.cache_manager.extract_cog_window(
                        cog_url=dsm_url,
                        wgs84_bbox=list(wgs84_buffered),
                        filename=dsm_filename,
                        layer="dsm"
                    )
                except Exception as e:
                    logger.warning(f"Failed to extract on-demand DSM window ({e}). Proceeding with bare DTM.")

            return (cached_dtm, cached_dsm)
        except Exception as e:
            logger.error(f"On-demand elevation acquisition failed: {e}", exc_info=True)
            return (None, None)

    def acquire_covering_tile(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float,
        buffer_meters: float = 1000.0
    ) -> Optional[Path]:
        """
        Dynamically discovers and acquires a 1m LiDAR DTM raster from official NRCan STAC & S3 COG catalog.
        """
        dtm_path, _ = self.acquire_covering_tile_pair(min_lon, min_lat, max_lon, max_lat, buffer_meters=buffer_meters)
        return dtm_path

    def get_elevation_window(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float,
        buffer_meters: float = 1000.0,
        target_resolution_m: float = 1.0
    ) -> Dict[str, Any]:
        """
        Extracts a buffered elevation window around the target patch.
        Guarantees that the returned grid has resolution `target_resolution_m` (default 1.0m),
        is projected into the local True-North-aligned UTM CRS (eliminating Canada Atlas Lambert meridian rotation),
        and all nodata / missing values are cleanly interpolated.
        """
        cache_key = (
            round(float(min_lon), 6),
            round(float(min_lat), 6),
            round(float(max_lon), 6),
            round(float(max_lat), 6),
            float(buffer_meters),
            float(target_resolution_m),
        )
        with self._window_cache_lock:
            cached = self._window_cache.get(cache_key)
            if cached is not None:
                self._window_cache.move_to_end(cache_key)
                return dict(cached)

        # Calculate metric coordinates and 500m perimeter buffer in local UTM CRS (True North aligned)
        geo_info = buffer_bounding_box_meters(
            min_lon, min_lat, max_lon, max_lat, buffer_meters=buffer_meters
        )
        target_crs = geo_info["target_crs"]

        b_min_lon, b_min_lat, b_max_lon, b_max_lat = geo_info["buffered_bounds_wgs84"]
        tile_pairs = self.cache_manager.get_tile_pairs(b_min_lon, b_min_lat, b_max_lon, b_max_lat)
        # Ensure cached tiles cover both the inner patch AND >=95% of the requested raymarch buffer
        # (prevents small-buffer tiles like b15 from starving 1km shadow simulations).
        inner_box = box(min_lon, min_lat, max_lon, max_lat)
        buffered_box = box(b_min_lon, b_min_lat, b_max_lon, b_max_lat)
        inner_covered = False
        buffer_covered = False
        if tile_pairs:
            from shapely.ops import unary_union
            manifest = self.cache_manager.load_manifest()
            cached_names = {p[0].name for p in tile_pairs if p[0]}
            tile_geoms = []
            for t in manifest.get("tiles", []):
                if t.get("filename") in cached_names and t.get("bounds_wgs84"):
                    g = box(*t["bounds_wgs84"])
                    tile_geoms.append(g)
                    if g.intersects(inner_box):
                        inner_covered = True
            if inner_covered and tile_geoms and buffered_box.area > 0:
                covered_union = unary_union(tile_geoms)
                coverage_ratio = covered_union.intersection(buffered_box).area / buffered_box.area
                buffer_covered = coverage_ratio >= 0.95

        has_full_coverage = bool(tile_pairs and inner_covered and buffer_covered)
        dtm_path, dsm_path = tile_pairs[0] if has_full_coverage else (None, None)
        if not dtm_path or not dsm_path:
            logger.info(
                f"Local elevation coverage incomplete (dtm={dtm_path is not None}, dsm={dsm_path is not None}, buf_ok={buffer_covered}) "
                f"for [{min_lon:.4f}, {min_lat:.4f}, {max_lon:.4f}, {max_lat:.4f}]. Attempting on-demand acquisition..."
            )
            acq_dtm, acq_dsm = self.acquire_covering_tile_pair(
                min_lon, min_lat, max_lon, max_lat,
                buffer_meters=buffer_meters,
                skip_dtm=bool(dtm_path),
                existing_dtm_name=dtm_path.name if dtm_path else None,
            )
            if not dtm_path and acq_dtm:
                dtm_path = acq_dtm
            if not dsm_path and acq_dsm:
                dsm_path = acq_dsm
            if dtm_path:
                tile_pairs = [(dtm_path, dsm_path)] + [p for p in tile_pairs if p[0] != dtm_path]
            elif tile_pairs and inner_covered:
                # Graceful offline fallback: if NRCan STAC is unreachable, use best partial local tile
                dtm_path, dsm_path = tile_pairs[0]

        if not dtm_path:
            raise FileNotFoundError(
                f"No elevation raster available for the requested location "
                f"[{min_lon:.4f}, {min_lat:.4f}, {max_lon:.4f}, {max_lat:.4f}]. "
                f"Location is outside official NRCan HRDEM LiDAR coverage."
            )

        b_min_x, b_min_y, b_max_x, b_max_y = geo_info["buffered_bounds_metric"]
        p_min_x, p_min_y, p_max_x, p_max_y = geo_info["patch_bounds_metric"]

        desired_w = max(1, int(round((b_max_x - b_min_x) / target_resolution_m)))
        desired_h = max(1, int(round((b_max_y - b_min_y) / target_resolution_m)))

        dst_transform = rasterio.transform.from_bounds(
            b_min_x, b_min_y, b_max_x, b_max_y, desired_w, desired_h
        )

        # 1. Reproject bare-earth DTM (compositing multiple intersecting tiles before median fallback)
        buffered_elevation, _, dtm_invalid = _reproject_raster_to_grid(
            dtm_path, dst_transform, target_crs, desired_h, desired_w, return_invalid=True
        )

        # 2. Reproject surface DSM (clamped to bare DTM floor)
        buffered_dsm = None
        dsm_invalid = None
        has_canopy = False
        if dsm_path and dsm_path.exists():
            try:
                buffered_dsm, success, dsm_invalid = _reproject_raster_to_grid(
                    dsm_path, dst_transform, target_crs, desired_h, desired_w,
                    floor_grid=buffered_elevation, return_invalid=True
                )
                has_canopy = success
            except Exception as e:
                logger.warning(f"Could not reproject DSM from {dsm_path}: {e}. Falling back to DTM.")

        # Composite any additional intersecting tiles to fill boundary gaps
        for extra_dtm, extra_dsm in tile_pairs[1:]:
            if not extra_dtm or not extra_dtm.exists() or not np.any(dtm_invalid):
                continue
            try:
                extra_elev, _, extra_inv = _reproject_raster_to_grid(
                    extra_dtm, dst_transform, target_crs, desired_h, desired_w, return_invalid=True
                )
                fill_mask = dtm_invalid & (~extra_inv)
                if np.any(fill_mask):
                    buffered_elevation[fill_mask] = extra_elev[fill_mask]
                    dtm_invalid[fill_mask] = False
                    if extra_dsm and extra_dsm.exists() and buffered_dsm is not None:
                        extra_dsm_grid, extra_ok, extra_dsm_inv = _reproject_raster_to_grid(
                            extra_dsm, dst_transform, target_crs, desired_h, desired_w,
                            floor_grid=buffered_elevation, return_invalid=True
                        )
                        if extra_ok:
                            dsm_fill = fill_mask & (~extra_dsm_inv)
                            buffered_dsm[dsm_fill] = extra_dsm_grid[dsm_fill]
                            if dsm_invalid is not None:
                                dsm_invalid[dsm_fill] = False
                            has_canopy = True
            except Exception as e:
                logger.debug(f"Skipping boundary composite tile {extra_dtm.name}: {e}")

        # Apply median fallback only after all intersecting tiles are composited
        if np.any(dtm_invalid):
            valid_pixels = buffered_elevation[~dtm_invalid]
            fallback_elev = float(np.median(valid_pixels)) if valid_pixels.size > 0 else 100.0
            buffered_elevation[dtm_invalid] = fallback_elev
        if buffered_dsm is None:
            buffered_dsm = buffered_elevation.copy()
        elif dsm_invalid is not None and np.any(dsm_invalid):
            buffered_dsm[dsm_invalid] = buffered_elevation[dsm_invalid]

        # 3. Compute Canopy Height Model (CHM)
        raw_chm = buffered_dsm - buffered_elevation
        # Filter low noise below 1.5m as bare ground per plan_canopy.md
        buffered_chm = np.where(raw_chm >= MIN_CANOPY_HEIGHT_METERS, raw_chm, 0.0).astype(np.float32)

        h, w = buffered_elevation.shape

        # Compute pixel coordinates of the inner target patch (guaranteed >= 1x1)
        y_start = min(h - 1, max(0, int(round((b_max_y - p_max_y) / target_resolution_m))))
        y_end = min(h, max(y_start + 1, int(round((b_max_y - p_min_y) / target_resolution_m))))
        x_start = min(w - 1, max(0, int(round((p_min_x - b_min_x) / target_resolution_m))))
        x_end = min(w, max(x_start + 1, int(round((p_max_x - b_min_x) / target_resolution_m))))

        patch_slice_y = slice(y_start, y_end)
        patch_slice_x = slice(x_start, x_end)

        patch_elevation = buffered_elevation[patch_slice_y, patch_slice_x]
        median_elevation = float(np.median(patch_elevation)) if patch_elevation.size > 0 else float(np.median(buffered_elevation))

        patch_transform = dst_transform @ rasterio.Affine.translation(x_start, y_start)

        result = {
            "buffered_elevation": buffered_elevation,
            "dtm": buffered_elevation,
            "dsm": buffered_dsm,
            "chm": buffered_chm,
            "has_canopy": has_canopy,
            "patch_slice_y": patch_slice_y,
            "patch_slice_x": patch_slice_x,
            "resolution_m": float(target_resolution_m),
            "crs": target_crs,
            "affine_transform": dst_transform,
            "patch_affine_transform": patch_transform,
            "median_elevation_m": median_elevation,
            "geo_info": geo_info,
            "tile_source": str(dtm_path.name),
            "dsm_tile_source": str(dsm_path.name) if dsm_path else None
        }
        max_cache_bytes = 384 * 1024 * 1024  # 384 MiB cap across cached elevation windows

        def _entry_nbytes(entry: dict) -> int:
            total = 0
            for k in ("dtm", "dsm", "chm"):
                arr = entry.get(k)
                if isinstance(arr, np.ndarray):
                    total += int(arr.nbytes)
            return total

        with self._window_cache_lock:
            self._window_cache[cache_key] = result
            self._window_cache.move_to_end(cache_key)
            while len(self._window_cache) > 4 or (
                len(self._window_cache) > 1
                and sum(_entry_nbytes(v) for v in self._window_cache.values()) > max_cache_bytes
            ):
                self._window_cache.popitem(last=False)
        return dict(result)
