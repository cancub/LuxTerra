"""
LiDAR CHM (DSM - DTM) connected-component object selection for 1-click geology/canopy overrides.
"""

from collections import deque
import time
from typing import Dict, Any, Optional, Tuple
import numpy as np
import rasterio
import rasterio.features
from shapely.geometry import Polygon as ShapelyPolygon, shape as shapely_shape
from shapely.ops import unary_union

from .geo_utils import get_transformer
from ...interfaces.elevation_source import ElevationProvider
from ...schemas.elevation import CanopyObjectSelectResponse
from ...telemetry import set_active_span_attributes, wand_duration_histogram, with_span


def _find_seed_pixel(
    chm: np.ndarray,
    r0: int,
    c0: int,
    min_height_m: float,
    search_radius_px: int = 2,
) -> Optional[Tuple[int, int]]:
    """Return (r0, c0) if above min_height_m, else the tallest nearby cell in a small window."""
    h, w = chm.shape
    if 0 <= r0 < h and 0 <= c0 < w and float(chm[r0, c0]) >= min_height_m:
        return (r0, c0)

    best_pos: Optional[Tuple[int, int]] = None
    best_h = min_height_m
    r_min = max(0, r0 - search_radius_px)
    r_max = min(h, r0 + search_radius_px + 1)
    c_min = max(0, c0 - search_radius_px)
    c_max = min(w, c0 + search_radius_px + 1)
    for r in range(r_min, r_max):
        for c in range(c_min, c_max):
            val = float(chm[r, c])
            if val >= best_h:
                best_h = val
                best_pos = (r, c)
    return best_pos


def extract_object_mask_from_chm(
    chm: np.ndarray,
    seed_r: int,
    seed_c: int,
    dx_m: float,
    dy_m: float,
    max_radius_m: float = 45.0,
    min_height_m: float = 1.5,
    aggressiveness: float = 0.5,
) -> np.ndarray:
    """
    Region-grow a contiguous elevated object from (seed_r, seed_c) in CHM (DSM - DTM).

    Uses both a height band relative to the seed and a local step-gradient limit
    scaled by aggressiveness (0.0 = strict/tight, 1.0 = broad/aggressive).
    """
    h, w = chm.shape
    mask = np.zeros((h, w), dtype=np.uint8)
    aggr = max(0.0, min(1.0, float(aggressiveness)))
    eff_min_h = max(0.5, min_height_m - 1.4 * (aggr - 0.5))
    seed_h = float(chm[seed_r, seed_c])
    if seed_h < eff_min_h:
        return mask

    band_tol = max(1.8 + 3.4 * aggr, (0.25 + 0.60 * aggr) * seed_h)
    step_tol = 1.0 + 2.4 * aggr
    eff_radius = max_radius_m * (0.45 + 1.1 * aggr)
    max_r2 = eff_radius * eff_radius

    queue = deque([(seed_r, seed_c)])
    mask[seed_r, seed_c] = 1
    neighbors = ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1))

    while queue:
        r, c = queue.popleft()
        cur_h = float(chm[r, c])
        for dr, dc in neighbors:
            nr, nc = r + dr, c + dc
            if nr < 0 or nr >= h or nc < 0 or nc >= w or mask[nr, nc]:
                continue
            dist2 = ((nr - seed_r) * dy_m) ** 2 + ((nc - seed_c) * dx_m) ** 2
            if dist2 > max_r2:
                continue
            nh = float(chm[nr, nc])
            if nh < eff_min_h:
                continue
            if abs(nh - seed_h) > band_tol:
                continue
            if abs(nh - cur_h) > step_tol:
                continue
            mask[nr, nc] = 1
            queue.append((nr, nc))

    return mask


def dilate_mask(mask: np.ndarray, expand_px: int = 0) -> np.ndarray:
    """Expand a binary mask outward pixel-by-pixel using 8-connected dilation."""
    if expand_px <= 0:
        return mask
    out = mask.copy()
    h, w = out.shape
    for _ in range(int(expand_px)):
        padded = np.pad(out, 1, mode="constant", constant_values=0)
        dilated = np.zeros_like(out)
        for dr in (0, 1, 2):
            for dc in (0, 1, 2):
                dilated |= padded[dr : dr + h, dc : dc + w]
        out = dilated
    return out


