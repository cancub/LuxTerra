"""
Site constraints & Quebec open-data lookup router (Stage 2).
Queries live Government of Quebec services concurrently:
  - MELCCFP Milieux humides potentiels (wetland polygons GeoJSON)
  - MRNF GRHQ_HR_REST (high-resolution watercourses GeoJSON)
  - MRNF Carte écoforestière & Dépôts de surface (surficial deposit code + forest stand)
and enriches trench distances, array slopes, and canopy clearing heights using cached 1m HRDEM LiDAR.
"""

import asyncio
import json
import math
import re
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import APIRouter, Depends
from pyproj import Transformer
from rasterio.features import geometry_mask

from ..dependencies import get_elevation_provider
from ..interfaces.elevation_source import ElevationProvider
from ..schemas.site import (
    EcoforestryResult,
    GeologyZoneEstimate,
    HydrographyCheckResult,
    SiteConstraintsRequest,
    SiteConstraintsResponse,
    TerrainProfile,
    TrenchRunProfile,
    TrenchSummary,
    WetlandCheckResult,
)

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

HTTP_TIMEOUT_SECONDS = 5.0

COVER_TYPE_MAP = {
    "F": "Hardwood (Feuillu)",
    "R": "Conifer (Résineux)",
    "M": "Mixed Forest (Mixte)",
}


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


