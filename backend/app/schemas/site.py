"""
Pydantic schemas for Quebec site constraints, live open-data checks
(MELCCFP wetlands, MRNF GRHQ streams, MRNF Carte écoforestière & Dépôts de surface),
3D HRDEM LiDAR trench/slope profiling, and canopy clearing height.
"""

import math
from typing import Any, Dict, List, Optional, Literal
from pydantic import BaseModel, Field, field_validator, model_validator

from ..services.elevation.geo_utils import calculate_bbox_area_meters, normalize_bbox

MAX_CONSTRAINTS_BBOX_AREA_M2 = 10_000_000.0  # 10 km² safety cap for open-data + DEM lookups


def _validate_wgs84_point(pt: List[float], label: str) -> List[float]:
    if not isinstance(pt, (list, tuple)) or len(pt) < 2:
        raise ValueError(f"{label} must be [lon, lat].")
    lon, lat = float(pt[0]), float(pt[1])
    if not (math.isfinite(lon) and math.isfinite(lat)):
        raise ValueError(f"{label} coordinates must be finite.")
    if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
        raise ValueError(f"{label} out of WGS84 range: [{lon}, {lat}].")
    return [lon, lat]


class SiteConstraintsRequest(BaseModel):
    bbox: List[float] = Field(
        ...,
        min_length=4,
        max_length=4,
        description="Site bounding box [minLon, minLat, maxLon, maxLat] in WGS84",
    )
    home_point: Optional[List[float]] = Field(
        default=None,
        min_length=2,
        max_length=2,
        description="Optional [lon, lat] coordinates of the Home / electrical tie-in point",
    )
    trench_waypoints: Optional[List[List[float]]] = Field(
        default=None,
        max_length=30,
        description="Optional ordered intermediate [lon, lat] waypoints along the trench trunk to Home",
    )
    panel_polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        max_length=50,
        description="Optional list of solar array polygon rings [[lon, lat], ...]",
    )
    clearing_polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        max_length=100,
        description="Optional list of remove_canopy polygon rings [[lon, lat], ...] for CHM height profiling",
    )
    already_cleared_polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        max_length=100,
        description="Optional list of already_cleared polygon rings [[lon, lat], ...] subtracted from clearing area, CHM profiling, and permits",
    )
    context_polygon: Optional[List[List[float]]] = Field(
        default=None,
        max_length=2000,
        description="Optional Shadow Box / property lot polygon ring [[lon, lat], ...]",
    )

    @field_validator("bbox")
    @classmethod
    def validate_bbox(cls, v: List[float]) -> List[float]:
        coords = [float(x) for x in v]
        if not all(math.isfinite(x) for x in coords):
            raise ValueError("bbox coordinates must be finite numbers.")
        w, s, e, n = normalize_bbox(coords[0], coords[1], coords[2], coords[3])
        if not (-180.0 <= w <= e <= 180.0 and -90.0 <= s <= n <= 90.0):
            raise ValueError("bbox coordinates out of WGS84 range.")
        area = calculate_bbox_area_meters(w, s, e, n)
        if area > MAX_CONSTRAINTS_BBOX_AREA_M2:
            raise ValueError(
                f"Site constraints bbox area ({area:,.0f} m²) exceeds maximum allowed ({MAX_CONSTRAINTS_BBOX_AREA_M2:,.0f} m²)."
            )
        return [w, s, e, n]

    @field_validator("home_point")
    @classmethod
    def validate_home_point(cls, v: Optional[List[float]]) -> Optional[List[float]]:
        if v is None:
            return None
        return _validate_wgs84_point(v, "home_point")

    @field_validator("trench_waypoints")
    @classmethod
    def validate_trench_waypoints(cls, v: Optional[List[List[float]]]) -> Optional[List[List[float]]]:
        if v is None:
            return None
        return [_validate_wgs84_point(pt, "trench_waypoint") for pt in v]

    @field_validator("context_polygon")
    @classmethod
    def validate_context_polygon(cls, v: Optional[List[List[float]]]) -> Optional[List[List[float]]]:
        if v is None:
            return None
        if len(v) < 3 or len(v) > 2000:
            raise ValueError("context_polygon must have between 3 and 2000 vertices.")
        return [_validate_wgs84_point(pt, "context_polygon vertex") for pt in v]

    @field_validator("panel_polygons", "clearing_polygons", "already_cleared_polygons")
    @classmethod
    def validate_polygon_list(cls, v: Optional[List[List[List[float]]]]) -> Optional[List[List[List[float]]]]:
        if v is None:
            return None
        validated: List[List[List[float]]] = []
        for ring in v:
            if not isinstance(ring, list) or len(ring) < 3 or len(ring) > 2000:
                raise ValueError("Each polygon must have between 3 and 2000 vertices.")
            validated.append([_validate_wgs84_point(pt, "polygon vertex") for pt in ring])
        return validated

    @model_validator(mode="after")
    def validate_combined_extent(self) -> "SiteConstraintsRequest":
        min_lon, min_lat, max_lon, max_lat = self.bbox
        if self.home_point:
            min_lon = min(min_lon, self.home_point[0])
            max_lon = max(max_lon, self.home_point[0])
            min_lat = min(min_lat, self.home_point[1])
            max_lat = max(max_lat, self.home_point[1])
        if self.trench_waypoints:
            for wp in self.trench_waypoints:
                min_lon = min(min_lon, wp[0])
                max_lon = max(max_lon, wp[0])
                min_lat = min(min_lat, wp[1])
                max_lat = max(max_lat, wp[1])
        combined_area = calculate_bbox_area_meters(min_lon, min_lat, max_lon, max_lat)
        if combined_area > MAX_CONSTRAINTS_BBOX_AREA_M2:
            raise ValueError(
                "Combined extent of site bbox and Home/trench waypoints exceeds 10 km² limit."
            )
        return self


