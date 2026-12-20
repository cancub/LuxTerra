"""
LiDAR DSM/DTM roof smoothness & planarity analysis for distinguishing scanned
building roofs from tree canopy when converting canopy to a building override.
"""

from typing import Dict, Any, List, Optional, Tuple
import math
import numpy as np
import rasterio.features
from rasterio.transform import from_bounds
from shapely.geometry import Polygon as ShapelyPolygon, mapping as shapely_mapping

from .geo_utils import get_transformer
from ...interfaces.elevation_source import ElevationProvider
from ...schemas.elevation import RoofAnalyzeResponse, RoofPlane


INLIER_TOL_M = 0.45
MIN_ERODED_PIXELS = 9
MIN_TOTAL_PIXELS = 6
MIN_FACET_PIXELS = 6
RANSAC_ITERS = 64


def _erode_mask_once(mask: np.ndarray) -> np.ndarray:
    """Erode a 2D boolean mask by 1 pixel using 4-connectivity (drops outer wall edges)."""
    if mask.shape[0] < 3 or mask.shape[1] < 3:
        return np.zeros_like(mask, dtype=bool)
    out = np.zeros_like(mask, dtype=bool)
    out[1:-1, 1:-1] = (
        mask[1:-1, 1:-1]
        & mask[:-2, 1:-1]
        & mask[2:, 1:-1]
        & mask[1:-1, :-2]
        & mask[1:-1, 2:]
    )
    return out


def _fit_plane_ols(x: np.ndarray, y: np.ndarray, z: np.ndarray) -> Tuple[float, float, float]:
    """Least-squares fit of z = a*x + b*y + c."""
    A = np.column_stack([x, y, np.ones_like(x)])
    coeffs, _, _, _ = np.linalg.lstsq(A, z, rcond=None)
    return float(coeffs[0]), float(coeffs[1]), float(coeffs[2])


def _fit_plane_robust(
    x: np.ndarray,
    y: np.ndarray,
    z: np.ndarray,
    inlier_tol_m: float = INLIER_TOL_M,
    side: int = 0,
) -> Tuple[RoofPlane, np.ndarray]:
    """
    Deterministic RANSAC + OLS refit for z = a*x + b*y + c.
    Returns (RoofPlane, predicted_z_for_all_points).
    """
    n = len(z)
    a, b, c = _fit_plane_ols(x, y, z)
    best_inliers = np.abs(z - (a * x + b * y + c)) <= inlier_tol_m
    best_count = int(np.sum(best_inliers))

    if n >= 15:
        rng = np.random.default_rng(42)
        for _ in range(RANSAC_ITERS):
            idx = rng.choice(n, size=3, replace=False)
            p1x, p2x, p3x = x[idx[0]], x[idx[1]], x[idx[2]]
            p1y, p2y, p3y = y[idx[0]], y[idx[1]], y[idx[2]]
            det = (p2x - p1x) * (p3y - p1y) - (p3x - p1x) * (p2y - p1y)
            if abs(det) < 1e-4:
                continue
            p1z, p2z, p3z = z[idx[0]], z[idx[1]], z[idx[2]]
            # Normal = (p2 - p1) x (p3 - p1)
            nx = (p2y - p1y) * (p3z - p1z) - (p2z - p1z) * (p3y - p1y)
            ny = (p2z - p1z) * (p3x - p1x) - (p2x - p1x) * (p3z - p1z)
            nz = det
            ca = -nx / nz
            cb = -ny / nz
            cc = p1z - ca * p1x - cb * p1y
            inliers = np.abs(z - (ca * x + cb * y + cc)) <= inlier_tol_m
            cnt = int(np.sum(inliers))
            if cnt > best_count:
                best_count = cnt
                best_inliers = inliers
                a, b, c = float(ca), float(cb), float(cc)

        if best_count >= 3:
            a, b, c = _fit_plane_ols(x[best_inliers], y[best_inliers], z[best_inliers])

    z_hat = a * x + b * y + c
    resid = z - z_hat
    rmse = float(np.sqrt(np.mean(resid * resid)))
    inlier_ratio = float(np.mean(np.abs(resid) <= inlier_tol_m))

    plane = RoofPlane(
        a=round(a, 6),
        b=round(b, 6),
        c=round(c, 4),
        rmse_m=round(rmse, 4),
        inlier_ratio=round(inlier_ratio, 4),
        pixel_count=int(n),
        side=side,
    )
    return plane, z_hat


