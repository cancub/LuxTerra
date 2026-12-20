"""
Site constraints & Quebec open-data lookup router.
Queries live Government of Quebec services concurrently via a pooled async HTTP client
with quantized TTL caching:
  - MELCCFP Milieux humides potentiels (wetland polygons GeoJSON + exact spatial intersection)
  - MRNF GRHQ_HR_REST (high-resolution watercourses GeoJSON + 15 m riparian buffer check)
  - MRNF Carte écoforestière & Dépôts de surface (array + trench midpoint surficial deposit + forest cover)
and enriches 3D trench distances (including user waypoints), array slopes, and canopy clearing heights
using cached 1 m HRDEM LiDAR.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
import time
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple

import httpx
import numpy as np
from fastapi import APIRouter, Depends, Query
from pyproj import Transformer
from rasterio.features import geometry_mask
from shapely.geometry import LineString, Polygon, mapping, shape
from shapely.ops import linemerge, transform as shapely_transform, unary_union

from ..dependencies import get_elevation_provider
from ..interfaces.elevation_source import ElevationProvider
from ..services.elevation.geo_utils import get_transformer

logger = logging.getLogger(__name__)
from ..schemas.site import (
    CadastreResult,
    ClearingPermitProfile,
    DetectedRoadEdge,
    EcoforestryResult,
    GeologyZoneEstimate,
    HydrographyCheckResult,
    RoadEdgesRequest,
    RoadEdgesResponse,
    SiteConstraintsRequest,
    SiteConstraintsResponse,
    TerrainProfile,
    TrenchRunProfile,
    TrenchSummary,
    WetlandCheckResult,
)
from ..services.elevation.geo_utils import calculate_polygon_area_meters, get_transformer, get_utm_crs_for_lon_lat
from ..services.solar.quebec_climatology import get_quebec_region_profile

router = APIRouter(prefix="/api/site", tags=["Site Constraints"])

MELCCFP_WETLANDS_URL = (
    "https://geo.environnement.gouv.qc.ca/donnees/rest/services/"
    "Biodiversite/MH_potentiels/MapServer/0/query"
)
MRNF_GRHQ_URL = (
    "https://servicescarto.mern.gouv.qc.ca/pes/rest/services/"
    "Territoire/GRHQ_HR_REST/MapServer/0/query"
)
MRNF_ECOFOR_WMS_URL = "https://geoegl.msp.gouv.qc.ca/ws/mffpecofor.fcgi"
MRNF_CADASTRE_URL = (
    "https://services3.arcgis.com/0lL78GhXbg1Po7WO/arcgis/rest/services/"
    "cadastre_bd_allegee/FeatureServer/0/query"
)

MRNF_RQRR_BASE_URL = (
    "https://servicescarto.mern.gouv.qc.ca/pes/rest/services/"
    "Territoire/RQRR/MapServer"
)
# Vehicular road layers in RQRR (excludes 0=Structure, 8=Piétonne, 9=Maritime)
MRNF_RQRR_ROAD_LAYERS = (1, 2, 3, 4, 5, 6, 7)

HTTP_TIMEOUT_SECONDS = 5.0
GIS_CACHE_TTL_SECONDS = 900.0  # 15 minutes
GIS_CACHE_MAX_ENTRIES = 256

COVER_TYPE_MAP = {
    "F": ("Hardwood (Feuillu)", "hardwood"),
    "R": ("Conifer (Résineux)", "conifer"),
    "M": ("Mixed Forest (Mixte)", "mixed"),
}

# Shared pooled AsyncClient and bounded TTL cache for live Government of Quebec GIS calls
_HTTP_CLIENT: Optional[httpx.AsyncClient] = None
_GIS_CACHE: "OrderedDict[str, Tuple[float, Any]]" = OrderedDict()


def _get_http_client() -> httpx.AsyncClient:
    global _HTTP_CLIENT
    if _HTTP_CLIENT is None or _HTTP_CLIENT.is_closed:
        _HTTP_CLIENT = httpx.AsyncClient(
            timeout=httpx.Timeout(HTTP_TIMEOUT_SECONDS),
            headers={"User-Agent": "LuxTerra-QuebecSolar/1.0", "Accept": "application/json, text/plain"},
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        )
    return _HTTP_CLIENT


def _cache_get(key: str) -> Tuple[bool, Any]:
    now = time.monotonic()
    entry = _GIS_CACHE.get(key)
    if entry is None:
        return (False, None)
    expires_at, val = entry
    if now > expires_at:
        _GIS_CACHE.pop(key, None)
        return (False, None)
    _GIS_CACHE.move_to_end(key)
    return (True, val)


def _cache_set(key: str, val: Any, ttl: float = GIS_CACHE_TTL_SECONDS) -> None:
    _GIS_CACHE[key] = (time.monotonic() + ttl, val)
    _GIS_CACHE.move_to_end(key)
    while len(_GIS_CACHE) > GIS_CACHE_MAX_ENTRIES:
        _GIS_CACHE.popitem(last=False)


def clear_site_gis_cache() -> None:
    """Clear the in-memory GIS lookup cache (useful for deterministic unit tests)."""
    _GIS_CACHE.clear()


async def close_site_http_client() -> None:
    """Gracefully close the shared pooled httpx AsyncClient on FastAPI shutdown."""
    global _HTTP_CLIENT
    if _HTTP_CLIENT is not None and not _HTTP_CLIENT.is_closed:
        await _HTTP_CLIENT.aclose()
    _HTTP_CLIENT = None


def _haversine_meters(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2.0) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def _polygon_centroid(ring: List[List[float]]) -> Optional[Tuple[float, float]]:
    if not ring:
        return None
    pts = ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring
    if not pts:
        return None
    lon = sum(float(p[0]) for p in pts) / len(pts)
    lat = sum(float(p[1]) for p in pts) / len(pts)
    return (lon, lat)


# MRNF Quebec surficial deposit code rules:
# - Marine (4*) / Lacustrine (5*) / Alluvial (3*) clay & silt (e.g. 4M, 4MA, 5M) are deep unconsolidated soils
# - R / R1A / 1AR / < 25 cm -> exposed or very shallow bedrock ('high')
# - M1A / 1AM / 1AY / 2AY / 2AM / 25-100 cm till over rock -> thin till ('moderate')
# - 7T / 7E -> organic / peat bog ('low' bedrock, helical piles)
_THIN_TILL_CODE_RE = re.compile(r"^(?:M[12]|(?:1|2|8|9)[A-Z]*[MY])$")
_MARINE_OR_LACUSTRINE_RE = re.compile(r"^[45][A-Z]*$")


def classify_mrnf_deposit_risk(
    deposit_code: Optional[str],
    deposit_description: Optional[str],
    default_risk: str,
) -> Tuple[str, str, str]:
    """
    Classify an official MRNF surficial deposit code into (bedrock_risk, recommended_foundation, note_suffix).
    Properly distinguishes deep marine/lacustrine clays (4M, 4MA, 5M) from thin till (1AM, 1AY, M1A).
    """
    code = (deposit_code or "").upper().strip()
    desc = (deposit_description or "").strip()
    desc_lower = desc.lower()

    if not code:
        return (default_risk, "rock_anchors" if default_risk == "high" else "helical_piles", "")

    # 1. Exposed / very shallow bedrock (<25 cm)
    is_shallow_rock_desc = (
        "moins de 25 cm" in desc_lower
        or ("affleurement" in desc_lower and "rares" not in desc_lower)
    )
    if code.startswith("R") or code.endswith("R") or is_shallow_rock_desc:
        return (
            "high",
            "rock_anchors",
            f"MRNF deposit {code}: {desc or 'Very shallow bedrock (<25 cm); rock anchors & rock trenching expected.'}",
        )

    # 2. Organic / peat bog (7T, 7E, 7)
    if code.startswith("7"):
        return (
            "low",
            "helical_piles",
            f"MRNF deposit {code}: {desc or 'Organic/peat deposit; deep helical piles required for bearing stability.'}",
        )

    # 3. Deep marine / lacustrine clay or silt (4M, 4MA, 4GA, 5A, 5M) — must precede thin-till check!
    if _MARINE_OR_LACUSTRINE_RE.match(code) and "mince" not in desc_lower and "roche" not in desc_lower:
        return (
            "low",
            "helical_piles",
            f"MRNF deposit {code}: {desc or 'Deep marine/lacustrine clay or silt; helical piles & soil trenching feasible.'}",
        )

    # 4. Thin glacial till / colluvium over bedrock (1AY, 1AM, 2AY, 2AM, M1A, etc.)
    is_thin_till_desc = (
        "50 cm" in desc_lower
        or "25 cm" in desc_lower
        or "mince" in desc_lower
    ) and ("marin" not in desc_lower and "argile" not in desc_lower)
    if _THIN_TILL_CODE_RE.match(code) or is_thin_till_desc:
        return (
            "moderate",
            "rock_anchors" if default_risk == "high" else "helical_piles",
            f"MRNF deposit {code}: {desc or 'Thin glacial till (25–100 cm) over bedrock; expect localized rock during trenching.'}",
        )

    # 5. Deep till / sand / gravel (1A, 2A, 2AE, 3A, etc.)
    return (
        "low",
        "helical_piles",
        f"MRNF deposit {code}: {desc or 'Deep unconsolidated surficial deposit (>1 m); helical piles & soil trenching feasible.'}",
    )


def estimate_quebec_geology_and_snow(
    lon: float,
    lat: float,
    ecoforestry: Optional[EcoforestryResult] = None,
) -> GeologyZoneEstimate:
    """
    Estimate Quebec bedrock risk (at array and along trench), recommended foundation,
    and unified NBCC ground snow load (kPa) using official MRNF surficial deposit codes
    when available, falling back to unified Quebec region profiles.
    """
    region = get_quebec_region_profile(lat, lon)
    zone = region.geology_zone
    snow_kpa = region.snow_load_kpa
    default_risk = region.default_bedrock_risk
    default_foundation = region.default_foundation
    default_note = region.default_geology_note

    if ecoforestry and ecoforestry.available and ecoforestry.deposit_code:
        arr_risk, arr_found, arr_note = classify_mrnf_deposit_risk(
            ecoforestry.deposit_code,
            ecoforestry.deposit_description,
            default_risk,
        )
        trench_risk = arr_risk
        if ecoforestry.trench_deposit_code:
            t_risk, _, _ = classify_mrnf_deposit_risk(
                ecoforestry.trench_deposit_code,
                ecoforestry.trench_deposit_description,
                default_risk,
            )
            # Use the more conservative (higher) rock risk between array and trench midpoint
            risk_order = {"low": 0, "moderate": 1, "high": 2}
            if risk_order.get(t_risk, 0) > risk_order.get(trench_risk, 0):
                trench_risk = t_risk
                arr_note += f" Trench path crosses MRNF {ecoforestry.trench_deposit_code} ({t_risk} rock risk)."
        return GeologyZoneEstimate(
            zone=zone,
            bedrock_risk=arr_risk,
            trench_bedrock_risk=trench_risk,
            recommended_foundation=arr_found,
            snow_load_kpa=snow_kpa,
            note=arr_note,
            from_mrnf_deposit=True,
        )

    return GeologyZoneEstimate(
        zone=zone,
        bedrock_risk=default_risk,
        trench_bedrock_risk=default_risk,
        recommended_foundation=default_foundation,
        snow_load_kpa=snow_kpa,
        note=default_note,
        from_mrnf_deposit=False,
    )


def _sample_trench_segment_dem(
    lon1: float,
    lat1: float,
    lon2: float,
    lat2: float,
    dtm: Optional[np.ndarray],
    inv_transform: Any,
    transformer: Optional[Transformer],
) -> Tuple[float, float, float, float]:
    """Return (horizontal_m, length_3d_m, elevation_delta_m, max_slope_deg) along segment."""
    horiz_m = _haversine_meters(lon1, lat1, lon2, lat2)
    if dtm is None or inv_transform is None or transformer is None or horiz_m < 1.0:
        return (horiz_m, horiz_m, 0.0, 0.0)

    n_steps = max(4, min(120, int(round(horiz_m / 3.0))))
    h, w = dtm.shape
    elevs: List[float] = []
    for i in range(n_steps + 1):
        t = i / n_steps
        lon = lon1 + (lon2 - lon1) * t
        lat = lat1 + (lat2 - lat1) * t
        x, y = transformer.transform(lon, lat)
        col_f, row_f = inv_transform @ (x, y)
        r = min(h - 1, max(0, int(round(row_f))))
        c = min(w - 1, max(0, int(round(col_f))))
        elevs.append(float(dtm[r, c]))

    step_horiz = horiz_m / n_steps
    length_3d = 0.0
    max_slope = 0.0
    for i in range(1, len(elevs)):
        dz = elevs[i] - elevs[i - 1]
        length_3d += math.hypot(step_horiz, dz)
        slope = math.degrees(math.atan2(abs(dz), max(0.5, step_horiz)))
        if slope > max_slope:
            max_slope = slope

    delta_elev = elevs[-1] - elevs[0]
    return (horiz_m, length_3d, delta_elev, max_slope)


def _build_trench_segment_coords(
    home_point: Optional[List[float]],
    panel_polygons: Optional[List[List[List[float]]]],
    trench_waypoints: Optional[List[List[float]]] = None,
) -> Tuple[List[Tuple[int, List[Tuple[float, float]]]], List[Tuple[Tuple[float, float], Tuple[float, float]]]]:
    """
    Build polyline chains for separate runs (per array -> waypoints -> home)
    and shared-trunk topology (MST chained branches -> nearest array -> waypoints -> home).
    Returns (separate_polylines_by_array, shared_segments).
    """
    if not home_point or len(home_point) < 2 or not panel_polygons:
        return ([], [])

    home_pt = (float(home_point[0]), float(home_point[1]))
    waypoints = [(float(wp[0]), float(wp[1])) for wp in (trench_waypoints or []) if len(wp) >= 2]

    centroids: List[Tuple[int, float, float]] = []
    for idx, poly in enumerate(panel_polygons):
        c = _polygon_centroid(poly)
        if c:
            centroids.append((idx, c[0], c[1]))
    if not centroids:
        return ([], [])

    separate_chains: List[Tuple[int, List[Tuple[float, float]]]] = [
        (idx, [(clon, clat), *waypoints, home_pt]) for idx, clon, clat in centroids
    ]

    # Shared trunk: anchor at centroid closest to first trunk target (first waypoint or Home),
    # then connect remaining centroids via Prim MST to minimize trench digging for 3+ arrays.
    trunk_anchor = waypoints[0] if waypoints else home_pt
    nearest = min(
        centroids,
        key=lambda c: _haversine_meters(c[1], c[2], trunk_anchor[0], trunk_anchor[1]),
    )
    shared_segs: List[Tuple[Tuple[float, float], Tuple[float, float]]] = []
    trunk_chain = [(nearest[1], nearest[2]), *waypoints, home_pt]
    for i in range(len(trunk_chain) - 1):
        shared_segs.append((trunk_chain[i], trunk_chain[i + 1]))

    connected = [(nearest[1], nearest[2])]
    remaining = [(c[1], c[2]) for c in centroids if c[0] != nearest[0]]
    while remaining:
        best_dist = float("inf")
        best_rem_idx = 0
        best_conn = connected[0]
        for r_idx, r_pt in enumerate(remaining):
            for c_pt in connected:
                d = _haversine_meters(r_pt[0], r_pt[1], c_pt[0], c_pt[1])
                if d < best_dist:
                    best_dist = d
                    best_rem_idx = r_idx
                    best_conn = c_pt
        chosen = remaining.pop(best_rem_idx)
        shared_segs.append((chosen, best_conn))
        connected.append(chosen)

    return (separate_chains, shared_segs)


def compute_trench_summary(
    home_point: Optional[List[float]],
    panel_polygons: Optional[List[List[List[float]]]],
    dtm: Optional[np.ndarray] = None,
    inv_transform: Any = None,
    transformer: Optional[Transformer] = None,
    trench_waypoints: Optional[List[List[float]]] = None,
) -> TrenchSummary:
    separate_chains, shared_segs = _build_trench_segment_coords(
        home_point, panel_polygons, trench_waypoints
    )
    if not separate_chains:
        return TrenchSummary()

    # Memoize per-segment DEM sampling so shared trunk segments are never sampled twice
    seg_cache: Dict[Tuple[float, float, float, float], Tuple[float, float, float, float]] = {}

    def _sample_cached(p1: Tuple[float, float], p2: Tuple[float, float]) -> Tuple[float, float, float, float]:
        key = (round(p1[0], 6), round(p1[1], 6), round(p2[0], 6), round(p2[1], 6))
        if key not in seg_cache:
            seg_cache[key] = _sample_trench_segment_dem(
                p1[0], p1[1], p2[0], p2[1], dtm, inv_transform, transformer
            )
        return seg_cache[key]

    runs: List[TrenchRunProfile] = []
    total_h = 0.0
    total_3d = 0.0
    max_abs_delta = 0.0
    signed_max_delta = 0.0
    max_slope = 0.0

    for idx, chain in separate_chains:
        run_h = 0.0
        run_3d = 0.0
        run_dz = 0.0
        run_slope = 0.0
        for i in range(len(chain) - 1):
            h_m, l3d_m, dz_m, slope_deg = _sample_cached(chain[i], chain[i + 1])
            run_h += h_m
            run_3d += l3d_m
            run_dz += dz_m
            if slope_deg > run_slope:
                run_slope = slope_deg
        total_h += run_h
        total_3d += run_3d
        if abs(run_dz) > max_abs_delta:
            max_abs_delta = abs(run_dz)
            signed_max_delta = run_dz
        if run_slope > max_slope:
            max_slope = run_slope
        runs.append(
            TrenchRunProfile(
                array_index=idx,
                horizontal_m=round(run_h, 1),
                length_3d_m=round(run_3d, 1),
                elevation_delta_m=round(run_dz, 1),
                max_slope_deg=round(run_slope, 1),
            )
        )

    shared_h = 0.0
    shared_3d = 0.0
    shared_max_abs_delta = 0.0
    shared_signed_delta = 0.0
    shared_max_slope = 0.0
    for p1, p2 in shared_segs:
        h_m, l3d_m, dz_m, slope_deg = _sample_cached(p1, p2)
        shared_h += h_m
        shared_3d += l3d_m
        if abs(dz_m) > shared_max_abs_delta:
            shared_max_abs_delta = abs(dz_m)
            shared_signed_delta = dz_m
        if slope_deg > shared_max_slope:
            shared_max_slope = slope_deg

    return TrenchSummary(
        total_horizontal_m=round(total_h, 1),
        total_length_3d_m=round(total_3d, 1),
        shared_trunk_horizontal_m=round(shared_h, 1),
        shared_trunk_length_3d_m=round(shared_3d, 1),
        max_elevation_delta_m=round(signed_max_delta, 1),
        max_slope_deg=round(max_slope, 1),
        shared_max_elevation_delta_m=round(shared_signed_delta, 1),
        shared_max_slope_deg=round(shared_max_slope, 1),
        runs=runs,
    )


def _compute_terrain_metrics_from_dem(
    elev_data: Dict[str, Any],
    panel_polygons: Optional[List[List[List[float]]]],
    clearing_polygons: Optional[List[List[List[float]]]],
    already_cleared_polygons: Optional[List[List[List[float]]]] = None,
) -> Tuple[TerrainProfile, Optional[np.ndarray], Any, Optional[Transformer]]:
    dtm = elev_data.get("dtm")
    chm = elev_data.get("chm")
    crs = elev_data.get("crs")
    transform = elev_data.get("affine_transform")
    res_m = float(elev_data.get("resolution_m", 2.0))

    if dtm is None or crs is None or transform is None:
        return (TerrainProfile(dem_available=False), None, None, None)

    transformer = get_transformer("EPSG:4326", crs)
    inv_transform = ~transform

    def _polygons_to_mask(polys: Optional[List[List[List[float]]]]) -> Optional[np.ndarray]:
        if not polys:
            return None
        geoms = []
        for ring in polys:
            if not ring or len(ring) < 3:
                continue
            pts = [transformer.transform(float(p[0]), float(p[1])) for p in ring]
            if pts[0] != pts[-1]:
                pts.append(pts[0])
            geoms.append({"type": "Polygon", "coordinates": [pts]})
        if not geoms:
            return None
        return geometry_mask(geoms, out_shape=dtm.shape, transform=transform, invert=True)

    slope_deg_grid = None
    slope_pct_grid = None
    if (panel_polygons or clearing_polygons) and dtm.shape[0] >= 3 and dtm.shape[1] >= 3:
        gy, gx = np.gradient(dtm.astype(np.float64), res_m)
        hypot_grad = np.hypot(gx, gy)
        slope_deg_grid = np.degrees(np.arctan(hypot_grad))
        slope_pct_grid = hypot_grad * 100.0

    array_avg_slope = 0.0
    array_max_slope = 0.0
    if panel_polygons and slope_deg_grid is not None:
        pmask = _polygons_to_mask(panel_polygons)
        if pmask is not None and np.any(pmask):
            vals = slope_deg_grid[pmask]
            array_avg_slope = float(np.mean(vals))
            array_max_slope = float(np.percentile(vals, 95))

    clearing_avg_h = 0.0
    clearing_max_h = 0.0
    clearing_max_slope_pct = 0.0
    clearing_steep_area_pct = 0.0
    if clearing_polygons:
        cmask = _polygons_to_mask(clearing_polygons)
        if cmask is not None and already_cleared_polygons:
            amask = _polygons_to_mask(already_cleared_polygons)
            if amask is not None:
                cmask = cmask & ~amask
        if cmask is not None and np.any(cmask):
            if chm is not None:
                cvals = chm[cmask]
                canopy_pixels = cvals[cvals >= 1.5]
                if canopy_pixels.size > 0:
                    clearing_avg_h = float(np.mean(canopy_pixels))
                    clearing_max_h = float(np.percentile(canopy_pixels, 95))
            if slope_pct_grid is not None:
                svals = slope_pct_grid[cmask]
                if svals.size > 0:
                    clearing_max_slope_pct = float(np.percentile(svals, 95))
                    clearing_steep_area_pct = float(np.mean(svals > 30.0) * 100.0)

    return (
        TerrainProfile(
            dem_available=True,
            array_avg_slope_deg=round(array_avg_slope, 1),
            array_max_slope_deg=round(array_max_slope, 1),
            clearing_avg_height_m=round(clearing_avg_h, 1),
            clearing_max_height_m=round(clearing_max_h, 1),
            clearing_max_slope_pct=round(clearing_max_slope_pct, 1),
            clearing_steep_area_pct=round(clearing_steep_area_pct, 1),
        ),
        dtm,
        inv_transform,
        transformer,
    )


def _to_valid_polygons(rings: Optional[List[List[List[float]]]]) -> List[Polygon]:
    shapes: List[Polygon] = []
    for ring in (rings or []):
        if len(ring) >= 3:
            try:
                p = Polygon([(float(pt[0]), float(pt[1])) for pt in ring])
                if not p.is_valid:
                    p = p.buffer(0)
                if not p.is_empty:
                    shapes.append(p)
            except Exception:
                continue
    return shapes


def _net_clearing_shapes(
    clearing_polygons: Optional[List[List[List[float]]]],
    already_cleared_polygons: Optional[List[List[List[float]]]] = None,
) -> List[Polygon]:
    """Return valid WGS84 Polygon parts for remove_canopy minus any overlapping already_cleared areas."""
    clearing = _to_valid_polygons(clearing_polygons)
    if not clearing:
        return []
    net = unary_union(clearing)
    cleared = _to_valid_polygons(already_cleared_polygons)
    if cleared:
        net = net.difference(unary_union(cleared))
    return _extract_polygon_parts(net)


def _resolve_utm_transformers(
    *geom_lists: Optional[List[Any]],
    fallback: Tuple[float, float] = (-74.0, 45.8),
) -> Tuple[Transformer, Transformer]:
    """Return (wgs84_to_utm, utm_to_wgs84) transformers centered on the first available ring/point."""
    c_lon, c_lat = fallback
    for items in geom_lists:
        if not items:
            continue
        for item in items:
            if isinstance(item, (list, tuple)) and item:
                if isinstance(item[0], (list, tuple)) and len(item[0]) >= 2:
                    c_lon, c_lat = float(item[0][0]), float(item[0][1])
                    break
                if len(item) >= 2 and isinstance(item[0], (int, float)):
                    c_lon, c_lat = float(item[0]), float(item[1])
                    break
        if (c_lon, c_lat) != fallback:
            break
    utm_crs = get_utm_crs_for_lon_lat(c_lon, c_lat)
    return get_transformer("EPSG:4326", utm_crs), get_transformer(utm_crs, "EPSG:4326")


def _buffer_features_utm(
    features: List[Dict[str, Any]],
    tr_to_utm: Transformer,
    buffer_meters: float,
) -> Optional[Any]:
    """Project GeoJSON features to UTM, buffer by `buffer_meters`, and return their unary_union."""
    buffered: List[Any] = []
    for feat in features:
        geom_raw = feat.get("geometry") if isinstance(feat, dict) else None
        if not geom_raw:
            continue
        try:
            geom = shape(geom_raw)
            if geom.is_empty:
                continue
            if not geom.is_valid:
                geom = geom.buffer(0)
            utm_geom = shapely_transform(tr_to_utm.transform, geom)
            if buffer_meters > 0.0:
                utm_geom = utm_geom.buffer(buffer_meters)
            if not utm_geom.is_empty:
                buffered.append(utm_geom)
        except Exception:
            continue
    return unary_union(buffered) if buffered else None


def _extract_polygon_parts(geom: Any) -> List[Polygon]:
    """Extract non-empty Polygon parts from any Shapely geometry."""
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        return [geom] if geom.area > 0.0 else []
    if geom.geom_type in ("MultiPolygon", "GeometryCollection"):
        parts: List[Polygon] = []
        for sub in geom.geoms:
            parts.extend(_extract_polygon_parts(sub))
        return parts
    return []


def _check_feature_conflicts(
    features: List[Dict[str, Any]],
    panel_polygons: Optional[List[List[List[float]]]],
    trench_segments: List[Tuple[Tuple[float, float], Tuple[float, float]]],
    clearing_polygons: Optional[List[List[List[float]]]] = None,
    buffer_meters: float = 0.0,
    already_cleared_polygons: Optional[List[List[List[float]]]] = None,
) -> Tuple[bool, List[str]]:
    """
    Check whether GeoJSON features directly intersect panel polygons, clearing polygons,
    or trench segments in local UTM meters (expanding features by `buffer_meters`, e.g. 15 m bande riveraine).
    """
    if not features:
        return (False, [])

    panel_shapes = _to_valid_polygons(panel_polygons)
    clearing_shapes = _net_clearing_shapes(clearing_polygons, already_cleared_polygons)

    trench_lines: List[LineString] = []
    for p1, p2 in trench_segments:
        try:
            line = LineString([p1, p2])
            if not line.is_empty:
                trench_lines.append(line)
        except Exception:
            continue

    if not panel_shapes and not clearing_shapes and not trench_lines:
        return (False, [])

    tr_to_utm, _ = _resolve_utm_transformers(panel_polygons, clearing_polygons)
    buffered_union = _buffer_features_utm(features, tr_to_utm, buffer_meters)
    if buffered_union is None or buffered_union.is_empty:
        return (False, [])

    hit_panels = any(
        buffered_union.intersects(shapely_transform(tr_to_utm.transform, p))
        for p in panel_shapes
    )
    hit_clearing = any(
        buffered_union.intersects(shapely_transform(tr_to_utm.transform, c))
        for c in clearing_shapes
    )
    hit_trench = any(
        buffered_union.intersects(shapely_transform(tr_to_utm.transform, line))
        for line in trench_lines
    )

    targets: List[str] = []
    if hit_panels:
        targets.append("panels")
    if hit_clearing:
        targets.append("clearing")
    if hit_trench:
        targets.append("trench")
    return (bool(targets), targets)


def _compute_riparian_overlaps(
    request: SiteConstraintsRequest,
    wetland_features: List[Dict[str, Any]],
    stream_features: List[Dict[str, Any]],
    buffer_meters: float = 15.0,
) -> Dict[str, Any]:
    """
    Compute exact UTM-projected intersections (in m² and WGS84 GeoJSON polygons)
    between clearing/panel polygons and the 15 m riparian/wetland buffers.
    """
    empty_result: Dict[str, Any] = {
        "clearing_buffer_overlap_m2": 0.0,
        "clearing_wetland_overlap_m2": 0.0,
        "clearing_stream_overlap_m2": 0.0,
        "panel_buffer_overlap_m2": 0.0,
        "riparian_conflict_geojson": None,
    }
    if not wetland_features and not stream_features:
        return empty_result

    clearing_shapes = _net_clearing_shapes(request.clearing_polygons, request.already_cleared_polygons)
    panel_shapes = _to_valid_polygons(request.panel_polygons)
    if not clearing_shapes and not panel_shapes:
        return empty_result

    fallback = (
        (float(request.home_point[0]), float(request.home_point[1]))
        if request.home_point and len(request.home_point) >= 2
        else (-74.0, 45.8)
    )
    tr_to_utm, tr_to_wgs = _resolve_utm_transformers(
        request.clearing_polygons, request.panel_polygons, request.context_polygon, fallback=fallback
    )

    wetland_buf = _buffer_features_utm(wetland_features, tr_to_utm, buffer_meters) if wetland_features else None
    stream_buf = _buffer_features_utm(stream_features, tr_to_utm, buffer_meters) if stream_features else None
    combined_parts = [g for g in (wetland_buf, stream_buf) if g is not None and not g.is_empty]
    if not combined_parts:
        return empty_result
    combined_buf = unary_union(combined_parts)

    clearing_utm = unary_union([shapely_transform(tr_to_utm.transform, c) for c in clearing_shapes]) if clearing_shapes else None
    panel_utm = unary_union([shapely_transform(tr_to_utm.transform, p) for p in panel_shapes]) if panel_shapes else None

    clearing_wetland_m2 = 0.0
    clearing_stream_m2 = 0.0
    clearing_total_m2 = 0.0
    panel_total_m2 = 0.0
    conflict_features: List[Dict[str, Any]] = []

    def _emit_overlap_features(overlap_geom: Any, target: str) -> None:
        for part in _extract_polygon_parts(overlap_geom):
            area_m2 = float(part.area)
            if area_m2 < 0.05:
                continue
            sources: List[str] = []
            if wetland_buf is not None and wetland_buf.intersects(part):
                sources.append("wetland")
            if stream_buf is not None and stream_buf.intersects(part):
                sources.append("stream")
            wgs_poly = shapely_transform(tr_to_wgs.transform, part)
            conflict_features.append({
                "type": "Feature",
                "properties": {
                    "target": target,
                    "sources": sources,
                    "area_m2": round(area_m2, 1),
                },
                "geometry": mapping(wgs_poly),
            })

    if clearing_utm is not None and not clearing_utm.is_empty:
        if wetland_buf is not None:
            clearing_wetland_m2 = float(clearing_utm.intersection(wetland_buf).area)
        if stream_buf is not None:
            clearing_stream_m2 = float(clearing_utm.intersection(stream_buf).area)
        clearing_total_geom = clearing_utm.intersection(combined_buf)
        clearing_total_m2 = float(clearing_total_geom.area)
        _emit_overlap_features(clearing_total_geom, "clearing")

    if panel_utm is not None and not panel_utm.is_empty:
        panel_total_geom = panel_utm.intersection(combined_buf)
        panel_total_m2 = float(panel_total_geom.area)
        _emit_overlap_features(panel_total_geom, "panels")

    return {
        "clearing_buffer_overlap_m2": round(clearing_total_m2, 1),
        "clearing_wetland_overlap_m2": round(clearing_wetland_m2, 1),
        "clearing_stream_overlap_m2": round(clearing_stream_m2, 1),
        "panel_buffer_overlap_m2": round(panel_total_m2, 1),
        "riparian_conflict_geojson": (
            {"type": "FeatureCollection", "features": conflict_features} if conflict_features else None
        ),
    }


def _compute_min_lot_setback_m(
    lot_ring: Optional[List[List[float]]],
    target_rings: Optional[List[List[List[float]]]],
) -> Optional[float]:
    """Compute minimum metric distance (m) from target polygons to the lot perimeter boundary."""
    if not lot_ring or len(lot_ring) < 3 or not target_rings:
        return None
    lot_polys = _to_valid_polygons([lot_ring])
    target_polys = _to_valid_polygons(target_rings)
    if not lot_polys or not target_polys:
        return None

    c_lon, c_lat = _polygon_centroid(lot_ring) or (-73.6, 45.5)
    utm_crs = get_utm_crs_for_lon_lat(c_lon, c_lat)
    tr = get_transformer("EPSG:4326", utm_crs)

    def _to_utm(poly: Polygon) -> Polygon:
        ext = [tr.transform(x, y) for x, y in poly.exterior.coords]
        return Polygon(ext)

    lot_utm = _to_utm(lot_polys[0])
    lot_boundary = lot_utm.boundary
    min_dist = float("inf")
    for tp in target_polys:
        utp = _to_utm(tp)
        # If target extends outside lot, distance to boundary is 0.0
        if not lot_utm.contains(utp):
            min_dist = min(min_dist, 0.0)
        else:
            d = float(utp.distance(lot_boundary))
            min_dist = min(min_dist, d)
    return round(min_dist, 1) if math.isfinite(min_dist) else None


def _extract_cadastre_ring(cadastre: Optional[CadastreResult]) -> Optional[List[List[float]]]:
    """Extract the primary exterior ring from a CadastreResult GeoJSON FeatureCollection."""
    if not cadastre or not cadastre.detected or not cadastre.geojson:
        return None
    features = cadastre.geojson.get("features") or []
    for feat in features:
        geom = feat.get("geometry") if isinstance(feat, dict) else None
        if not isinstance(geom, dict):
            continue
        gtype = geom.get("type")
        coords = geom.get("coordinates")
        if gtype == "Polygon" and isinstance(coords, list) and coords and len(coords[0]) >= 3:
            return coords[0]
        if gtype == "MultiPolygon" and isinstance(coords, list) and coords and coords[0] and len(coords[0][0]) >= 3:
            return coords[0][0]
    return None


def _build_permit_profile(
    request: SiteConstraintsRequest,
    wetlands: WetlandCheckResult,
    hydrography: HydrographyCheckResult,
    terrain: TerrainProfile,
    cadastre: Optional[CadastreResult] = None,
) -> ClearingPermitProfile:
    cadastre_ring = _extract_cadastre_ring(cadastre)
    if cadastre and cadastre.detected and cadastre.area_m2 > 0:
        lot_area_m2 = cadastre.area_m2
        lot_number = cadastre.lot_number
        lot_source = "cadastre"
        setback_lot_ring = cadastre_ring or request.context_polygon
    else:
        lot_area_m2 = (
            calculate_polygon_area_meters(request.context_polygon)
            if request.context_polygon and len(request.context_polygon) >= 3
            else 0.0
        )
        lot_number = None
        lot_source = "shadow_box"
        setback_lot_ring = request.context_polygon

    net_clearing = _net_clearing_shapes(request.clearing_polygons, request.already_cleared_polygons)
    if net_clearing:
        fallback = (
            (float(request.home_point[0]), float(request.home_point[1]))
            if request.home_point and len(request.home_point) >= 2
            else (-74.0, 45.8)
        )
        tr_to_utm, _ = _resolve_utm_transformers(
            request.clearing_polygons, request.panel_polygons, request.context_polygon, fallback=fallback
        )
        clearing_area_m2 = float(
            unary_union([shapely_transform(tr_to_utm.transform, p) for p in net_clearing]).area
        )
    else:
        clearing_area_m2 = 0.0
    clearing_pct = (clearing_area_m2 / lot_area_m2 * 100.0) if lot_area_m2 > 1.0 else 0.0
    wetland_features = (wetlands.geojson or {}).get("features") or []
    stream_features = (hydrography.geojson or {}).get("features") or []
    overlaps = _compute_riparian_overlaps(request, wetland_features, stream_features, buffer_meters=15.0)
    return ClearingPermitProfile(
        lot_area_m2=round(lot_area_m2, 1),
        lot_number=lot_number,
        lot_source=lot_source,
        clearing_area_m2=round(clearing_area_m2, 1),
        clearing_pct_of_lot=round(clearing_pct, 2),
        exceeds_1ha_threshold=clearing_area_m2 > 10000.0,
        clearing_wetland_conflict="clearing" in (wetlands.conflict_targets or []),
        clearing_stream_conflict="clearing" in (hydrography.conflict_targets or []),
        clearing_buffer_overlap_m2=overlaps["clearing_buffer_overlap_m2"],
        clearing_wetland_overlap_m2=overlaps["clearing_wetland_overlap_m2"],
        clearing_stream_overlap_m2=overlaps["clearing_stream_overlap_m2"],
        panel_buffer_overlap_m2=overlaps["panel_buffer_overlap_m2"],
        riparian_conflict_geojson=overlaps["riparian_conflict_geojson"],
        clearing_max_slope_pct=terrain.clearing_max_slope_pct,
        clearing_steep_area_pct=terrain.clearing_steep_area_pct,
        min_panel_setback_m=_compute_min_lot_setback_m(setback_lot_ring, request.panel_polygons),
        min_clearing_setback_m=_compute_min_lot_setback_m(setback_lot_ring, request.clearing_polygons),
        likely_mature_dbh=terrain.clearing_avg_height_m >= 5.0,
    )


async def _fetch_text_async(url: str, params: Dict[str, Any]) -> str:
    client = _get_http_client()
    resp = await client.get(url, params=params)
    resp.raise_for_status()
    return resp.text


async def _fetch_json_async(url: str, params: Dict[str, Any]) -> Dict[str, Any]:
    client = _get_http_client()
    resp = await client.get(url, params=params)
    resp.raise_for_status()
    return resp.json()


def parse_wms_key_values(text: str) -> Dict[str, str]:
    """Parse MapServer text/plain GetFeatureInfo key = 'value' pairs."""
    result: Dict[str, str] = {}
    for match in re.finditer(r"^\s*([A-Za-z0-9_]+)\s*=\s*'(.*)'\s*$", text, flags=re.MULTILINE):
        key = match.group(1).strip()
        val = match.group(2).strip()
        if key not in result or not result[key]:
            result[key] = val
    return result


def _quantize_bbox_key(prefix: str, bbox: List[float]) -> str:
    # ~50 m quantization (0.0005 deg) for high cache hit rate during pin drags
    q = [round(v / 0.0005) * 0.0005 for v in bbox]
    return f"{prefix}:{q[0]:.4f},{q[1]:.4f},{q[2]:.4f},{q[3]:.4f}"


async def _query_wetlands(
    bbox: List[float],
    panel_polygons: Optional[List[List[List[float]]]] = None,
    trench_segments: Optional[List[Tuple[Tuple[float, float], Tuple[float, float]]]] = None,
    clearing_polygons: Optional[List[List[List[float]]]] = None,
    already_cleared_polygons: Optional[List[List[List[float]]]] = None,
) -> WetlandCheckResult:
    try:
        cache_key = _quantize_bbox_key("wetlands", bbox)
        hit, data = _cache_get(cache_key)
        if not hit:
            envelope = f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}"
            data = await _fetch_json_async(
                MELCCFP_WETLANDS_URL,
                {
                    "geometry": envelope,
                    "geometryType": "esriGeometryEnvelope",
                    "inSR": "4326",
                    "outSR": "4326",
                    "spatialRel": "esriSpatialRelIntersects",
                    "outFields": "CLASSE,TYPE,CONFIANCE",
                    "returnGeometry": "true",
                    "geometryPrecision": "5",
                    "resultRecordCount": "20",
                    "f": "geojson",
                },
            )
            _cache_set(cache_key, data)

        features = data.get("features") or []
        classes = sorted(
            {
                str(
                    (f.get("properties") or f.get("attributes") or {}).get("CLASSE")
                    or (f.get("properties") or f.get("attributes") or {}).get("TYPE")
                    or ""
                ).strip()
                for f in features
                if isinstance(f, dict)
            }
            - {""}
        )
        # Check 15 m riparian/wetland buffer around MELCCFP wetlands for clearing & direct intersection for panels/trench
        direct_conflict, targets = await asyncio.to_thread(
            _check_feature_conflicts,
            features,
            panel_polygons,
            trench_segments or [],
            clearing_polygons,
            15.0,
            already_cleared_polygons,
        )
        geojson = {"type": "FeatureCollection", "features": features} if features else None
        return WetlandCheckResult(
            detected=len(features) > 0,
            direct_conflict=direct_conflict,
            conflict_targets=targets,
            count=len(features),
            classes=classes[:5],
            available=True,
            geojson=geojson,
        )
    except Exception as exc:
        logger.warning("MELCCFP wetland query failed: %s", exc)
        return WetlandCheckResult(detected=False, count=0, classes=[], available=False, geojson=None)


async def _query_hydrography(
    bbox: List[float],
    panel_polygons: Optional[List[List[List[float]]]] = None,
    trench_segments: Optional[List[Tuple[Tuple[float, float], Tuple[float, float]]]] = None,
    clearing_polygons: Optional[List[List[List[float]]]] = None,
    already_cleared_polygons: Optional[List[List[List[float]]]] = None,
) -> HydrographyCheckResult:
    try:
        cache_key = _quantize_bbox_key("hydro", bbox)
        hit, data = _cache_get(cache_key)
        if not hit:
            envelope = f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}"
            data = await _fetch_json_async(
                MRNF_GRHQ_URL,
                {
                    "geometry": envelope,
                    "geometryType": "esriGeometryEnvelope",
                    "inSR": "4326",
                    "outSR": "4326",
                    "spatialRel": "esriSpatialRelIntersects",
                    "outFields": "TYPECE,PERENNITE,O_STRAHLER",
                    "returnGeometry": "true",
                    "geometryPrecision": "5",
                    "resultRecordCount": "25",
                    "f": "geojson",
                },
            )
            _cache_set(cache_key, data)

        features = data.get("features") or []
        perennial = any(
            "perm" in str((f.get("properties") or f.get("attributes") or {}).get("PERENNITE", "")).lower()
            for f in features
            if isinstance(f, dict)
        )
        # Check 15 m bande riveraine riparian buffer around GRHQ watercourses
        direct_conflict, targets = await asyncio.to_thread(
            _check_feature_conflicts,
            features,
            panel_polygons,
            trench_segments or [],
            clearing_polygons,
            15.0,
            already_cleared_polygons,
        )
        geojson = {"type": "FeatureCollection", "features": features} if features else None
        return HydrographyCheckResult(
            stream_detected=len(features) > 0,
            direct_conflict=direct_conflict,
            conflict_targets=targets,
            count=len(features),
            perennial=perennial,
            available=True,
            geojson=geojson,
        )
    except Exception as exc:
        logger.warning("MRNF GRHQ hydrography query failed: %s", exc)
        return HydrographyCheckResult(stream_detected=False, count=0, perennial=False, available=False, geojson=None)


async def _query_wms_layer_point(layer: str, lon: float, lat: float) -> Dict[str, str]:
    qlon = round(lon / 0.0005) * 0.0005
    qlat = round(lat / 0.0005) * 0.0005
    cache_key = f"wms:{layer}:{qlon:.4f},{qlat:.4f}"
    hit, kv = _cache_get(cache_key)
    if hit:
        return kv
    pad = 0.0015
    wms_bbox = f"{lon - pad},{lat - pad},{lon + pad},{lat + pad}"
    txt = await _fetch_text_async(
        MRNF_ECOFOR_WMS_URL,
        {
            "SERVICE": "WMS",
            "VERSION": "1.1.1",
            "REQUEST": "GetFeatureInfo",
            "SRS": "EPSG:4326",
            "BBOX": wms_bbox,
            "WIDTH": "100",
            "HEIGHT": "100",
            "X": "50",
            "Y": "50",
            "INFO_FORMAT": "text/plain",
            "LAYERS": layer,
            "QUERY_LAYERS": layer,
        },
    )
    kv = parse_wms_key_values(txt)
    _cache_set(cache_key, kv)
    return kv


async def _query_mrnf_ecoforestry(
    lon: float,
    lat: float,
    trench_midpoint: Optional[Tuple[float, float]] = None,
) -> EcoforestryResult:
    """Query MRNF Carte écoforestière & Dépôts de surface at array and optional trench midpoint."""
    try:
        tasks = [
            _query_wms_layer_point("depots_surface", lon, lat),
            _query_wms_layer_point("ori_pee_ori_prov", lon, lat),
        ]
        if trench_midpoint is not None:
            tasks.append(_query_wms_layer_point("depots_surface", trench_midpoint[0], trench_midpoint[1]))

        results = await asyncio.gather(*tasks, return_exceptions=True)
        dep_kv = results[0] if isinstance(results[0], dict) else {}
        eco_kv = results[1] if isinstance(results[1], dict) else {}
        trench_dep_kv = results[2] if len(results) > 2 and isinstance(results[2], dict) else {}

        dep_code = dep_kv.get("dep_sur") or eco_kv.get("dep_sur") or None
        dep_desc = dep_kv.get("dep_sur_desc") or None
        trench_dep_code = trench_dep_kv.get("dep_sur") or None
        trench_dep_desc = trench_dep_kv.get("dep_sur_desc") or None

        raw_cover = (eco_kv.get("type_couv") or "").upper()
        cover_entry = COVER_TYPE_MAP.get(raw_cover)
        cover_type = cover_entry[0] if cover_entry else (raw_cover or None)
        cover_code = cover_entry[1] if cover_entry else None

        if not dep_code and not eco_kv.get("gr_ess") and not cover_type:
            return EcoforestryResult(available=False)

        return EcoforestryResult(
            available=True,
            deposit_code=dep_code,
            deposit_description=dep_desc,
            trench_deposit_code=trench_dep_code,
            trench_deposit_description=trench_dep_desc,
            cover_type=cover_type,
            cover_code=cover_code,
            species_group=eco_kv.get("gr_ess") or None,
            slope_class=eco_kv.get("cl_pent") or None,
            drainage_class=eco_kv.get("cl_drai") or None,
        )
    except Exception as exc:
        logger.warning("MRNF ecoforestry query failed: %s", exc)
        return EcoforestryResult(available=False)


async def _query_cadastre(lon: float, lat: float) -> CadastreResult:
    """Query public MRNF Cadastre du Québec (allégé) FeatureServer for the lot polygon & NO_LOT at (lon, lat)."""
    try:
        qlon = round(lon / 0.0002) * 0.0002
        qlat = round(lat / 0.0002) * 0.0002
        cache_key = f"cadastre:{qlon:.4f},{qlat:.4f}"
        hit, data = _cache_get(cache_key)
        if not hit:
            data = await _fetch_json_async(
                MRNF_CADASTRE_URL,
                {
                    "geometry": f"{lon},{lat}",
                    "geometryType": "esriGeometryPoint",
                    "inSR": "4326",
                    "spatialRel": "esriSpatialRelIntersects",
                    "outFields": "NO_LOT",
                    "outSR": "4326",
                    "returnGeometry": "true",
                    "f": "geojson",
                },
            )
            _cache_set(cache_key, data)

        features = data.get("features") or []
        if not features:
            return CadastreResult(detected=False, available=True)

        first = features[0] if isinstance(features[0], dict) else {}
        props = first.get("properties") or first.get("attributes") or {}
        lot_number = str(props.get("NO_LOT") or "").strip() or None

        area_m2 = 0.0
        perimeter_m = 0.0
        simplified_polygon: Optional[List[List[float]]] = None
        geom_raw = first.get("geometry")
        if geom_raw:
            def _process_cadastre_geom():
                geom = shape(geom_raw)
                if not geom.is_valid:
                    geom = geom.buffer(0)
                tr_to_utm, tr_to_wgs = _resolve_utm_transformers(fallback=(lon, lat))
                utm_geom = shapely_transform(tr_to_utm.transform, geom)
                a_m2 = float(utm_geom.area)
                p_m = float(utm_geom.length)
                simp_poly = None
                parts = _extract_polygon_parts(utm_geom)
                if parts:
                    largest = max(parts, key=lambda p: p.area)
                    simp = largest.simplify(1.5, preserve_topology=True)
                    if len(simp.exterior.coords) > 65:
                        simp = largest.simplify(4.0, preserve_topology=True)
                    wgs_simp = shapely_transform(tr_to_wgs.transform, simp)
                    coords = [[round(float(x), 6), round(float(y), 6)] for x, y in wgs_simp.exterior.coords]
                    if len(coords) >= 4:
                        simp_poly = coords
                return a_m2, p_m, simp_poly

            try:
                area_m2, perimeter_m, simplified_polygon = await asyncio.to_thread(_process_cadastre_geom)
            except Exception as exc:
                logger.warning("Cadastre geometry processing failed: %s", exc)
                area_m2 = 0.0
                perimeter_m = 0.0

        geojson = {"type": "FeatureCollection", "features": features}
        return CadastreResult(
            detected=True,
            available=True,
            lot_number=lot_number,
            area_m2=round(area_m2, 1),
            perimeter_m=round(perimeter_m, 1),
            geojson=geojson,
            simplified_polygon=simplified_polygon,
        )
    except Exception as exc:
        logger.warning("MRNF cadastre query failed: %s", exc)
        return CadastreResult(detected=False, available=False)


def _extract_line_parts(geom: Any) -> List[LineString]:
    """Extract non-empty LineString parts from a Shapely geometry."""
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "LineString":
        return [geom] if geom.length > 0.5 else []
    if geom.geom_type in ("MultiLineString", "GeometryCollection"):
        parts: List[LineString] = []
        for sub in geom.geoms:
            parts.extend(_extract_line_parts(sub))
        return parts
    return []


def _nearest_lot_edge_index(lot_ring_utm: List[Tuple[float, float]], line_utm: LineString) -> Optional[int]:
    if len(lot_ring_utm) < 3:
        return None
    pts = lot_ring_utm[:-1] if len(lot_ring_utm) > 1 and lot_ring_utm[0] == lot_ring_utm[-1] else lot_ring_utm
    if len(pts) < 3:
        return None
    best_idx: Optional[int] = None
    best_dist = float("inf")
    for i in range(len(pts)):
        a = pts[i]
        b = pts[(i + 1) % len(pts)]
        if a == b:
            continue
        seg = LineString([a, b])
        d = float(seg.distance(line_utm))
        if d < best_dist:
            best_dist = d
            best_idx = i
    return best_idx


async def _query_rqrr_roads(
    context_polygon: List[List[float]],
    search_radius_m: float = 100.0,
) -> RoadEdgesResponse:
    """Query Quebec's official MRNF RQRR road network near a property lot polygon."""
    lot_polys = _to_valid_polygons([context_polygon])
    if not lot_polys:
        return RoadEdgesResponse(detected=False, available=True, roads=[])

    lot_wgs = lot_polys[0]
    minx, miny, maxx, maxy = lot_wgs.bounds
    mid_lat = (miny + maxy) / 2.0
    pad_lat = (search_radius_m + 30.0) / 111132.0
    pad_lon = (search_radius_m + 30.0) / (111320.0 * max(0.15, math.cos(math.radians(mid_lat))))
    query_bbox = [minx - pad_lon, miny - pad_lat, maxx + pad_lon, maxy + pad_lat]

    cache_key = _quantize_bbox_key("rqrr", query_bbox)
    hit, raw_features = _cache_get(cache_key)
    if not hit:
        envelope = f"{query_bbox[0]},{query_bbox[1]},{query_bbox[2]},{query_bbox[3]}"
        params = {
            "geometry": envelope,
            "geometryType": "esriGeometryEnvelope",
            "inSR": "4326",
            "spatialRel": "esriSpatialRelIntersects",
            "outFields": "ODONYME,CLASSIFICATION_ROUTIERE,ODONYME_RECOMPOSE_NORMAL_DROITE",
            "outSR": "4326",
            "returnGeometry": "true",
            "f": "geojson",
        }

        async def _fetch_layer(layer_id: int) -> Optional[List[Dict[str, Any]]]:
            try:
                data = await _fetch_json_async(f"{MRNF_RQRR_BASE_URL}/{layer_id}/query", params)
                feats = data.get("features")
                return feats if isinstance(feats, list) else []
            except Exception as exc:
                logger.debug("RQRR layer %d query failed: %s", layer_id, exc)
                return None

        results = await asyncio.gather(*(_fetch_layer(lid) for lid in MRNF_RQRR_ROAD_LAYERS))
        if all(r is None for r in results):
            return RoadEdgesResponse(detected=False, available=False, roads=[])
        raw_features = [f for r in results if r for f in r if isinstance(f, dict)]
        _cache_set(cache_key, raw_features)

    if not raw_features:
        return RoadEdgesResponse(detected=False, available=True, roads=[])

    def _process_rqrr_features() -> List[DetectedRoadEdge]:
        tr_to_utm, tr_to_wgs = _resolve_utm_transformers([context_polygon], fallback=((minx + maxx) / 2.0, mid_lat))
        lot_utm = shapely_transform(tr_to_utm.transform, lot_wgs)
        lot_ring_utm = [tr_to_utm.transform(float(pt[0]), float(pt[1])) for pt in context_polygon]
        clip_zone = lot_utm.buffer(float(search_radius_m))

        grouped: Dict[Tuple[str, Optional[str]], List[LineString]] = {}
        for feat in raw_features:
            geom_raw = feat.get("geometry")
            if not geom_raw:
                continue
            try:
                geom = shape(geom_raw)
            except Exception:
                continue
            if geom.is_empty:
                continue
            utm_geom = shapely_transform(tr_to_utm.transform, geom)
            dist = float(lot_utm.distance(utm_geom))
            if dist > search_radius_m:
                continue
            clipped = utm_geom.intersection(clip_zone)
            parts = _extract_line_parts(clipped)
            if not parts:
                continue
            props = feat.get("properties") or feat.get("attributes") or {}
            name = str(
                props.get("ODONYME")
                or props.get("ODONYME_RECOMPOSE_NORMAL_DROITE")
                or "Unnamed Road"
            ).strip() or "Unnamed Road"
            classification = str(props.get("CLASSIFICATION_ROUTIERE") or "").strip() or None
            grouped.setdefault((name, classification), []).extend(parts)

        found: List[DetectedRoadEdge] = []
        for (name, classification), parts in grouped.items():
            merged = linemerge(parts) if len(parts) > 1 else parts[0]
            for line in _extract_line_parts(merged):
                dist = float(lot_utm.distance(line))
                if dist > search_radius_m:
                    continue
                frontage_clip = lot_utm.buffer(min(float(search_radius_m), dist + 25.0))
                frontage_geom = line.intersection(frontage_clip)
                for seg in _extract_line_parts(frontage_geom):
                    if seg.length < 3.0:
                        continue
                    simp = seg.simplify(1.0, preserve_topology=True)
                    wgs_line = shapely_transform(tr_to_wgs.transform, simp)
                    coords = [[round(float(x), 7), round(float(y), 7)] for x, y in wgs_line.coords]
                    if len(coords) < 2:
                        continue
                    found.append(
                        DetectedRoadEdge(
                            name=name,
                            classification=classification,
                            distance_m=round(dist, 1),
                            length_m=round(float(seg.length), 1),
                            coords=coords,
                            nearest_edge_index=_nearest_lot_edge_index(lot_ring_utm, seg),
                        )
                    )
        found.sort(key=lambda r: (r.distance_m, -r.length_m))
        return found[:12]

    roads = await asyncio.to_thread(_process_rqrr_features)
    return RoadEdgesResponse(detected=len(roads) > 0, available=True, roads=roads)