class WetlandCheckResult(BaseModel):
    detected: bool = False
    direct_conflict: bool = False
    conflict_targets: List[str] = Field(default_factory=list)
    count: int = 0
    classes: List[str] = Field(default_factory=list)
    available: bool = True
    geojson: Optional[Dict[str, Any]] = None
    source: str = "MELCCFP Milieux humides potentiels (Données Québec)"


class HydrographyCheckResult(BaseModel):
    stream_detected: bool = False
    direct_conflict: bool = False
    conflict_targets: List[str] = Field(default_factory=list)
    count: int = 0
    perennial: bool = False
    available: bool = True
    geojson: Optional[Dict[str, Any]] = None
    source: str = "MRNF GRHQ Hydrographie haute résolution (Données Québec)"


class EcoforestryResult(BaseModel):
    available: bool = False
    deposit_code: Optional[str] = None
    deposit_description: Optional[str] = None
    trench_deposit_code: Optional[str] = None
    trench_deposit_description: Optional[str] = None
    cover_type: Optional[str] = None  # 'Hardwood (Feuillu)' | 'Conifer (Résineux)' | 'Mixed Forest (Mixte)'
    cover_code: Optional[Literal["hardwood", "conifer", "mixed"]] = None
    species_group: Optional[str] = None
    slope_class: Optional[str] = None
    drainage_class: Optional[str] = None
    source: str = "MRNF Carte écoforestière & Dépôts de surface (Données Québec)"


class GeologyZoneEstimate(BaseModel):
    zone: str
    bedrock_risk: Literal["high", "moderate", "low"]
    trench_bedrock_risk: Literal["high", "moderate", "low"] = "low"
    recommended_foundation: Literal["rock_anchors", "helical_piles", "concrete_piers"]
    snow_load_kpa: float
    note: str
    from_mrnf_deposit: bool = False


class TerrainProfile(BaseModel):
    dem_available: bool = False
    array_avg_slope_deg: float = 0.0
    array_max_slope_deg: float = 0.0
    clearing_avg_height_m: float = 0.0
    clearing_max_height_m: float = 0.0
    clearing_max_slope_pct: float = 0.0
    clearing_steep_area_pct: float = 0.0  # % of clearing pixels exceeding 30% grade (16.7 deg)