def _compute_local_roughness(dsm: np.ndarray, mask: np.ndarray, dx_m: float, dy_m: float) -> Tuple[float, float]:
    """
    Compute (roughness_m, normal_dispersion) over pixels whose 4 neighbors are inside mask.
    """
    interior = _erode_mask_once(mask)
    if int(np.sum(interior)) < 4:
        return 0.0, 0.0

    lap = (
        dsm[:-2, 1:-1]
        + dsm[2:, 1:-1]
        + dsm[1:-1, :-2]
        + dsm[1:-1, 2:]
        - 4.0 * dsm[1:-1, 1:-1]
    ) / 4.0
    lap_vals = lap[interior[1:-1, 1:-1]]
    roughness_m = float(np.median(np.abs(lap_vals))) if lap_vals.size > 0 else 0.0

    dz_dx = (dsm[1:-1, 2:] - dsm[1:-1, :-2]) / max(1e-6, 2.0 * dx_m)
    dz_dy = (dsm[:-2, 1:-1] - dsm[2:, 1:-1]) / max(1e-6, 2.0 * dy_m)
    sel = interior[1:-1, 1:-1]
    gx = dz_dx[sel]
    gy = dz_dy[sel]
    if gx.size == 0:
        return roughness_m, 0.0
    norm = np.sqrt(gx * gx + gy * gy + 1.0)
    mx = float(np.mean(-gx / norm))
    my = float(np.mean(-gy / norm))
    mz = float(np.mean(1.0 / norm))
    resultant = math.sqrt(mx * mx + my * my + mz * mz)
    normal_dispersion = float(max(0.0, min(1.0, 1.0 - resultant)))
    return roughness_m, normal_dispersion


def _partition_by_ridge_polyline(
    x: np.ndarray,
    y: np.ndarray,
    ridge_xy: List[Tuple[float, float]],
) -> np.ndarray:
    """
    Assign each local-metric point (x, y) to a facet ID based on the closest
    segment of `ridge_xy` and which side of that segment it lies on.
    Segment k yields -(k+1) or +(k+1), so a single 2-point ridge yields -1 / +1.
    """
    n = len(x)
    best_dist_sq = np.full(n, np.inf, dtype=np.float64)
    facet_ids = np.ones(n, dtype=np.int32)

    for k in range(len(ridge_xy) - 1):
        x0, y0 = float(ridge_xy[k][0]), float(ridge_xy[k][1])
        x1, y1 = float(ridge_xy[k + 1][0]), float(ridge_xy[k + 1][1])
        sdx = x1 - x0
        sdy = y1 - y0
        seg_len_sq = sdx * sdx + sdy * sdy
        if seg_len_sq < 1e-8:
            continue
        t = np.clip(((x - x0) * sdx + (y - y0) * sdy) / seg_len_sq, 0.0, 1.0)
        px = x0 + t * sdx
        py = y0 + t * sdy
        d_sq = (x - px) ** 2 + (y - py) ** 2
        closer = d_sq < best_dist_sq
        if np.any(closer):
            cross = sdx * (y[closer] - y0) - sdy * (x[closer] - x0)
            sign = np.where(cross < 0.0, -1, 1)
            facet_ids[closer] = sign * (k + 1)
            best_dist_sq[closer] = d_sq[closer]

    return facet_ids


