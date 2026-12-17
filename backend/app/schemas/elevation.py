"""
Pydantic schemas for elevation metadata and location presets.
"""

from typing import List, Optional
from pydantic import BaseModel, Field


class LocationPreset(BaseModel):
    """
    Metadata for preloaded benchmark/test locations in Quebec.
    """
    id: str
    name: str
    center_lon: float
    center_lat: float
    bbox: List[float] = Field(..., description="[min_lon, min_lat, max_lon, max_lat]")
    utm_crs: str
    elevation_base_m: float
    description: str
    is_cached: bool


class ElevationLocationsResponse(BaseModel):
    """
    Response schema for GET /api/elevation/locations.
    """
    locations: List[LocationPreset]


class ElevationTileInfo(BaseModel):
    """
    Metadata for locally cached DTM GeoTIFF tiles.
    """
    filename: str
    path: Optional[str] = None
    crs: str
    width: int
    height: int
    resolution: List[float]
    bounds_native: List[float]
    bounds_wgs84: List[float]
    nodata: Optional[float]
    filesize_bytes: int


class ElevationManifestResponse(BaseModel):
    """
    Response schema for GET /api/elevation/manifest.
    """
    tiles: List[ElevationTileInfo]


class ElevationStatusResponse(BaseModel):
    """
    Response schema for GET /api/elevation/status.
    """
    status: str = "ready"
    cached_tile_count: int
    locations: List[LocationPreset]
    tiles: List[ElevationTileInfo]


class CanopyObjectSelectRequest(BaseModel):
    """
    Request payload for clicking/tapping a distinct canopy or building object in DSM-DTM.
    """
    lon: float = Field(..., ge=-180.0, le=180.0)
    lat: float = Field(..., ge=-90.0, le=90.0)
    max_radius_m: float = Field(45.0, ge=5.0, le=150.0)
    min_height_m: float = Field(1.5, ge=0.3, le=20.0)
    aggressiveness: float = Field(0.5, ge=0.0, le=1.0)
    expand_px: int = Field(0, ge=0, le=15)


class CanopyObjectSelectResponse(BaseModel):
    """
    Extracted polygon boundary for a selected canopy/building object.
    """
    found: bool
    polygon: Optional[List[List[float]]] = Field(None, description="Closed or open ring of [lon, lat] vertices")
    bbox: Optional[List[float]] = Field(None, description="[min_lon, min_lat, max_lon, max_lat]")
    area_m2: float = 0.0
    max_height_m: float = 0.0
    mean_height_m: float = 0.0
    reason: Optional[str] = None


class RoofPlane(BaseModel):
    """Fitted planar roof facet z = a*x + b*y + c (meters above base DTM, x/y meters from centroid)."""
    a: float
    b: float
    c: float
    rmse_m: float
    inlier_ratio: float
    pixel_count: int
    side: int = 0


class RoofAnalyzeRequest(BaseModel):
    """Request payload for LiDAR roof smoothness/planarity analysis of a selected footprint."""
    polygon: List[List[float]] = Field(
        ...,
        min_length=3,
        max_length=2000,
        description="Closed or open ring of [lon, lat] vertices"
    )
    ridge_line: Optional[List[List[float]]] = Field(
        None,
        min_length=2,
        max_length=20,
        description="Optional user-drawn ridge polyline [[lon, lat], ...] for per-facet fitting"
    )


class RoofAnalyzeResponse(BaseModel):
    """LiDAR roof smoothness verdict and fitted plane diagnostics."""
    verdict: str = Field(..., description="'likely_roof' | 'uncertain' | 'likely_trees' | 'insufficient_data'")
    model_type: str = Field(..., description="'single_plane' | 'gable_auto' | 'ridge_guided' | 'none'")
    rmse_m: float = 0.0
    inlier_ratio: float = 0.0
    roughness_m: float = 0.0
    normal_dispersion: float = 0.0
    median_height_m: float = 0.0
    p90_height_m: float = 0.0
    max_height_m: float = 0.0
    estimated_eave_m: float = 0.0
    estimated_ridge_m: float = 0.0
    pixel_count: int = 0
    centroid_lon: float = 0.0
    centroid_lat: float = 0.0
    auto_ridge_azimuth_deg: Optional[float] = None
    planes: List[RoofPlane] = Field(default_factory=list)
    summary: str = ""