class CadastreResult(BaseModel):
    detected: bool = False
    available: bool = False
    lot_number: Optional[str] = None
    area_m2: float = 0.0
    perimeter_m: float = 0.0
    geojson: Optional[Dict[str, Any]] = None
    simplified_polygon: Optional[List[List[float]]] = None
    source: str = "MRNF Cadastre du Québec (allégé)"


class ClearingPermitProfile(BaseModel):
    lot_area_m2: float = 0.0
    lot_number: Optional[str] = None
    lot_source: str = "shadow_box"
    clearing_area_m2: float = 0.0
    clearing_pct_of_lot: float = 0.0
    exceeds_1ha_threshold: bool = False
    clearing_wetland_conflict: bool = False
    clearing_stream_conflict: bool = False
    clearing_buffer_overlap_m2: float = 0.0
    clearing_wetland_overlap_m2: float = 0.0
    clearing_stream_overlap_m2: float = 0.0
    panel_buffer_overlap_m2: float = 0.0
    riparian_conflict_geojson: Optional[Dict[str, Any]] = None
    clearing_max_slope_pct: float = 0.0
    clearing_steep_area_pct: float = 0.0
    min_panel_setback_m: Optional[float] = None
    min_clearing_setback_m: Optional[float] = None
    likely_mature_dbh: bool = False


class TrenchRunProfile(BaseModel):
    array_index: int
    horizontal_m: float
    length_3d_m: float
    elevation_delta_m: float = 0.0
    max_slope_deg: float = 0.0


class TrenchSummary(BaseModel):
    total_horizontal_m: float = 0.0
    total_length_3d_m: float = 0.0
    shared_trunk_horizontal_m: float = 0.0
    shared_trunk_length_3d_m: float = 0.0
    max_elevation_delta_m: float = 0.0
    max_slope_deg: float = 0.0
    shared_max_elevation_delta_m: float = 0.0
    shared_max_slope_deg: float = 0.0
    runs: List[TrenchRunProfile] = Field(default_factory=list)


class SiteConstraintsResponse(BaseModel):
    wetlands: WetlandCheckResult
    hydrography: HydrographyCheckResult
    ecoforestry: EcoforestryResult
    geology_estimate: GeologyZoneEstimate
    terrain: TerrainProfile
    trench: TrenchSummary
    cadastre: Optional[CadastreResult] = None
    permit_profile: Optional[ClearingPermitProfile] = None


class RoadEdgesRequest(BaseModel):
    context_polygon: List[List[float]] = Field(
        ...,
        min_length=3,
        max_length=2000,
        description="Shadow Border / property lot polygon ring [[lon, lat], ...]",
    )
    search_radius_m: float = Field(
        default=100.0,
        ge=10.0,
        le=500.0,
        description="Maximum search distance in meters from the property boundary",
    )

    @field_validator("context_polygon")
    @classmethod
    def validate_road_context_polygon(cls, v: List[List[float]]) -> List[List[float]]:
        if len(v) < 3 or len(v) > 2000:
            raise ValueError("context_polygon must have between 3 and 2000 vertices.")
        pts = [_validate_wgs84_point(pt, "context_polygon vertex") for pt in v]
        lons = [p[0] for p in pts]
        lats = [p[1] for p in pts]
        area = calculate_bbox_area_meters(min(lons), min(lats), max(lons), max(lats))
        if area > MAX_CONSTRAINTS_BBOX_AREA_M2:
            raise ValueError(
                f"Road detection polygon extent ({area:,.0f} m²) exceeds maximum allowed ({MAX_CONSTRAINTS_BBOX_AREA_M2:,.0f} m²)."
            )
        return pts


class DetectedRoadEdge(BaseModel):
    name: str = "Road"
    classification: Optional[str] = None
    distance_m: float = 0.0
    length_m: float = 0.0
    coords: List[List[float]] = Field(default_factory=list)
    nearest_edge_index: Optional[int] = None


class RoadEdgesResponse(BaseModel):
    detected: bool = False
    available: bool = True
    source: str = "MRNF RQRR — Référentiel québécois du réseau routier (Données Québec)"
    roads: List[DetectedRoadEdge] = Field(default_factory=list)