def analyze_roof_from_arrays(
    dsm: np.ndarray,
    dtm: np.ndarray,
    mask: np.ndarray,
    dx_m: float = 1.0,
    dy_m: float = 1.0,
    centroid_lon: float = 0.0,
    centroid_lat: float = 0.0,
    ridge_line_xy: Optional[List[Tuple[float, float]]] = None,
) -> RoofAnalyzeResponse:
    """
    Analyze DSM/DTM planarity and smoothness inside a boolean footprint mask.
    Fits a single plane and automatic 2-plane symmetric gable models along the
    footprint's principal axes, returning the best-fitting model and verdict.
    """
    bool_mask = np.asarray(mask, dtype=bool)
    total_px = int(np.sum(bool_mask))
    if total_px < MIN_TOTAL_PIXELS:
        return RoofAnalyzeResponse(
            verdict="insufficient_data",
            model_type="none",
            pixel_count=total_px,
            centroid_lon=centroid_lon,
            centroid_lat=centroid_lat,
            summary="Selected area is too small for LiDAR roof analysis.",
        )

    eroded = _erode_mask_once(bool_mask)
    work_mask = eroded if int(np.sum(eroded)) >= MIN_ERODED_PIXELS else bool_mask
    n = int(np.sum(work_mask))

    dsm_vals = np.asarray(dsm[work_mask], dtype=np.float64)
    dtm_vals = np.asarray(dtm[work_mask], dtype=np.float64)
    valid = np.isfinite(dsm_vals) & np.isfinite(dtm_vals)
    if int(np.sum(valid)) < MIN_TOTAL_PIXELS:
        return RoofAnalyzeResponse(
            verdict="insufficient_data",
            model_type="none",
            pixel_count=int(np.sum(valid)),
            centroid_lon=centroid_lon,
            centroid_lat=centroid_lat,
            summary="Not enough valid LiDAR pixels inside the selected area.",
        )

    rows, cols = np.nonzero(work_mask)
    rows = rows[valid].astype(np.float64)
    cols = cols[valid].astype(np.float64)
    dsm_vals = dsm_vals[valid]
    dtm_vals = dtm_vals[valid]
    n = len(dsm_vals)

    chm_vals = np.maximum(0.0, dsm_vals - dtm_vals)
    median_h = float(np.median(chm_vals))
    p90_h = float(np.percentile(chm_vals, 90))
    max_h = float(np.max(chm_vals))

    if p90_h < 1.5:
        return RoofAnalyzeResponse(
            verdict="insufficient_data",
            model_type="none",
            median_height_m=round(median_h, 2),
            p90_height_m=round(p90_h, 2),
            max_height_m=round(max_h, 2),
            pixel_count=n,
            centroid_lon=centroid_lon,
            centroid_lat=centroid_lat,
            summary=f"Selected area is near ground level ({p90_h:.1f} m) — no elevated roof detected.",
        )

    roughness_m, normal_dispersion = _compute_local_roughness(dsm, bool_mask, dx_m, dy_m)

    # Local metric coords (+x East, +y North) centered at interior centroid
    x = (cols - float(np.mean(cols))) * dx_m
    y = (float(np.mean(rows)) - rows) * dy_m
    base_z = float(np.median(dtm_vals))
    z_rel = dsm_vals - base_z

    # Candidate 1: Single plane (Flat / Shed)
    single_plane, single_hat = _fit_plane_robust(x, y, z_rel, side=0)
    best_model = "single_plane"
    best_rmse = single_plane.rmse_m
    best_inlier = single_plane.inlier_ratio
    best_planes: List[RoofPlane] = [single_plane]
    best_hat = single_hat
    best_az: Optional[float] = None

    # Candidate 0: User-guided ridge polyline (when provided)
    if ridge_line_xy and len(ridge_line_xy) >= 2:
        facet_ids = _partition_by_ridge_polyline(x, y, ridge_line_xy)
        unique_ids = [int(fid) for fid in np.unique(facet_ids)]
        valid_ids = [fid for fid in unique_ids if int(np.sum(facet_ids == fid)) >= MIN_FACET_PIXELS]
        if len(valid_ids) >= 2:
            fitted: List[RoofPlane] = []
            comb_hat = np.empty_like(z_rel)
            fitted_map: Dict[int, RoofPlane] = {}
            for fid in valid_ids:
                sel = facet_ids == fid
                plane, hat = _fit_plane_robust(x[sel], y[sel], z_rel[sel], side=fid)
                fitted.append(plane)
                fitted_map[fid] = plane
                comb_hat[sel] = hat
            # Assign any tiny leftover facets to the nearest valid facet plane (lowest residual)
            for fid in unique_ids:
                if fid in fitted_map:
                    continue
                sel = facet_ids == fid
                best_p = max(fitted, key=lambda p: p.pixel_count)
                comb_hat[sel] = best_p.a * x[sel] + best_p.b * y[sel] + best_p.c
            resid = z_rel - comb_hat
            best_model = "ridge_guided"
            best_rmse = float(np.sqrt(np.mean(resid * resid)))
            best_inlier = float(np.mean(np.abs(resid) <= INLIER_TOL_M))
            best_planes = fitted
            best_hat = comb_hat
            sdx = float(ridge_line_xy[-1][0] - ridge_line_xy[0][0])
            sdy = float(ridge_line_xy[-1][1] - ridge_line_xy[0][1])
            if sdx * sdx + sdy * sdy > 1e-6:
                best_az = round((math.degrees(math.atan2(sdx, sdy)) + 360.0) % 180.0, 1)
    # Candidate 2: Symmetric 2-plane Gable along PCA major & minor axes
    elif n >= MIN_FACET_PIXELS * 2:
        cov = np.cov(x, y)
        eigvals, eigvecs = np.linalg.eigh(cov)
        major_idx = int(np.argmax(eigvals))
        minor_idx = 1 - major_idx
        for axis_idx in (major_idx, minor_idx):
            ux, uy = float(eigvecs[0, axis_idx]), float(eigvecs[1, axis_idx])
            # Canonicalize axis into [0, 180) compass azimuth half-plane so perp sign
            # matches evaluate_denoised_roof_heights(sin(az), cos(az)) after % 180 folding.
            if ux < 0.0 or (abs(ux) < 1e-12 and uy < 0.0):
                ux, uy = -ux, -uy
            # Signed perpendicular distance to line along (ux, uy)
            perp = -uy * x + ux * y
            neg = perp < 0.0
            pos = ~neg
            if int(np.sum(neg)) < MIN_FACET_PIXELS or int(np.sum(pos)) < MIN_FACET_PIXELS:
                continue
            p_neg, hat_neg = _fit_plane_robust(x[neg], y[neg], z_rel[neg], side=-1)
            p_pos, hat_pos = _fit_plane_robust(x[pos], y[pos], z_rel[pos], side=1)
            comb_hat = np.empty_like(z_rel)
            comb_hat[neg] = hat_neg
            comb_hat[pos] = hat_pos
            resid = z_rel - comb_hat
            comb_rmse = float(np.sqrt(np.mean(resid * resid)))
            comb_inlier = float(np.mean(np.abs(resid) <= INLIER_TOL_M))

            # Parsimony: prefer gable over single plane only if it meaningfully reduces RMSE
            threshold = single_plane.rmse_m * 0.85 if best_model == "single_plane" else best_rmse
            if comb_rmse < threshold and comb_inlier >= single_plane.inlier_ratio - 0.02:
                best_model = "gable_auto"
                best_rmse = comb_rmse
                best_inlier = comb_inlier
                best_planes = [p_neg, p_pos]
                best_hat = comb_hat
                # Compass azimuth of ridge axis (0 = North, 90 = East)
                az = (math.degrees(math.atan2(ux, uy)) + 360.0) % 180.0
                best_az = round(az, 1)

    est_eave = float(np.clip(np.percentile(best_hat, 10), 1.0, 20.0))
    est_ridge = float(np.clip(np.percentile(best_hat, 95), est_eave, 25.0))

    if best_rmse <= 0.50 and best_inlier >= 0.75 and p90_h <= 14.0:
        verdict = "likely_roof"
        summary = (
            f"Roof detected (RMSE {best_rmse:.2f} m, eave ~{est_eave:.1f} m, ridge ~{est_ridge:.1f} m)."
        )
    elif best_rmse <= 1.10 and p90_h <= 14.0:
        verdict = "uncertain"
        summary = (
            f"Surface is uneven (RMSE {best_rmse:.2f} m, height ~{p90_h:.1f} m) — "
            "may have overhanging branches or a complex roof. You can still convert or switch to Simulate Building."
        )
    else:
        verdict = "likely_trees"
        summary = (
            f"This looks like tree canopy (RMSE {best_rmse:.2f} m, height {p90_h:.1f} m), not a scanned roof."
        )

    return RoofAnalyzeResponse(
        verdict=verdict,
        model_type=best_model,
        rmse_m=round(best_rmse, 3),
        inlier_ratio=round(best_inlier, 3),
        roughness_m=round(roughness_m, 3),
        normal_dispersion=round(normal_dispersion, 3),
        median_height_m=round(median_h, 2),
        p90_height_m=round(p90_h, 2),
        max_height_m=round(max_h, 2),
        estimated_eave_m=round(est_eave, 2),
        estimated_ridge_m=round(est_ridge, 2),
        pixel_count=n,
        centroid_lon=round(centroid_lon, 7),
        centroid_lat=round(centroid_lat, 7),
        auto_ridge_azimuth_deg=best_az,
        planes=best_planes,
        summary=summary,
    )


