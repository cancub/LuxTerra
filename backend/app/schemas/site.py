"""
Pydantic schemas for Quebec site constraints, open-data checks (wetlands, hydrography),
physiographic bedrock/snow-load estimation, and array-to-home trench profiling.
"""

from typing import List, Optional, Literal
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


class WetlandCheckResult(BaseModel):
    detected: bool = False
    count: int = 0
    classes: List[str] = Field(default_factory=list)
    available: bool = True
    source: str = "MELCCFP Milieux humides potentiels (Données Québec)"


class HydrographyCheckResult(BaseModel):
    stream_detected: bool = False
    count: int = 0
    perennial: bool = False
    available: bool = True
    source: str = "MRNF GRHQ Hydrographie haute résolution (Données Québec)"


class GeologyZoneEstimate(BaseModel):
    zone: str
    bedrock_risk: Literal["high", "moderate", "low"]
    recommended_foundation: Literal["rock_anchors", "helical_piles", "concrete_piers"]
    snow_load_kpa: float
    note: str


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
    runs: List[TrenchRunProfile] = Field(default_factory=list)


class SiteConstraintsResponse(BaseModel):
    wetlands: WetlandCheckResult
    hydrography: HydrographyCheckResult
    geology_estimate: GeologyZoneEstimate
    trench: TrenchSummary
