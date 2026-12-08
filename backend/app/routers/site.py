"""
Site constraints & Quebec open-data lookup router.
Queries live Government of Quebec ArcGIS REST services:
  - MELCCFP Milieux humides potentiels (potential wetlands)
  - MRNF GRHQ_HR_REST (high-resolution watercourses / riparian setbacks)
and computes Quebec physiographic bedrock risk, NBCC ground snow load estimate,
and panel-array-to-home trench distances.
"""

import asyncio
import json
import math
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter

from ..schemas.site import (
    GeologyZoneEstimate,
    HydrographyCheckResult,
    SiteConstraintsRequest,
    SiteConstraintsResponse,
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

HTTP_TIMEOUT_SECONDS = 4.5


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


def estimate_quebec_geology_and_snow(lon: float, lat: float) -> GeologyZoneEstimate:
    """
    Estimate Quebec physiographic bedrock risk & NBCC ground snow load (kPa) from WGS84 coordinates.
    - St. Lawrence Lowlands corridor (Montréal -> Trois-Rivières -> Québec south shore): deep clay/till, low bedrock risk
    - Appalachians / Estrie / Beauce / Gaspésie (south/east of St. Lawrence): moderate till & hilly slate/schist
    - Laurentians / Outaouais / Charlevoix / Saguenay / Abitibi (Canadian Shield north of St. Lawrence): shallow Shield bedrock, high snow load
    """
    # Approximate St. Lawrence River / Lowlands northern escarpment boundary
    # Runs roughly from Ottawa/Gatineau (~45.5, -75.7) through Lachute (~45.65, -74.33),
    # Joliette (~46.02, -73.44), Trois-Rivières (~46.35, -72.55), to Québec City (~46.85, -71.25)
    shield_lat_boundary = 45.65 + (lon - (-74.35)) * 0.39
    # Southern border of flat Lowlands into Appalachians (roughly Montérégie -> Eastern Townships)
    appalachian_lat_boundary = 45.15 + (lon - (-73.2)) * 0.42

    if lat > shield_lat_boundary or lat >= 47.0:
        # Canadian Shield (Laurentians, Lanaudière north, Charlevoix, Saguenay, Abitibi, Côte-Nord)
        snow_kpa = 3.8 if lat < 46.5 else (4.4 if lat < 48.0 else 4.8)
        return GeologyZoneEstimate(
            zone="Canadian Shield / Laurentians",
            bedrock_risk="high",
            recommended_foundation="rock_anchors",
            snow_load_kpa=snow_kpa,
            note="Shallow Precambrian Shield bedrock is common; budget for rock anchors or hoe-ramming during trenching.",
        )

    if lat < appalachian_lat_boundary and lon > -73.1:
        # Appalachians / Eastern Townships / Beauce / Gaspésie
        snow_kpa = 3.2 if lon < -70.0 else 3.9
        return GeologyZoneEstimate(
            zone="Appalachians / Estrie",
            bedrock_risk="moderate",
            recommended_foundation="helical_piles",
            snow_load_kpa=snow_kpa,
            note="Glacial till over hilly bedrock; helical piles or driven posts work in most lots with localized rock risk.",
        )

    # St. Lawrence Lowlands (Greater Montréal, Montérégie, Centre-du-Québec, Mauricie south)
    snow_kpa = 2.6 if lon < -73.0 else 3.1
    return GeologyZoneEstimate(
        zone="St. Lawrence Lowlands",
        bedrock_risk="low",
        recommended_foundation="helical_piles",
        snow_load_kpa=snow_kpa,
        note="Deep clay, sand, and glacial till soils; standard helical piles and soil trenching are typically feasible.",
    )


def compute_trench_summary(
    home_point: Optional[List[float]],
    panel_polygons: Optional[List[List[List[float]]]],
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
    for idx, clon, clat in centroids:
        dist = _haversine_meters(clon, clat, home_lon, home_lat)
        total_h += dist
        runs.append(
            TrenchRunProfile(
                array_index=idx,
                horizontal_m=round(dist, 1),
                length_3d_m=round(dist, 1),
                elevation_delta_m=0.0,
                max_slope_deg=0.0,
            )
        )

    # Shared trunk estimate: combiner at the centroid nearest the home + short links from other arrays to combiner
    if len(centroids) == 1:
        shared_trunk = total_h
    else:
        nearest = min(
            centroids,
            key=lambda c: _haversine_meters(c[1], c[2], home_lon, home_lat),
        )
        trunk_to_home = _haversine_meters(nearest[1], nearest[2], home_lon, home_lat)
        branches = sum(
            _haversine_meters(c[1], c[2], nearest[1], nearest[2])
            for c in centroids
            if c[0] != nearest[0]
        )
        shared_trunk = trunk_to_home + branches

    return TrenchSummary(
        total_horizontal_m=round(total_h, 1),
        total_length_3d_m=round(total_h, 1),
        shared_trunk_horizontal_m=round(shared_trunk, 1),
        runs=runs,
    )


def _fetch_json_sync(url: str, params: Dict[str, Any], timeout: float = HTTP_TIMEOUT_SECONDS) -> Dict[str, Any]:
    qs = urllib.parse.urlencode(params)
    req = urllib.request.Request(
        f"{url}?{qs}",
        headers={"User-Agent": "LuxTerra-QuebecSolar/1.0", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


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
                "spatialRel": "esriSpatialRelIntersects",
                "outFields": "CLASSE,TYPE,CONFIANCE",
                "returnGeometry": "false",
                "resultRecordCount": "20",
                "f": "json",
            },
        )
        features = data.get("features") or []
        classes = sorted(
            {
                str(f.get("attributes", {}).get("CLASSE") or f.get("attributes", {}).get("TYPE") or "").strip()
                for f in features
                if isinstance(f, dict)
            }
            - {""}
        )
        return WetlandCheckResult(
            detected=len(features) > 0,
            count=len(features),
            classes=classes[:5],
            available=True,
        )
    except Exception:
        return WetlandCheckResult(detected=False, count=0, classes=[], available=False)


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
                "spatialRel": "esriSpatialRelIntersects",
                "outFields": "TYPECE,PERENNITE,O_STRAHLER",
                "returnGeometry": "false",
                "resultRecordCount": "20",
                "f": "json",
            },
        )
        features = data.get("features") or []
        perennial = any(
            "perm" in str(f.get("attributes", {}).get("PERENNITE", "")).lower()
            for f in features
            if isinstance(f, dict)
        )
        return HydrographyCheckResult(
            stream_detected=len(features) > 0,
            count=len(features),
            perennial=perennial,
            available=True,
        )
    except Exception:
        return HydrographyCheckResult(stream_detected=False, count=0, perennial=False, available=False)