def analyze_roof_polygon(
    elevation_provider: ElevationProvider,
    polygon: List[List[float]],
    ridge_line: Optional[List[List[float]]] = None,
) -> RoofAnalyzeResponse:
    """
    Fetch the 1 m LiDAR DTM/DSM window covering `polygon`, rasterize the footprint,
    and run smoothness/planarity analysis.
    """
    ring = [(float(pt[0]), float(pt[1])) for pt in polygon]
    if len(ring) >= 3 and ring[0] != ring[-1]:
        ring.append(ring[0])
    poly_wgs = ShapelyPolygon(ring)
    if not poly_wgs.is_valid:
        poly_wgs = poly_wgs.buffer(0)
    if poly_wgs.is_empty:
        return RoofAnalyzeResponse(
            verdict="insufficient_data",
            model_type="none",
            summary="Selected polygon is empty or invalid.",
        )

    min_lon, min_lat, max_lon, max_lat = poly_wgs.bounds
    c_lon, c_lat = float(poly_wgs.centroid.x), float(poly_wgs.centroid.y)

    elev_data: Dict[str, Any] = elevation_provider.get_elevation_window(
        min_lon=min_lon,
        min_lat=min_lat,
        max_lon=max_lon,
        max_lat=max_lat,
        buffer_meters=10.0,
        target_resolution_m=1.0,
    )

    dtm = elev_data.get("dtm", elev_data["buffered_elevation"])
    dsm = elev_data.get("dsm", dtm)
    geo_info = elev_data["geo_info"]
    target_crs = elev_data["crs"]
    b_min_x, b_min_y, b_max_x, b_max_y = geo_info["buffered_bounds_metric"]
    h, w = dsm.shape
    dx = (b_max_x - b_min_x) / max(1, w)
    dy = (b_max_y - b_min_y) / max(1, h)

    wgs_to_utm = get_transformer("EPSG:4326", target_crs)
    utm_coords = [wgs_to_utm.transform(lon, lat) for lon, lat in ring]
    poly_utm = ShapelyPolygon(utm_coords)
    transform = from_bounds(b_min_x, b_min_y, b_max_x, b_max_y, w, h)
    mask = rasterio.features.geometry_mask(
        [shapely_mapping(poly_utm)],
        out_shape=(h, w),
        transform=transform,
        invert=True,
    )

    ridge_xy: Optional[List[Tuple[float, float]]] = None
    if ridge_line and len(ridge_line) >= 2 and np.any(mask):
        eroded = _erode_mask_once(mask)
        work_mask = eroded if int(np.sum(eroded)) >= MIN_ERODED_PIXELS else mask
        rr, cc = np.nonzero(work_mask)
        mean_x = b_min_x + (float(np.mean(cc)) + 0.5) * dx
        mean_y = b_max_y - (float(np.mean(rr)) + 0.5) * dy
        ridge_xy = []
        for pt in ridge_line:
            rx, ry = wgs_to_utm.transform(float(pt[0]), float(pt[1]))
            ridge_xy.append((rx - mean_x, ry - mean_y))

    return analyze_roof_from_arrays(
        dsm=dsm,
        dtm=dtm,
        mask=mask,
        dx_m=dx,
        dy_m=dy,
        centroid_lon=c_lon,
        centroid_lat=c_lat,
        ridge_line_xy=ridge_xy,
    )


