"""
Pydantic schemas for the simulation request and response payloads.
"""

import math
from typing import Any, List, Literal, Optional
from datetime import date
from pydantic import BaseModel, Field, field_validator, model_validator

from ..config import config
from .domain import GeoBoundingBox, DeploymentMode, PVLayoutResult
from ..services.elevation.geo_utils import calculate_bbox_area_meters, calculate_polygon_area_meters, normalize_bbox


class BuildingSpec(BaseModel):
    """3D parametric or custom-mesh specification for a building override."""
    mode: Literal["from_canopy", "simulated", "custom_mesh"] = Field(
        default="simulated",
        description="'from_canopy' uses LiDAR DSM height; 'simulated' rasterizes a parametric 3D roof; 'custom_mesh' rasterizes user/model-provided 3D roof vertices",
    )
    storeys: float = Field(default=2.0, ge=0.5, le=10.0, description="Number of storeys (e.g. 1, 1.5, 2, 2.5, 3)")
    eave_height_m: float = Field(default=6.0, ge=1.0, le=35.0, description="Wall/eave height above ground in meters")
    roof_type: Literal["flat", "shed", "gable", "hip", "gambrel", "a_frame"] = Field(
        default="gable", description="Parametric roof shape preset"
    )
    roof_pitch_deg: float = Field(default=30.0, ge=0.0, le=65.0, description="Roof slope pitch in degrees")
    ridge_azimuth_deg: float = Field(
        default=0.0, ge=0.0, le=360.0, description="Orientation of the roof ridge line in degrees clockwise from North"
    )
    ridge_line: Optional[List[List[float]]] = Field(
        default=None, max_length=20, description="Optional user-drawn ridge polyline [[lon, lat], ...] for scanned roof fitting"
    )
    use_denoised_roof: bool = Field(
        default=False, description="When mode='from_canopy', bake clean fitted LiDAR roof planes instead of raw DSM"
    )
    # Custom 3D roof mesh fields (used when mode == 'custom_mesh')
    mesh_vertices: Optional[List[List[float]]] = Field(
        default=None, max_length=2000, description="Local 3D roof vertices [[x_m, y_m, z_m], ...] in meters"
    )
    mesh_faces: Optional[List[List[int]]] = Field(
        default=None, max_length=4000, description="Triangle vertex index triples [[i, j, k], ...]"
    )
    mesh_hull_indices: Optional[List[int]] = Field(
        default=None, max_length=500, description="Ordered 2D outer hull vertex indices for footprint & walls"
    )
    anchor_lng_lat: Optional[List[float]] = Field(
        default=None, min_length=2, max_length=2, description="WGS84 [lon, lat] placement anchor for custom_mesh"
    )
    rotation_deg: float = Field(
        default=0.0, ge=-360.0, le=360.0, description="Clockwise rotation of custom_mesh in degrees"
    )
    scale: float = Field(
        default=1.0, ge=0.1, le=10.0, description="Scale multiplier for custom_mesh footprint (and height if scale_z is True)"
    )
    scale_z: bool = Field(
        default=True, description="True = uniform XYZ scaling; False = XY-footprint-only scaling preserving Z heights"
    )
    eave_offset_m: float = Field(
        default=0.0, ge=-20.0, le=30.0, description="Optional vertical Z offset in meters for custom_mesh"
    )
    name: Optional[str] = Field(
        default=None, max_length=120, description="Optional human-readable label for the building"
    )

    @field_validator("ridge_line")
    @classmethod
    def validate_ridge_line(cls, v: Optional[List[List[float]]]) -> Optional[List[List[float]]]:
        if v is None:
            return None
        if len(v) < 2:
            raise ValueError("ridge_line must have at least 2 vertices.")
        cleaned: List[List[float]] = []
        for pt in v:
            if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                raise ValueError("Each ridge_line vertex must be [lon, lat].")
            lon, lat = float(pt[0]), float(pt[1])
            if not (math.isfinite(lon) and math.isfinite(lat)):
                raise ValueError("ridge_line coordinates must be finite numbers.")
            if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                raise ValueError("ridge_line coordinate out of WGS84 range.")
            cleaned.append([lon, lat])
        return cleaned