@router.post("/roads", response_model=RoadEdgesResponse)
async def detect_site_roads(request: RoadEdgesRequest) -> RoadEdgesResponse:
    """Detect nearby official Quebec (MRNF RQRR) road segments adjacent to a property polygon."""
    return await _query_rqrr_roads(request.context_polygon, request.search_radius_m)


@router.get("/cadastre", response_model=CadastreResult)
async def get_site_cadastre(
    lon: float = Query(..., ge=-80.0, le=-57.0),
    lat: float = Query(..., ge=44.9, le=63.0),
) -> CadastreResult:
    """Look up the official MRNF Cadastre du Québec (allégé) parcel at a single (lon, lat) point."""
    return await _query_cadastre(lon, lat)


@router.post("/constraints", response_model=SiteConstraintsResponse)
async def get_site_constraints(
    request: SiteConstraintsRequest,
    elevation_provider: ElevationProvider = Depends(get_elevation_provider),
) -> SiteConstraintsResponse:
    """
    Query Quebec open-data constraints (MELCCFP wetlands GeoJSON, MRNF GRHQ streams GeoJSON,
    MRNF surficial deposits & ecoforestry), plus 3D HRDEM LiDAR trench/slope/canopy profiling.
    """
    min_lon, min_lat, max_lon, max_lat = request.bbox
    if request.home_point and len(request.home_point) >= 2:
        h_lon, h_lat = float(request.home_point[0]), float(request.home_point[1])
        min_lon = min(min_lon, h_lon)
        max_lon = max(max_lon, h_lon)
        min_lat = min(min_lat, h_lat)
        max_lat = max(max_lat, h_lat)
    for wp in (request.trench_waypoints or []):
        min_lon = min(min_lon, float(wp[0]))
        max_lon = max(max_lon, float(wp[0]))
        min_lat = min(min_lat, float(wp[1]))
        max_lat = max(max_lat, float(wp[1]))

    query_bbox = [min_lon, min_lat, max_lon, max_lat]
    center_lon = (min_lon + max_lon) / 2.0
    center_lat = (min_lat + max_lat) / 2.0

    # Sample MRNF surficial deposit at first solar array centroid + trench midpoint (if >25 m away)
    sample_lon, sample_lat = center_lon, center_lat
    if request.panel_polygons:
        c = _polygon_centroid(request.panel_polygons[0])
        if c:
            sample_lon, sample_lat = c

    _, shared_segs = _build_trench_segment_coords(
        request.home_point, request.panel_polygons, request.trench_waypoints
    )
    trench_midpoint: Optional[Tuple[float, float]] = None
    if request.home_point and _haversine_meters(sample_lon, sample_lat, request.home_point[0], request.home_point[1]) > 25.0:
        if request.trench_waypoints:
            mid_wp = request.trench_waypoints[len(request.trench_waypoints) // 2]
            trench_midpoint = (float(mid_wp[0]), float(mid_wp[1]))
        else:
            trench_midpoint = (
                (sample_lon + float(request.home_point[0])) / 2.0,
                (sample_lat + float(request.home_point[1])) / 2.0,
            )

    async def _load_dem_and_trench():
        try:
            def _sync_dem_work():
                elev_data = elevation_provider.get_elevation_window(
                    min_lon=min_lon,
                    min_lat=min_lat,
                    max_lon=max_lon,
                    max_lat=max_lat,
                    buffer_meters=15.0,
                    target_resolution_m=2.0,
                )
                tp, dtm, inv_tr, tr = _compute_terrain_metrics_from_dem(
                    elev_data,
                    request.panel_polygons,
                    request.clearing_polygons,
                    already_cleared_polygons=request.already_cleared_polygons,
                )
                tr_summary = compute_trench_summary(
                    request.home_point,
                    request.panel_polygons,
                    dtm=dtm,
                    inv_transform=inv_tr,
                    transformer=tr,
                    trench_waypoints=request.trench_waypoints,
                )
                return (tp, tr_summary)

            return await asyncio.to_thread(_sync_dem_work)
        except Exception as exc:
            logger.warning("DEM/trench profiling fallback (no local elevation): %s", exc)
            tr_summary = compute_trench_summary(
                request.home_point,
                request.panel_polygons,
                trench_waypoints=request.trench_waypoints,
            )
            return (TerrainProfile(dem_available=False), tr_summary)

    wetlands, hydrography, ecoforestry, cadastre, (terrain_profile, trench) = await asyncio.gather(
        _query_wetlands(
            query_bbox,
            request.panel_polygons,
            shared_segs,
            clearing_polygons=request.clearing_polygons,
            already_cleared_polygons=request.already_cleared_polygons,
        ),
        _query_hydrography(
            query_bbox,
            request.panel_polygons,
            shared_segs,
            clearing_polygons=request.clearing_polygons,
            already_cleared_polygons=request.already_cleared_polygons,
        ),
        _query_mrnf_ecoforestry(sample_lon, sample_lat, trench_midpoint=trench_midpoint),
        _query_cadastre(sample_lon, sample_lat),
        _load_dem_and_trench(),
    )
    geology_estimate = estimate_quebec_geology_and_snow(sample_lon, sample_lat, ecoforestry)
    permit_profile = await asyncio.to_thread(
        _build_permit_profile, request, wetlands, hydrography, terrain_profile, cadastre
    )

    return SiteConstraintsResponse(
        wetlands=wetlands,
        hydrography=hydrography,
        ecoforestry=ecoforestry,
        geology_estimate=geology_estimate,
        terrain=terrain_profile,
        trench=trench,
        cadastre=cadastre,
        permit_profile=permit_profile,
    )