def select_canopy_object(
    elevation_provider: ElevationProvider,
    lon: float,
    lat: float,
    max_radius_m: float = 45.0,
    min_height_m: float = 1.5,
    aggressiveness: float = 0.5,
    expand_px: int = 0,
) -> CanopyObjectSelectResponse:
    """
    Extract a pixel-exact WGS84 polygon boundary around a canopy/building object at (lon, lat).
    """
    aggr = max(0.0, min(1.0, float(aggressiveness)))
    eff_radius = max_radius_m * (0.45 + 1.1 * aggr)
    eff_min_h = max(0.5, min_height_m - 1.4 * (aggr - 0.5))
    expand_px = max(0, min(15, int(expand_px)))
    start_ms = time.perf_counter() * 1000.0

    with with_span(
        "luxterra.wand.select_object",
        {"wand.aggressiveness": aggr, "wand.expand_px": expand_px},
    ):
        # Query a tight window around the clicked coordinate at 1m resolution
        d_lon = 0.0007
        d_lat = 0.0005
        elev_data: Dict[str, Any] = elevation_provider.get_elevation_window(
            min_lon=lon - d_lon,
            min_lat=lat - d_lat,
            max_lon=lon + d_lon,
            max_lat=lat + d_lat,
            buffer_meters=max(30.0, eff_radius) + expand_px + 5.0,
            target_resolution_m=1.0,
        )

        dtm = elev_data.get("dtm", elev_data["buffered_elevation"])
        dsm = elev_data.get("dsm", dtm)
        chm = elev_data.get("chm")
        if chm is None:
            chm = np.maximum(0.0, dsm - dtm)

        geo_info = elev_data["geo_info"]
        target_crs = elev_data["crs"]
        b_min_x, b_min_y, b_max_x, b_max_y = geo_info["buffered_bounds_metric"]
        h, w = chm.shape
        dx = (b_max_x - b_min_x) / max(1, w)
        dy = (b_max_y - b_min_y) / max(1, h)

        wgs84_to_utm = get_transformer("EPSG:4326", target_crs)
        cx, cy = wgs84_to_utm.transform(lon, lat)
        c0 = int(np.floor((cx - b_min_x) / dx))
        r0 = int(np.floor((b_max_y - cy) / dy))

        seed = _find_seed_pixel(chm, r0, c0, min_height_m=eff_min_h)
        if seed is None:
            wand_duration_histogram.record(time.perf_counter() * 1000.0 - start_ms, {"found": "false"})
            return CanopyObjectSelectResponse(
                found=False,
                reason="No building or canopy object detected at that location.",
            )

        mask = extract_object_mask_from_chm(
            chm=chm,
            seed_r=seed[0],
            seed_c=seed[1],
            dx_m=dx,
            dy_m=dy,
            max_radius_m=max_radius_m,
            min_height_m=min_height_m,
            aggressiveness=aggr,
        )
        if expand_px > 0:
            mask = dilate_mask(mask, expand_px)
        pixel_count = int(mask.sum())
        if pixel_count < 2:
            wand_duration_histogram.record(time.perf_counter() * 1000.0 - start_ms, {"found": "false"})
            return CanopyObjectSelectResponse(
                found=False,
                reason="Detected feature is too small to form a boundary.",
            )

        transform = rasterio.Affine(dx, 0.0, b_min_x, 0.0, -dy, b_max_y)
        polys = [
            shapely_shape(geom)
            for geom, val in rasterio.features.shapes(mask, mask=(mask == 1), transform=transform, connectivity=8)
            if val == 1
        ]
        if not polys:
            wand_duration_histogram.record(time.perf_counter() * 1000.0 - start_ms, {"found": "false"})
            return CanopyObjectSelectResponse(
                found=False,
                reason="Could not extract a polygon boundary for the selected object.",
            )

        merged = unary_union(polys)
        if merged.geom_type == "MultiPolygon":
            merged = max(merged.geoms, key=lambda g: g.area)

        # Keep exact 1m pixel-stepped exterior so preview matches rasterized pixels 1:1
        exterior = ShapelyPolygon(merged.exterior.coords)
        simplified = exterior

        utm_to_wgs84 = get_transformer(target_crs, "EPSG:4326")
        ring_utm = list(simplified.exterior.coords)
        # Remove duplicate closing vertex; frontend handles open or closed rings cleanly
        if len(ring_utm) > 3 and ring_utm[0] == ring_utm[-1]:
            ring_utm = ring_utm[:-1]

        ring_wgs84 = []
        for px, py in ring_utm:
            plon, plat = utm_to_wgs84.transform(px, py)
            ring_wgs84.append([round(float(plon), 7), round(float(plat), 7)])

        lons = [p[0] for p in ring_wgs84]
        lats = [p[1] for p in ring_wgs84]
        selected_heights = chm[mask == 1]
        area_m2 = round(float(simplified.area), 1)

        set_active_span_attributes({"wand.pixel_count": pixel_count, "wand.area_m2": area_m2})
        wand_duration_histogram.record(time.perf_counter() * 1000.0 - start_ms, {"found": "true"})

        return CanopyObjectSelectResponse(
            found=True,
            polygon=ring_wgs84,
            bbox=[min(lons), min(lats), max(lons), max(lats)],
            area_m2=area_m2,
            max_height_m=round(float(np.max(selected_heights)), 2),
            mean_height_m=round(float(np.mean(selected_heights)), 2),
        )