class ShadeOverride(BaseModel):
    """Spatial override (polygon or legacy circle) to reclassify canopy as opaque geology, pre-cleared land, new tree clearing, or a 3D building."""
    type: Literal["to_geology", "already_cleared", "remove_canopy", "building"] = Field(
        ..., description="Override action: 'to_geology', 'already_cleared', 'remove_canopy', or 'building'"
    )
    polygon: Optional[List[List[float]]] = Field(
        default=None, description="Override polygon vertices [[lon, lat], ...] in WGS84"
    )
    center: Optional[List[float]] = Field(
        default=None, min_length=2, max_length=2, description="Legacy [lon, lat] circle center in WGS84"
    )
    radius_m: Optional[float] = Field(
        default=None, gt=0.0, le=5000.0, description="Legacy circle radius in meters"
    )
    building: Optional[BuildingSpec] = Field(
        default=None, description="Optional 3D building specification when type == 'building'"
    )

    @model_validator(mode="after")
    def check_geometry(self):
        if self.polygon is not None:
            if len(self.polygon) < 3 or len(self.polygon) > 2000:
                raise ValueError("ShadeOverride polygon must have between 3 and 2000 vertices")
            for pt in self.polygon:
                if len(pt) < 2:
                    raise ValueError("Each ShadeOverride polygon vertex must have [lon, lat]")
                lon, lat = float(pt[0]), float(pt[1])
                if not (math.isfinite(lon) and math.isfinite(lat)) or not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                    raise ValueError(f"ShadeOverride polygon coordinate out of WGS84 range: [{lon}, {lat}]")
            return self
        if self.center is not None and self.radius_m is not None:
            lon, lat = float(self.center[0]), float(self.center[1])
            if not (math.isfinite(lon) and math.isfinite(lat)) or not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                raise ValueError(f"ShadeOverride center out of WGS84 range: [{lon}, {lat}]")
            return self
        raise ValueError("ShadeOverride requires either 'polygon' or both 'center' and 'radius_m'")


