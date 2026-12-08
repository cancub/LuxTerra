"""
Pydantic schemas for Quebec site constraints, live open-data checks
(MELCCFP wetlands, MRNF GRHQ streams, MRNF Carte écoforestière & Dépôts de surface),
3D HRDEM LiDAR trench/slope profiling, and canopy clearing height.
"""

from typing import Any, Dict, List, Optional, Literal
from pydantic import BaseModel, Field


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
    panel_polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        description="Optional list of solar array polygon rings [[lon, lat], ...]",
    )
    clearing_polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        description="Optional list of remove_canopy polygon rings [[lon, lat], ...] for CHM height profiling",
    )


class WetlandCheckResult(BaseModel):
    detected: bool = False
    count: int = 0
    classes: List[str] = Field(default_factory=list)
    available: bool = True
    geojson: Optional[Dict[str, Any]] = None
    source: str = "MELCCFP Milieux humides potentiels (Données Québec)"


class HydrographyCheckResult(BaseModel):
    stream_detected: bool = False
    count: int = 0
    perennial: bool = False
    available: bool = True
    geojson: Optional[Dict[str, Any]] = None
    source: str = "MRNF GRHQ Hydrographie haute résolution (Données Québec)"


class EcoforestryResult(BaseModel):
    available: bool = False
    deposit_code: Optional[str] = None
    deposit_description: Optional[str] = None
    cover_type: Optional[str] = None  # 'Hardwood' | 'Conifer' | 'Mixed'
    species_group: Optional[str] = None
    slope_class: Optional[str] = None
    drainage_class: Optional[str] = None
    source: str = "MRNF Carte écoforestière & Dépôts de surface (Données Québec)"


class GeologyZoneEstimate(BaseModel):
    zone: str
    bedrock_risk: Literal["high", "moderate", "low"]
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
    runs: List[TrenchRunProfile] = Field(default_factory=list)


class SiteConstraintsResponse(BaseModel):
    wetlands: WetlandCheckResult
    hydrography: HydrographyCheckResult
    ecoforestry: EcoforestryResult
    geology_estimate: GeologyZoneEstimate
    terrain: TerrainProfile
    trench: TrenchSummary