def estimate_quebec_geology_and_snow(
    lon: float,
    lat: float,
    ecoforestry: Optional[EcoforestryResult] = None,
) -> GeologyZoneEstimate:
    """
    Estimate Quebec bedrock risk, recommended foundation, and NBCC ground snow load (kPa).
    Uses official MRNF surficial deposit code (dep_sur) when available, falling back to
    physiographic region heuristics.
    """
    shield_lat_boundary = 45.65 + (lon - (-74.35)) * 0.39
    appalachian_lat_boundary = 45.15 + (lon - (-73.2)) * 0.42

    if lat > shield_lat_boundary or lat >= 47.0:
        zone = "Canadian Shield / Laurentians"
        snow_kpa = 3.8 if lat < 46.5 else (4.4 if lat < 48.0 else 4.8)
        default_risk = "high"
        default_foundation = "rock_anchors"
        default_note = "Shallow Precambrian Shield bedrock is common; budget for rock anchors or hoe-ramming during trenching."
    elif lat < appalachian_lat_boundary and lon > -73.1:
        zone = "Appalachians / Estrie"
        snow_kpa = 3.2 if lon < -70.0 else 3.9
        default_risk = "moderate"
        default_foundation = "helical_piles"
        default_note = "Glacial till over hilly bedrock; helical piles or driven posts work in most lots with localized rock risk."
    else:
        zone = "St. Lawrence Lowlands"
        snow_kpa = 2.6 if lon < -73.0 else 3.1
        default_risk = "low"
        default_foundation = "helical_piles"
        default_note = "Deep clay, sand, and glacial till soils; standard helical piles and soil trenching are typically feasible."

    if ecoforestry and ecoforestry.available and ecoforestry.deposit_code:
        code = ecoforestry.deposit_code.upper().strip()
        desc = (ecoforestry.deposit_description or "").strip()
        desc_lower = desc.lower()

        # Official MRNF surficial deposit classification:
        # R / R1A / 1AR / M1A / < 25 cm -> exposed or very shallow bedrock
        if code.startswith("R") or code.endswith("R") or "moins de 25 cm" in desc_lower or "affleurement" in desc_lower and "rares" not in desc_lower:
            return GeologyZoneEstimate(
                zone=zone,
                bedrock_risk="high",
                recommended_foundation="rock_anchors",
                snow_load_kpa=snow_kpa,
                note=f"MRNF deposit {code}: {desc or 'Very shallow bedrock (<25 cm); rock anchors & rock trenching expected.'}",
                from_mrnf_deposit=True,
            )
        # 1AY / 1AM / 2AY / 50 cm to 1 m -> thin till over bedrock (moderate-to-high rock trenching risk!)
        if "Y" in code or "M" in code or "50 cm" in desc_lower or "25 cm" in desc_lower:
            return GeologyZoneEstimate(
                zone=zone,
                bedrock_risk="moderate",
                recommended_foundation="rock_anchors" if default_risk == "high" else "helical_piles",
                snow_load_kpa=snow_kpa,
                note=f"MRNF deposit {code}: {desc or 'Thin glacial till (25–100 cm) over bedrock; expect localized rock during trenching.'}",
                from_mrnf_deposit=True,
            )
        # 7T / 7E -> organic / peat bog
        if code.startswith("7"):
            return GeologyZoneEstimate(
                zone=zone,
                bedrock_risk="low",
                recommended_foundation="helical_piles",
                snow_load_kpa=snow_kpa,
                note=f"MRNF deposit {code}: {desc or 'Organic/peat deposit; deep helical piles required for bearing stability.'}",
                from_mrnf_deposit=True,
            )
        # Deep till / sand / clay (1A, 2A, 2AE, 4GA, etc.)
        return GeologyZoneEstimate(
            zone=zone,
            bedrock_risk="low",
            recommended_foundation="helical_piles",
            snow_load_kpa=snow_kpa,
            note=f"MRNF deposit {code}: {desc or 'Deep unconsolidated surficial deposit (>1 m); helical piles & soil trenching feasible.'}",
            from_mrnf_deposit=True,
        )

    return GeologyZoneEstimate(
        zone=zone,
        bedrock_risk=default_risk,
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
        col_f, row_f = inv_transform * (x, y)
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


def compute_trench_summary(
    home_point: Optional[List[float]],
    panel_polygons: Optional[List[List[List[float]]]],
    dtm: Optional[np.ndarray] = None,
    inv_transform: Any = None,
    transformer: Optional[Transformer] = None,
) -> TrenchSummary:
    if not home_point or len(home_point) < 2 or not panel_polygons:
        return TrenchSummary()

    home_lon, home_lat = float(home_point[0]), float(home_point[1])
    centroids: List[Tuple[int, float, float]] = []
    for idx, poly in enumerate(panel_polygons):
        c = _polygon_centroid(poly)
        if c:
            centroids.append((idx, c[0], c[1]))

    if not centroids:
        return TrenchSummary()

    runs: List[TrenchRunProfile] = []
    total_h = 0.0
    total_3d = 0.0
    max_abs_delta = 0.0
    signed_max_delta = 0.0
    max_slope = 0.0

    for idx, clon, clat in centroids:
        h_m, l3d_m, dz_m, slope_deg = _sample_trench_segment_dem(
            clon, clat, home_lon, home_lat, dtm, inv_transform, transformer
        )
        total_h += h_m
        total_3d += l3d_m
        if abs(dz_m) > max_abs_delta:
            max_abs_delta = abs(dz_m)
            signed_max_delta = dz_m
        if slope_deg > max_slope:
            max_slope = slope_deg
        runs.append(
            TrenchRunProfile(
                array_index=idx,
                horizontal_m=round(h_m, 1),
                length_3d_m=round(l3d_m, 1),
                elevation_delta_m=round(dz_m, 1),
                max_slope_deg=round(slope_deg, 1),
            )
        )

    if len(centroids) == 1:
        shared_h = total_h
        shared_3d = total_3d
    else:
        nearest = min(
            centroids,
            key=lambda c: _haversine_meters(c[1], c[2], home_lon, home_lat),
        )
        th, t3d, _, _ = _sample_trench_segment_dem(
            nearest[1], nearest[2], home_lon, home_lat, dtm, inv_transform, transformer
        )
        shared_h = th
        shared_3d = t3d
        for c in centroids:
            if c[0] == nearest[0]:
                continue
            bh, b3d, _, _ = _sample_trench_segment_dem(
                c[1], c[2], nearest[1], nearest[2], dtm, inv_transform, transformer
            )
            shared_h += bh
            shared_3d += b3d

    return TrenchSummary(
        total_horizontal_m=round(total_h, 1),
        total_length_3d_m=round(total_3d, 1),
        shared_trunk_horizontal_m=round(shared_h, 1),
        shared_trunk_length_3d_m=round(shared_3d, 1),
        max_elevation_delta_m=round(signed_max_delta, 1),
        max_slope_deg=round(max_slope, 1),
        runs=runs,
    )


def _compute_terrain_metrics_from_dem(
    elev_data: Dict[str, Any],
    panel_polygons: Optional[List[List[List[float]]]],
    clearing_polygons: Optional[List[List[List[float]]]],
) -> Tuple[TerrainProfile, Optional[np.ndarray], Any, Optional[Transformer]]:
    dtm = elev_data.get("dtm")
    chm = elev_data.get("chm")
    crs = elev_data.get("crs")
    transform = elev_data.get("affine_transform")
    res_m = float(elev_data.get("resolution_m", 2.0))

    if dtm is None or crs is None or transform is None:
        return (TerrainProfile(dem_available=False), None, None, None)

    transformer = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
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

    array_avg_slope = 0.0
    array_max_slope = 0.0
    if panel_polygons and dtm.shape[0] >= 3 and dtm.shape[1] >= 3:
        gy, gx = np.gradient(dtm.astype(np.float64), res_m)
        slope_deg_grid = np.degrees(np.arctan(np.hypot(gx, gy)))
        pmask = _polygons_to_mask(panel_polygons)
        if pmask is not None and np.any(pmask):
            vals = slope_deg_grid[pmask]
            array_avg_slope = float(np.mean(vals))
            array_max_slope = float(np.percentile(vals, 95))

    clearing_avg_h = 0.0
    clearing_max_h = 0.0
    if clearing_polygons and chm is not None:
        cmask = _polygons_to_mask(clearing_polygons)
        if cmask is not None and np.any(cmask):
            cvals = chm[cmask]
            canopy_pixels = cvals[cvals >= 1.5]
            if canopy_pixels.size > 0:
                clearing_avg_h = float(np.mean(canopy_pixels))
                clearing_max_h = float(np.percentile(canopy_pixels, 95))

    return (
        TerrainProfile(
            dem_available=True,
            array_avg_slope_deg=round(array_avg_slope, 1),
            array_max_slope_deg=round(array_max_slope, 1),
            clearing_avg_height_m=round(clearing_avg_h, 1),
            clearing_max_height_m=round(clearing_max_h, 1),
        ),
        dtm,
        inv_transform,
        transformer,
    )


def _fetch_text_sync(url: str, params: Dict[str, Any], timeout: float = HTTP_TIMEOUT_SECONDS) -> str:
    qs = urllib.parse.urlencode(params)
    req = urllib.request.Request(
        f"{url}?{qs}",
        headers={"User-Agent": "LuxTerra-QuebecSolar/1.0", "Accept": "application/json, text/plain"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _fetch_json_sync(url: str, params: Dict[str, Any], timeout: float = HTTP_TIMEOUT_SECONDS) -> Dict[str, Any]:
    return json.loads(_fetch_text_sync(url, params, timeout=timeout))


def parse_wms_key_values(text: str) -> Dict[str, str]:
    """Parse MapServer text/plain GetFeatureInfo key = 'value' pairs."""
    result: Dict[str, str] = {}
    for match in re.finditer(r"^\s*([A-Za-z0-9_]+)\s*=\s*'(.*)'\s*$", text, flags=re.MULTILINE):
        key = match.group(1).strip()
        val = match.group(2).strip()
        if key not in result or not result[key]:
            result[key] = val
    return result


async def _query_wetlands(bbox: List[float]) -> WetlandCheckResult:
    try:
        envelope = f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}"
        data = await asyncio.to_thread(
            _fetch_json_sync,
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
        geojson = {"type": "FeatureCollection", "features": features} if features else None
        return WetlandCheckResult(
            detected=len(features) > 0,
            count=len(features),
            classes=classes[:5],
            available=True,
            geojson=geojson,
        )
    except Exception:
        return WetlandCheckResult(detected=False, count=0, classes=[], available=False, geojson=None)


async def _query_hydrography(bbox: List[float]) -> HydrographyCheckResult:
    try:
        envelope = f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}"
        data = await asyncio.to_thread(
            _fetch_json_sync,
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
        features = data.get("features") or []
        perennial = any(
            "perm" in str((f.get("properties") or f.get("attributes") or {}).get("PERENNITE", "")).lower()
            for f in features
            if isinstance(f, dict)
        )
        geojson = {"type": "FeatureCollection", "features": features} if features else None
        return HydrographyCheckResult(
            stream_detected=len(features) > 0,
            count=len(features),
            perennial=perennial,
            available=True,
            geojson=geojson,
        )
    except Exception:
        return HydrographyCheckResult(stream_detected=False, count=0, perennial=False, available=False, geojson=None)


async def _query_mrnf_ecoforestry(lon: float, lat: float) -> EcoforestryResult:
    """Query MRNF Carte écoforestière & Dépôts de surface via WMS GetFeatureInfo."""
    pad = 0.0015
    wms_bbox = f"{lon - pad},{lat - pad},{lon + pad},{lat + pad}"
    base_params = {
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
    }
    try:
        dep_txt, eco_txt = await asyncio.gather(
            asyncio.to_thread(
                _fetch_text_sync,
                MRNF_ECOFOR_WMS_URL,
                {**base_params, "LAYERS": "depots_surface", "QUERY_LAYERS": "depots_surface"},
            ),
            asyncio.to_thread(
                _fetch_text_sync,
                MRNF_ECOFOR_WMS_URL,
                {**base_params, "LAYERS": "ori_pee_ori_prov", "QUERY_LAYERS": "ori_pee_ori_prov"},
            ),
        )
        dep_kv = parse_wms_key_values(dep_txt)
        eco_kv = parse_wms_key_values(eco_txt)

        dep_code = dep_kv.get("dep_sur") or eco_kv.get("dep_sur") or None
        dep_desc = dep_kv.get("dep_sur_desc") or None
        raw_cover = (eco_kv.get("type_couv") or "").upper()
        cover_type = COVER_TYPE_MAP.get(raw_cover) or (raw_cover or None)

        if not dep_code and not eco_kv.get("gr_ess") and not cover_type:
            return EcoforestryResult(available=False)

        return EcoforestryResult(
            available=True,
            deposit_code=dep_code,
            deposit_description=dep_desc,
            cover_type=cover_type,
            species_group=eco_kv.get("gr_ess") or None,
            slope_class=eco_kv.get("cl_pent") or None,
            drainage_class=eco_kv.get("cl_drai") or None,
        )
    except Exception:
        return EcoforestryResult(available=False)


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

    query_bbox = [min_lon, min_lat, max_lon, max_lat]
    center_lon = (min_lon + max_lon) / 2.0
    center_lat = (min_lat + max_lat) / 2.0

    # Sample MRNF surficial deposit at first solar array centroid when available (most relevant to racking/trenching)
    sample_lon, sample_lat = center_lon, center_lat
    if request.panel_polygons:
        c = _polygon_centroid(request.panel_polygons[0])
        if c:
            sample_lon, sample_lat = c

    async def _load_dem_metrics():
        try:
            elev_data = await asyncio.to_thread(
                elevation_provider.get_elevation_window,
                min_lon=min_lon,
                min_lat=min_lat,
                max_lon=max_lon,
                max_lat=max_lat,
                buffer_meters=15.0,
                target_resolution_m=2.0,
            )
            return _compute_terrain_metrics_from_dem(
                elev_data, request.panel_polygons, request.clearing_polygons
            )
        except Exception:
            return (TerrainProfile(dem_available=False), None, None, None)

    wetlands, hydrography, ecoforestry, dem_bundle = await asyncio.gather(
        _query_wetlands(query_bbox),
        _query_hydrography(query_bbox),
        _query_mrnf_ecoforestry(sample_lon, sample_lat),
        _load_dem_metrics(),
    )
    terrain_profile, dtm, inv_transform, transformer = dem_bundle
    geology_estimate = estimate_quebec_geology_and_snow(sample_lon, sample_lat, ecoforestry)
    trench = compute_trench_summary(
        request.home_point,
        request.panel_polygons,
        dtm=dtm,
        inv_transform=inv_transform,
        transformer=transformer,
    )

    return SiteConstraintsResponse(
        wetlands=wetlands,
        hydrography=hydrography,
        ecoforestry=ecoforestry,
        geology_estimate=geology_estimate,
        terrain=terrain_profile,
        trench=trench,
    )