class SimulateRequest(BaseModel):
    """
    Request payload for POST /api/simulate.
    Supports both axis-aligned bounding boxes and arbitrary oblong/irregular polygons.
    """
    bbox: GeoBoundingBox = Field(..., description="Target patch bounding box in WGS84")
    polygon: Optional[List[List[float]]] = Field(
        default=None,
        max_length=2000,
        description="Optional closed polygon coordinates [[lon, lat], ...] defining exact oblong/irregular boundary within bbox"
    )
    polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        max_length=50,
        description="Optional list of closed polygon coordinates [[[lon, lat], ...], ...] defining multiple solar panel areas within bbox"
    )
    context_bbox: Optional[GeoBoundingBox] = Field(
        default=None,
        description="Optional wider visual context bounding box enclosing the solar array for shadow visualization"
    )
    context_polygon: Optional[List[List[float]]] = Field(
        default=None,
        max_length=2000,
        description="Optional closed polygon coordinates [[lon, lat], ...] defining the visual Shadow Box shape"
    )
    date: str = Field(..., description="Simulation date in YYYY-MM-DD format (e.g. 2026-06-21)")
    time_step_minutes: int = Field(default=1, ge=1, le=60, description="Interval in minutes between frames")
    deployment_mode: DeploymentMode = Field(default=DeploymentMode.GROUND_MOUNT, description="ground_mount (45% GCR) or rooftop (100% GCR)")
    module_efficiency: Optional[float] = Field(default=None, ge=0.05, le=0.40, description="Solar module efficiency override (e.g. 0.20)")
    system_derate: Optional[float] = Field(default=None, ge=0.40, le=1.00, description="System performance ratio derate override (e.g. 0.80)")
    gcr: Optional[float] = Field(default=None, ge=0.10, le=1.00, description="Ground Coverage Ratio override (0.1 to 1.0)")
    buffer_meters: float = Field(default=1000.0, ge=100.0, le=2000.0, description="Outward shadow search perimeter buffer")
    resolution_m: float = Field(default=1.0, ge=0.5, le=10.0, description="Simulation grid resolution in meters")
    include_tree_canopy: bool = Field(default=True, description="Enable vegetative tree canopy and structure ray-marching")
    canopy_mode: Literal["seasonal", "leaf_on", "leaf_off", "bare_terrain"] = Field(
        default="seasonal", description="Canopy phenology mode: 'seasonal', 'leaf_on', 'leaf_off', 'bare_terrain'"
    )
    cloud_cover: float = Field(
        default=0.0, ge=0.0, le=1.0, description="Cloud cover fraction (0.0 = clear sky, 1.0 = heavy overcast/storm)"
    )
    shade_overrides: List[ShadeOverride] = Field(
        default_factory=list,
        max_length=100,
        description="Optional polygon (or legacy circular) overrides to reclassify canopy as geology or remove canopy"
    )

    @model_validator(mode="before")
    @classmethod
    def allow_enclosing_bbox_for_polygon(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data

        def _normalize_unbounded_bbox(raw_bbox: Any) -> Optional[GeoBoundingBox]:
            if not isinstance(raw_bbox, dict) or not all(
                k in raw_bbox and raw_bbox[k] is not None
                for k in ("min_lon", "min_lat", "max_lon", "max_lat")
            ):
                return None
            try:
                f_w = float(raw_bbox["min_lon"])
                f_s = float(raw_bbox["min_lat"])
                f_e = float(raw_bbox["max_lon"])
                f_n = float(raw_bbox["max_lat"])
            except (TypeError, ValueError) as exc:
                raise ValueError(f"Invalid bounding box coordinate: {exc}") from exc

            if not all(math.isfinite(v) for v in (f_w, f_s, f_e, f_n)):
                raise ValueError("Bounding box coordinates must be finite numbers.")

            n_w, n_s, n_e, n_n = normalize_bbox(f_w, f_s, f_e, f_n)
            if not (-180.0 <= n_w <= n_e <= 180.0 and -90.0 <= n_s <= n_n <= 90.0):
                raise ValueError("Bounding box coordinates out of WGS84 range.")

            return GeoBoundingBox.model_construct(
                min_lon=n_w, min_lat=n_s, max_lon=n_e, max_lat=n_n
            )

        has_poly = (
            (isinstance(data.get("polygon"), list) and len(data["polygon"]) >= 3)
            or (isinstance(data.get("polygons"), list) and any(isinstance(p, list) and len(p) >= 3 for p in data["polygons"]))
        )
        norm_bbox = _normalize_unbounded_bbox(data.get("bbox")) if has_poly else None
        norm_ctx_bbox = _normalize_unbounded_bbox(data.get("context_bbox"))

        if norm_bbox is not None or norm_ctx_bbox is not None:
            data = dict(data)
            if norm_bbox is not None:
                data["bbox"] = norm_bbox
            if norm_ctx_bbox is not None:
                data["context_bbox"] = norm_ctx_bbox
        return data

    @field_validator("polygon", "context_polygon")
    @classmethod
    def validate_polygon_coords(cls, v: Optional[List[List[float]]]) -> Optional[List[List[float]]]:
        if v is None:
            return v
        for pt in v:
            if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                raise ValueError("Each polygon vertex must be [lon, lat].")
            lon, lat = float(pt[0]), float(pt[1])
            if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                raise ValueError(f"Polygon coordinate out of WGS84 range: [{lon}, {lat}].")
        return v

    @field_validator("polygons")
    @classmethod
    def validate_polygons_coords(cls, v: Optional[List[List[List[float]]]]) -> Optional[List[List[List[float]]]]:
        if v is None:
            return v
        for ring in v:
            if not isinstance(ring, (list, tuple)):
                raise ValueError("Each entry in polygons must be a list of [lon, lat] vertices.")
            if len(ring) < 3 or len(ring) > 2000:
                raise ValueError("Each polygon in polygons must have between 3 and 2000 vertices.")
            cls.validate_polygon_coords(list(ring))
        return v

    @field_validator("date")
    @classmethod
    def validate_date(cls, v: str) -> str:
        try:
            date.fromisoformat(v)
            return v
        except ValueError:
            raise ValueError(f"Invalid date format '{v}'. Expected YYYY-MM-DD.")

    @model_validator(mode="after")
    def validate_simulation_area(self) -> "SimulateRequest":
        max_area = config.max_patch_area_m2
        max_context_area = config.max_context_area_m2

        if self.context_polygon and len(self.context_polygon) > 0:
            if len(self.context_polygon) < 3:
                raise ValueError("Shadow Box polygon must have at least 3 vertices.")
            cp_area = calculate_polygon_area_meters(self.context_polygon)
            if cp_area <= 0.1:
                raise ValueError("Shadow Box polygon has zero or degenerate area.")
            if cp_area > max_context_area:
                raise ValueError(
                    f"Shadow Box polygon area ({cp_area:,.1f} m²) exceeds the maximum allowable limit of {max_context_area:,.0f} m²."
                )

        # If context_bbox is provided, it forms the outer visualization boundary
        if self.context_bbox:
            c_area = calculate_bbox_area_meters(
                self.context_bbox.min_lon,
                self.context_bbox.min_lat,
                self.context_bbox.max_lon,
                self.context_bbox.max_lat
            )
            bbox_limit = max_context_area * 4.0 if (self.context_polygon and len(self.context_polygon) >= 3) else max_context_area
            if c_area > bbox_limit:
                raise ValueError(
                    f"Visual context area ({c_area:,.1f} m²) exceeds the maximum allowable limit of {bbox_limit:,.0f} m²."
                )
            # Enclosure check: context_bbox must fully enclose bbox
            eps = 1e-6
            if (self.context_bbox.min_lon > self.bbox.min_lon + eps or
                self.context_bbox.min_lat > self.bbox.min_lat + eps or
                self.context_bbox.max_lon < self.bbox.max_lon - eps or
                self.context_bbox.max_lat < self.bbox.max_lat - eps):
                raise ValueError(
                    "Visual context boundary must fully enclose the solar array boundary."
                )

        active_polygons = (
            [p for p in self.polygons if p and len(p) > 0]
            if self.polygons and len(self.polygons) > 0
            else ([self.polygon] if self.polygon and len(self.polygon) > 0 else [])
        )

        if active_polygons:
            total_poly_area = 0.0
            for poly in active_polygons:
                if len(poly) < 3:
                    raise ValueError("Selected polygon must have at least 3 vertices.")
                p_area = calculate_polygon_area_meters(poly)
                if p_area <= 0.1:
                    raise ValueError("Selected polygon has zero or degenerate area.")
                total_poly_area += p_area
            if total_poly_area > max_area:
                raise ValueError(
                    f"Selected polygon area ({total_poly_area:,.1f} m²) exceeds the maximum allowable limit of {max_area:,.0f} m²."
                )
            bbox_area = calculate_bbox_area_meters(
                self.bbox.min_lon, self.bbox.min_lat, self.bbox.max_lon, self.bbox.max_lat
            )
            enclosing_limit = max_context_area * 4.0 if len(active_polygons) > 1 else max_area * 4.0
            if bbox_area > enclosing_limit:
                raise ValueError(
                    f"Enclosing bounding box area ({bbox_area:,.1f} m²) is disproportionately large for the selected polygon."
                )
            eff_area = self.context_bbox and calculate_bbox_area_meters(
                self.context_bbox.min_lon, self.context_bbox.min_lat, self.context_bbox.max_lon, self.context_bbox.max_lat
            ) or bbox_area
        else:
            bbox = self.bbox
            area = calculate_bbox_area_meters(bbox.min_lon, bbox.min_lat, bbox.max_lon, bbox.max_lat)
            if area > max_area:
                raise ValueError(
                    f"Selected area ({area:,.1f} m²) exceeds the maximum allowable limit of {max_area:,.0f} m²."
                )
            eff_area = (
                calculate_bbox_area_meters(
                    self.context_bbox.min_lon, self.context_bbox.min_lat, self.context_bbox.max_lon, self.context_bbox.max_lat
                )
                if self.context_bbox
                else area
            )

        est_pixels = eff_area / (self.resolution_m ** 2)
        est_frames = 1440.0 / self.time_step_minutes
        if est_pixels * est_frames > 650_000_000:
            raise ValueError(
                "Requested resolution and time step exceed the compute budget. Increase resolution_m or time_step_minutes."
            )
        return self


class SimulateMetadata(BaseModel):
    """
    Spatial and simulation context metadata.
    """
    patch_width_m: float
    patch_height_m: float
    patch_area_m2: float
    patch_bounds_wgs84: List[float] = Field(..., description="[min_lon, min_lat, max_lon, max_lat] for map canvas projection")
    grid_rows: int
    grid_cols: int
    median_elevation_m: float
    crs: str
    tile_source: str
    dsm_tile_source: Optional[str] = None
    has_canopy_data: bool = False
    include_tree_canopy: bool = True
    canopy_mode: str = "seasonal"
    canopy_transmittance: float = Field(default=0.15, description="Fractional direct beam canopy transmittance")
    cloud_cover: float = Field(default=0.0, description="Cloud cover fraction applied to simulation (0..1)")
    date: str
    time_step_minutes: int
    buffer_meters: float
    resolution_m: float
    deployment_mode: str
    effective_gcr: float
    module_efficiency: float
    system_derate: float
    optimal_tilt_deg: Optional[float] = Field(default=None, description="Computed fixed seasonal optimal panel tilt in degrees")
    avg_sky_view_factor: float = Field(default=1.0, description="Mean local 3D Sky View Factor (0..1) across array")


class DailySummary(BaseModel):
    """
    Aggregated energy metrics across the full 24-hour cycle.
    """
    total_daily_kwh: float = Field(..., description="Total cumulative usable AC electrical energy in kWh")
    unshaded_daily_kwh: float = Field(default=0.0, description="Total clear-sky unshaded electrical energy in kWh")
    canopy_loss_kwh: float = Field(default=0.0, description="Total cumulative energy lost to tree canopy shading in kWh")
    canopy_loss_pct: float = Field(default=0.0, description="Percentage of potential energy lost to tree canopy")
    self_shading_loss_kwh: float = Field(default=0.0, description="Total cumulative energy lost to inter-row panel self-shading in kWh")
    self_shading_loss_pct: float = Field(default=0.0, description="Percentage of potential energy lost to panel self-shading")
    peak_power_kw: float = Field(..., description="Maximum instantaneous power achieved in kW")
    unshaded_peak_kw: float = Field(default=0.0, description="Maximum potential instantaneous power achieved in kW")
    peak_time: Optional[str] = Field(None, description="Timestamp of peak generation")
    sunrise_time: Optional[str] = Field(None, description="Sunrise timestamp")
    sunset_time: Optional[str] = Field(None, description="Sunset timestamp")
    daylight_hours: float = Field(..., description="Total hours of daylight")
    avg_shaded_pct: float = Field(..., description="Average percentage of patch shaded during daylight")
    avg_canopy_shaded_pct: float = Field(default=0.0, description="Average percentage of patch shaded by canopy during daylight")
    avg_sky_view_factor: float = Field(default=1.0, description="Mean local 3D Sky View Factor (0..1) across array")
    optimal_tilt_deg: Optional[float] = Field(default=None, description="Computed fixed seasonal optimal panel tilt in degrees")
    total_panels: Optional[int] = Field(default=None, description="Total discrete solar panels in layout")
    installed_dc_kw: Optional[float] = Field(default=None, description="Total installed DC peak capacity in kWp")


class TimestepMetric(BaseModel):
    """
    Simulation metrics for a single time frame.
    """
    timestamp: str = Field(..., description="ISO 8601 timestamp")
    solar_azimuth_deg: float
    solar_elevation_deg: float
    power_kw: float
    unshaded_power_kw: float = Field(default=0.0, description="Clear-sky unshaded power in kW without terrain or canopy shadows")
    incident_power_kw: float = Field(default=0.0, description="Clear-sky direct beam potential on panels in kW")
    diffuse_power_kw: float = Field(default=0.0, description="Diffuse sky radiation reaching panels in kW")
    dni_w_m2: float = Field(default=0.0, description="Direct normal irradiance (W/m²) at this timestep")
    dhi_w_m2: float = Field(default=0.0, description="Diffuse horizontal irradiance (W/m²) at this timestep")
    canopy_loss_kw: float = Field(default=0.0, description="Power lost specifically to vegetative tree canopy shade in kW")
    geological_loss_kw: float = Field(default=0.0, description="Power lost specifically to geological/terrain shadows in kW")
    self_shading_loss_kw: float = Field(default=0.0, description="Power lost specifically to panel-to-panel self-shading in kW")
    percent_shaded: float
    canopy_shaded_pct: float = Field(default=0.0, description="Percentage of patch shaded by tree canopy")
    is_daylight: bool
    mask_index: Optional[int] = Field(None, description="Index in masks list if daylight, null if night")
    optimal_tilt_deg: Optional[float] = Field(default=None, description="Computed fixed seasonal optimal panel tilt in degrees")
    is_diffuse_only: bool = Field(default=False, description="True if sun is up but panel direct beam is 0, so power is pure diffuse")


class SolarPotentialSummary(BaseModel):
    """
    Spatial daily solar potential map across the Shadow Box (0..100 scale, 255 = outside context polygon).
    """
    potential_u8_b64: str = Field(..., description="Base64 uint8 (0..100, 255=outside) daily combined solar potential grid")
    direct_ratio_u8_b64: str = Field(..., description="Base64 uint8 (0..100, 255=outside) daily direct horizontal beam transmittance ratio grid")
    diffuse_svf_u8_b64: str = Field(..., description="Base64 uint8 (0..100, 255=outside) local 3D Sky View Factor percentage grid")
    clear_sky_direct_wh_m2: float = Field(..., description="Daily unobstructed clear-sky horizontal direct irradiance (Wh/m²)")
    clear_sky_diffuse_wh_m2: float = Field(..., description="Daily unobstructed clear-sky horizontal diffuse irradiance (Wh/m²)")


class SimulateResponse(BaseModel):
    """
    Complete response payload for full-day simulation.
    """
    metadata: SimulateMetadata
    daily_summary: DailySummary
    timeseries: List[TimestepMetric]
    mask_encoding: str = Field(default="bitmask_base64", description="Encoding format for 2D shadow masks")
    masks: List[str] = Field(default_factory=list, description="Base64 encoded bit-packed binary masks for daytime frames (terrain)")
    canopy_masks: List[str] = Field(default_factory=list, description="Base64 encoded bit-packed binary masks for daytime frames (canopy)")
    visual_masks: Optional[List[str]] = Field(default=None, description="Optional top-of-canopy terrain shadow masks for top-down map rendering")
    visual_canopy_masks: Optional[List[str]] = Field(default=None, description="Optional top-of-canopy canopy shadow masks for top-down map rendering")
    canopy_shade_levels: Optional[List[str]] = Field(default=None, description="Base64 encoded uint8 stepped canopy shade levels (0=sun, 1..6=green gradient, 7=max shade)")
    ground_canopy_shade_levels: Optional[List[str]] = Field(default=None, description="Base64 encoded uint8 ground-level stepped canopy shade levels for street map mode")
    canopy_transmittance: float = Field(default=0.15, description="Fractional direct beam canopy transmittance")
    layout: Optional[PVLayoutResult] = Field(default=None, description="Maximal solar panel distribution layout")
    night_mask: Optional[str] = Field(default=None, description="Base64 bitmask for nighttime frames (shaded inside shape, transparent outside)")
    night_canopy_mask: Optional[str] = Field(default=None, description="Base64 bitmask for nighttime frames for canopy layer")
    chm_base64: Optional[str] = Field(default=None, description="Base64 encoded uint8 Canopy Height Model array in 0.5m units for the patch")
    geology_u8_b64: Optional[str] = Field(
        default=None,
        description="Base64 encoded uint8 geology/bare-earth shaded relief grid (0..254, 255=outside Shadow Box)"
    )
    solar_potential: Optional[SolarPotentialSummary] = Field(
        default=None,
        description="Spatial daily solar potential heatmap (0..100) across the Shadow Box when context_bbox is active"
    )


class AnnualSimulateRequest(BaseModel):
    """
    Request payload for POST /api/simulate/annual.
    Simulates 12 monthly representative days (15th of each month) using actual HRDEM LiDAR
    terrain, canopy, seasonal phenology, row self-shading, and Quebec climatology cloud + snow derates.
    """
    bbox: GeoBoundingBox = Field(..., description="Solar array bounding box in WGS84")
    polygon: Optional[List[List[float]]] = Field(
        default=None,
        max_length=2000,
        description="Optional closed polygon coordinates [[lon, lat], ...]"
    )
    polygons: Optional[List[List[List[float]]]] = Field(
        default=None,
        max_length=50,
        description="Optional list of closed polygon coordinates [[[lon, lat], ...], ...]"
    )
    year: int = Field(default=2026, ge=2000, le=2100, description="Reference year for 12-month simulation")
    time_step_minutes: int = Field(default=20, ge=5, le=60, description="Interval in minutes per representative day")
    deployment_mode: DeploymentMode = Field(default=DeploymentMode.GROUND_MOUNT)
    module_efficiency: Optional[float] = Field(default=None, ge=0.05, le=0.40)
    system_derate: Optional[float] = Field(default=None, ge=0.40, le=1.00)
    gcr: Optional[float] = Field(default=None, ge=0.10, le=1.00)
    buffer_meters: float = Field(default=1000.0, ge=100.0, le=2000.0)
    resolution_m: float = Field(default=1.0, ge=0.5, le=10.0)
    include_tree_canopy: bool = Field(default=True)
    canopy_mode: Literal["seasonal", "leaf_on", "leaf_off", "bare_terrain"] = Field(default="seasonal")
    shade_overrides: List[ShadeOverride] = Field(default_factory=list, max_length=100)
    tilt_strategy: Literal["fixed_annual", "seasonal_monthly"] = Field(
        default="fixed_annual",
        description="'fixed_annual' uses fixed Quebec optimal annual tilt; 'seasonal_monthly' adjusts tilt monthly."
    )
    snow_loss_mode: Literal["natural", "cleared"] = Field(
        default="natural",
        description="'natural' applies tilt- and latitude-weighted winter snow cover derate; 'cleared' assumes manual clearing."
    )
    forest_cover_type: Optional[Literal["hardwood", "conifer", "mixed"]] = Field(
        default=None,
        description="Optional MRNF Carte écoforestière cover type ('conifer' retains winter canopy shade; 'hardwood' opens up in winter)."
    )

    @model_validator(mode="before")
    @classmethod
    def allow_enclosing_bbox_for_polygon(cls, data: Any) -> Any:
        return SimulateRequest.allow_enclosing_bbox_for_polygon(data)

    @field_validator("polygon")
    @classmethod
    def validate_polygon_coords(cls, v: Optional[List[List[float]]]) -> Optional[List[List[float]]]:
        return SimulateRequest.validate_polygon_coords(v)

    @field_validator("polygons")
    @classmethod
    def validate_polygons_coords(cls, v: Optional[List[List[List[float]]]]) -> Optional[List[List[List[float]]]]:
        return SimulateRequest.validate_polygons_coords(v)

    @model_validator(mode="after")
    def validate_annual_area(self) -> "AnnualSimulateRequest":
        max_area = config.max_patch_area_m2
        max_context_area = config.max_context_area_m2
        active_polygons = (
            [p for p in self.polygons if p and len(p) > 0]
            if self.polygons and len(self.polygons) > 0
            else ([self.polygon] if self.polygon and len(self.polygon) > 0 else [])
        )
        if active_polygons:
            total_poly_area = 0.0
            for poly in active_polygons:
                if len(poly) < 3:
                    raise ValueError("Selected polygon must have at least 3 vertices.")
                p_area = calculate_polygon_area_meters(poly)
                if p_area <= 0.1:
                    raise ValueError("Selected polygon has zero or degenerate area.")
                total_poly_area += p_area
            if total_poly_area > max_area:
                raise ValueError(
                    f"Selected polygon area ({total_poly_area:,.1f} m²) exceeds maximum limit of {max_area:,.0f} m²."
                )
            bbox_area = calculate_bbox_area_meters(
                self.bbox.min_lon, self.bbox.min_lat, self.bbox.max_lon, self.bbox.max_lat
            )
            enclosing_limit = max_context_area * 4.0 if len(active_polygons) > 1 else max_area * 4.0
            if bbox_area > enclosing_limit:
                raise ValueError(
                    f"Enclosing bounding box area ({bbox_area:,.1f} m²) is disproportionately large."
                )
            eff_area = bbox_area
        else:
            area = calculate_bbox_area_meters(
                self.bbox.min_lon, self.bbox.min_lat, self.bbox.max_lon, self.bbox.max_lat
            )
            if area > max_area:
                raise ValueError(
                    f"Selected area ({area:,.1f} m²) exceeds maximum limit of {max_area:,.0f} m²."
                )
            eff_area = area

        # Annual sim runs 12 days (~12h daylight each -> 720 * 12 / step_min frames)
        est_pixels = eff_area / (self.resolution_m ** 2)
        est_frames = (12.0 * 720.0) / self.time_step_minutes
        if est_pixels * est_frames > 350_000_000:
            raise ValueError(
                "Annual simulation exceeds compute budget. Increase resolution_m or time_step_minutes."
            )
        return self


class MonthlyYieldEntry(BaseModel):
    """Monthly site-specific production breakdown."""
    month: int = Field(..., ge=1, le=12)
    label: str
    days: int
    cloud_cover: float
    snow_loss_pct: float
    canopy_transmittance: float
    tilt_deg: float
    energy_kwh: float = Field(..., description="Net monthly AC production after clouds, 3D shade, and snow")
    unshaded_kwh: float = Field(..., description="Climatology monthly production with zero terrain/canopy/self shade")
    clear_sky_kwh: float = Field(..., description="0% cloud, 0% snow monthly production with site 3D shade")
    shade_loss_pct: float = Field(default=0.0)
    terrain_loss_kwh: float = Field(default=0.0)
    canopy_loss_kwh: float = Field(default=0.0)
    self_shading_loss_kwh: float = Field(default=0.0)
    snow_loss_kwh: float = Field(default=0.0)


class AnnualSimulateResponse(BaseModel):
    """Complete 12-month climatology-weighted site-specific solar production response."""
    year: int
    tilt_strategy: str
    snow_loss_mode: str
    fixed_tilt_deg: float
    climate_zone: str
    snow_load_kpa: float
    deployment_mode: str
    total_panels: int = 0
    installed_dc_kw: float = 0.0
    annual_energy_kwh: float = 0.0
    unshaded_annual_kwh: float = 0.0
    clear_sky_annual_kwh: float = 0.0
    specific_yield_kwh_per_kwp: float = 0.0
    capacity_factor_pct: float = 0.0
    annual_shade_loss_pct: float = 0.0
    annual_terrain_loss_kwh: float = 0.0
    annual_canopy_loss_kwh: float = 0.0
    annual_self_shading_loss_kwh: float = 0.0
    annual_snow_loss_kwh: float = 0.0
    monthly: List[MonthlyYieldEntry] = Field(default_factory=list)
