"""
Domain models and validation schemas for LuxTerra solar and occlusion simulation.
"""

from enum import Enum
import math
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field, model_validator

from ..config import config
from ..services.elevation.geo_utils import normalize_bbox, validate_patch_area


class DeploymentMode(str, Enum):
    ROOFTOP = "rooftop"
    GROUND_MOUNT = "ground_mount"


class GeoBoundingBox(BaseModel):
    """
    WGS84 bounding box with automatic coordinate normalization and 100,000 m² validation.
    """
    min_lon: float = Field(..., description="Western longitude")
    min_lat: float = Field(..., description="Southern latitude")
    max_lon: float = Field(..., description="Eastern longitude")
    max_lat: float = Field(..., description="Northern latitude")

    @model_validator(mode="before")
    @classmethod
    def normalize_and_validate(cls, data: Any) -> Any:
        if isinstance(data, dict):
            min_lon = data.get("min_lon")
            min_lat = data.get("min_lat")
            max_lon = data.get("max_lon")
            max_lat = data.get("max_lat")
            if all(v is not None for v in (min_lon, min_lat, max_lon, max_lat)):
                try:
                    f_min_lon = float(min_lon)
                    f_min_lat = float(min_lat)
                    f_max_lon = float(max_lon)
                    f_max_lat = float(max_lat)
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"Invalid bounding box coordinate: {exc}") from exc

                if not all(math.isfinite(v) for v in (f_min_lon, f_min_lat, f_max_lon, f_max_lat)):
                    raise ValueError("Bounding box coordinates must be finite numbers.")

                n_min_lon, n_min_lat, n_max_lon, n_max_lat = normalize_bbox(
                    f_min_lon, f_min_lat, f_max_lon, f_max_lat
                )
                if not (-180.0 <= n_min_lon <= n_max_lon <= 180.0 and -90.0 <= n_min_lat <= n_max_lat <= 90.0):
                    raise ValueError("Bounding box coordinates out of WGS84 range.")
                data["min_lon"] = n_min_lon
                data["min_lat"] = n_min_lat
                data["max_lon"] = n_max_lon
                data["max_lat"] = n_max_lat

                is_valid, area, msg = validate_patch_area(n_min_lon, n_min_lat, n_max_lon, n_max_lat, max_area_m2=config.max_patch_area_m2)
                if not is_valid:
                    raise ValueError(msg)
        return data

    @property
    def as_tuple(self):
        return (self.min_lon, self.min_lat, self.max_lon, self.max_lat)


class SolarAngles(BaseModel):
    """
    Solar position and tilt geometry angles in degrees.
    """
    azimuth_deg: float = Field(..., description="Solar azimuth in degrees (180° = True South)")
    elevation_deg: float = Field(..., description="Solar elevation angle above horizon in degrees")
    zenith_deg: float = Field(..., description="Solar zenith angle from vertical in degrees")
    optimal_tilt_deg: float = Field(..., description="Fixed seasonal optimal panel tilt matching solar noon zenith")
    incident_angle_deg: float = Field(..., description="Angle between panel normal and solar ray")


class IrradianceComponents(BaseModel):
    """
    Atmospheric solar radiation components in W/m².
    """
    dni_w_m2: float = Field(..., description="Direct Normal Irradiance")
    dhi_w_m2: float = Field(..., description="Diffuse Horizontal Irradiance")
    poa_direct_w_m2: float = Field(..., description="Plane-of-array unshaded direct beam irradiance")
    poa_diffuse_w_m2: float = Field(..., description="Plane-of-array diffuse sky irradiance")
    poa_global_w_m2: float = Field(..., description="Total unshaded global plane-of-array irradiance")


class PVConfig(BaseModel):
    """
    Configuration parameters for PV system performance and ground coverage.
    """
    deployment_mode: DeploymentMode = Field(default=DeploymentMode.GROUND_MOUNT)
    module_efficiency: float = Field(default=0.20, ge=0.05, le=0.40, description="Module efficiency (default: 20%)")
    system_derate: float = Field(default=0.80, ge=0.40, le=1.00, description="System performance ratio derate (default: 80%)")
    gcr: Optional[float] = Field(default=None, ge=0.10, le=1.00, description="Ground Coverage Ratio override")

    @property
    def effective_gcr(self) -> float:
        """Returns explicitly set GCR or defaults based on deployment mode."""
        if self.gcr is not None:
            return self.gcr
        return 1.0 if self.deployment_mode == DeploymentMode.ROOFTOP else 0.45


class PVTableGeometry(BaseModel):
    """
    3D geometric bounding box and orientation for a single solar panel table rack.
    """
    table_id: int
    row_index: int
    panel_count: int
    corners_wgs84: List[List[float]] = Field(..., description="[SW, SE, NE, NW] corners in [lon, lat]")
    center_wgs84: List[float] = Field(..., description="[center_lon, center_lat]")
    azimuth_deg: float = Field(default=180.0, description="Racking face azimuth in degrees (180° = True South)")
    tilt_deg: float = Field(..., description="Panel tilt from horizontal in degrees")
    stand_height_m: float = Field(default=1.0, description="Ground clearance of bottom edge in meters")
    slant_height_m: float = Field(default=4.56, description="Total slant length along panel slope in meters")
    width_m: float = Field(..., description="East-West table width in meters")
    depth_m: float = Field(..., description="North-South ground footprint depth in meters")
    module_svf: Optional[List[float]] = Field(
        default=None,
        description="Effective local 3D Sky View Factor (0..1) for each module [col0_bot, col0_top, ...]"
    )


class CloudOptimalTiltEntry(BaseModel):
    """
    Optimal per-row panel tilt schedule at a specific cloud cover fraction (0.0..1.0).
    """
    cloud_cover: float = Field(..., ge=0.0, le=1.0, description="Cloud cover checkpoint in [0, 1]")
    row_tilts: Dict[int, float] = Field(default_factory=dict, description="Optimal tilt angle (deg) keyed by row_index")
    avg_tilt_deg: float = Field(..., description="Panel-weighted mean optimal tilt angle in degrees")
    diffuse_gain_factor: float = Field(
        default=1.0,
        description="Relative diffuse sky-view capture gain at these tilts vs 0% clear-sky tilts"
    )


class PVLayoutResult(BaseModel):
    """
    Maximal distribution layout of standard solar panels within target boundary.
    """
    total_panels: int = Field(..., description="Total number of solar panels placed")
    total_tables: int = Field(..., description="Total number of racking tables placed")
    installed_dc_kw: float = Field(..., description="Installed DC peak capacity in kWp")
    module_wattage_w: float = Field(default=550.0, description="Rated nameplate wattage per module in Watts")
    module_width_m: float = Field(default=1.134, description="Module width in meters")
    module_length_m: float = Field(default=2.278, description="Module length in meters")
    row_pitch_m: float = Field(..., description="Inter-row spacing in meters (front-edge to front-edge)")
    inter_row_gap_m: float = Field(..., description="Free ground clearance gap between rows in meters")
    physical_gcr: float = Field(..., description="Actual Ground Coverage Ratio (total panel area / site area)")
    tables: List[PVTableGeometry] = Field(default_factory=list, description="List of individual table geometries")
    cloud_optimal_tilts: Optional[List[CloudOptimalTiltEntry]] = Field(
        default=None,
        description="Precomputed optimal row tilt schedule across cloud cover checkpoints 0.0..1.0"
    )