@router.post("/constraints", response_model=SiteConstraintsResponse)
async def get_site_constraints(request: SiteConstraintsRequest) -> SiteConstraintsResponse:
    """
    Query Quebec open-data constraints (MELCCFP potential wetlands, MRNF GRHQ streams),
    physiographic bedrock/snow-load zone, and array-to-home trench distances.
    """
    min_lon, min_lat, max_lon, max_lat = request.bbox
    # Include home_point in query envelope if provided so trench path is also checked
    if request.home_point and len(request.home_point) >= 2:
        h_lon, h_lat = float(request.home_point[0]), float(request.home_point[1])
        min_lon = min(min_lon, h_lon)
        max_lon = max(max_lon, h_lon)
        min_lat = min(min_lat, h_lat)
        max_lat = max(max_lat, h_lat)

    query_bbox = [min_lon, min_lat, max_lon, max_lat]
    center_lon = (min_lon + max_lon) / 2.0
    center_lat = (min_lat + max_lat) / 2.0

    wetlands, hydrography = await asyncio.gather(
        _query_wetlands(query_bbox),
        _query_hydrography(query_bbox),
    )
    geology_estimate = estimate_quebec_geology_and_snow(center_lon, center_lat)
    trench = compute_trench_summary(request.home_point, request.panel_polygons)

    return SiteConstraintsResponse(
        wetlands=wetlands,
        hydrography=hydrography,
        geology_estimate=geology_estimate,
        trench=trench,
    )