def evaluate_denoised_roof_heights(
    dsm: np.ndarray,
    dtm: np.ndarray,
    mask: np.ndarray,
    dx_m: float = 1.0,
    dy_m: float = 1.0,
    ridge_line_xy: Optional[List[Tuple[float, float]]] = None,
) -> Optional[np.ndarray]:
    """
    Fit planar roof facets (single plane, auto-gable, or ridge-guided) on `dsm`/`dtm`
    and return a 2D array of clean roof heights (meters above `median(dtm[mask])`)
    for all pixels inside `mask`. Returns None if fitting cannot produce a plane.
    """
    bool_mask = np.asarray(mask, dtype=bool)
    if int(np.sum(bool_mask)) < MIN_TOTAL_PIXELS:
        return None
    res = analyze_roof_from_arrays(
        dsm=dsm,
        dtm=dtm,
        mask=bool_mask,
        dx_m=dx_m,
        dy_m=dy_m,
        ridge_line_xy=ridge_line_xy,
    )
    if not res.planes or res.model_type == "none":
        return None

    eroded = _erode_mask_once(bool_mask)
    work_mask = eroded if int(np.sum(eroded)) >= MIN_ERODED_PIXELS else bool_mask
    w_rows, w_cols = np.nonzero(work_mask)
    mean_c = float(np.mean(w_cols))
    mean_r = float(np.mean(w_rows))

    rr, cc = np.nonzero(bool_mask)
    x = (cc.astype(np.float64) - mean_c) * dx_m
    y = (mean_r - rr.astype(np.float64)) * dy_m
    z_out = np.zeros_like(dsm, dtype=np.float64)

    if res.model_type == "single_plane" or len(res.planes) == 1:
        p = res.planes[0]
        vals = p.a * x + p.b * y + p.c
    elif res.model_type == "ridge_guided" and ridge_line_xy and len(ridge_line_xy) >= 2:
        facet_ids = _partition_by_ridge_polyline(x, y, ridge_line_xy)
        plane_by_side = {p.side: p for p in res.planes}
        fallback = max(res.planes, key=lambda p: p.pixel_count)
        vals = np.empty_like(x)
        for fid in np.unique(facet_ids):
            sel = facet_ids == fid
            p = plane_by_side.get(int(fid), fallback)
            vals[sel] = p.a * x[sel] + p.b * y[sel] + p.c
    else:
        # gable_auto: split along auto_ridge_azimuth_deg
        az_rad = math.radians(res.auto_ridge_azimuth_deg or 0.0)
        ux, uy = math.sin(az_rad), math.cos(az_rad)
        perp = -uy * x + ux * y
        p_neg = next((p for p in res.planes if p.side < 0), res.planes[0])
        p_pos = next((p for p in res.planes if p.side > 0), res.planes[-1])
        vals = np.where(
            perp < 0.0,
            p_neg.a * x + p_neg.b * y + p_neg.c,
            p_pos.a * x + p_pos.b * y + p_pos.c,
        )

    # Clamp extreme extrapolated heights on eroded border pixels
    lo = max(1.0, res.estimated_eave_m - 1.5)
    hi = min(35.0, res.estimated_ridge_m + 1.5)
    z_out[bool_mask] = np.clip(vals, lo, hi)
    return z_out
