"""
Tests for Stage 3: 12-Month Climatology-Weighted Annual Yield Simulation (/api/simulate/annual).
"""

import time
import numpy as np
import pytest
from httpx import AsyncClient, ASGITransport

from backend.app.main import app
from backend.app.services.solar.quebec_climatology import (
    compute_fixed_annual_tilt,
    compute_monthly_snow_loss_fraction,
    get_quebec_climate_profile,
)
from backend.app.services.solar.pvlib_engine import PvlibSolarEngine
from backend.app.services.occlusion.numpy_raymarch import NumPyOcclusionEngine
from backend.app.services.simulator import SimulationOrchestrator
from backend.app.schemas.simulate import AnnualSimulateRequest
from backend.app.schemas.domain import GeoBoundingBox
from backend.app.services.elevation.geo_utils import get_transformer
import rasterio.transform


class _FlatTerrainProvider:
    """Synthetic flat terrain with optional southern tree wall for deterministic calibration tests."""

    def __init__(self, tree_height_m: float = 0.0):
        self.tree_height_m = tree_height_m

    def get_elevation_window(
        self,
        min_lon: float,
        min_lat: float,
        max_lon: float,
        max_lat: float,
        buffer_meters: float = 100.0,
        target_resolution_m: float = 1.0,
    ):
        target_crs = "EPSG:32188"
        tr = get_transformer("EPSG:4326", target_crs)
        x0, y0 = tr.transform(min_lon, min_lat)
        x1, y1 = tr.transform(max_lon, max_lat)
        p_min_x, p_max_x = min(x0, x1), max(x0, x1)
        p_min_y, p_max_y = min(y0, y1), max(y0, y1)

        pad = min(100.0, buffer_meters)
        b_min_x, b_max_x = p_min_x - pad, p_max_x + pad
        b_min_y, b_max_y = p_min_y - pad, p_max_y + pad

        res = float(target_resolution_m)
        w = max(8, int(round((b_max_x - b_min_x) / res)))
        h = max(8, int(round((b_max_y - b_min_y) / res)))

        c0 = max(0, int(round((p_min_x - b_min_x) / res)))
        c1 = min(w, max(c0 + 4, int(round((p_max_x - b_min_x) / res))))
        r0 = max(0, int(round((b_max_y - p_max_y) / res)))
        r1 = min(h, max(r0 + 4, int(round((b_max_y - p_min_y) / res))))

        dtm = np.full((h, w), 150.0, dtype=np.float32)
        dsm = dtm.copy()
        if self.tree_height_m > 0.0:
            # Place a dense tree line 15 m south of the solar patch
            south_start = min(h, r1 + 10)
            south_end = min(h, r1 + 35)
            dsm[south_start:south_end, :] += self.tree_height_m

        chm = np.maximum(0.0, dsm - dtm)
        patch_transform = rasterio.transform.from_bounds(
            p_min_x, p_min_y, p_max_x, p_max_y, c1 - c0, r1 - r0
        )

        return {
            "dtm": dtm,
            "dsm": dsm,
            "chm": chm,
            "buffered_elevation": dtm,
            "has_canopy": self.tree_height_m > 0.0,
            "patch_slice_y": slice(r0, r1),
            "patch_slice_x": slice(c0, c1),
            "median_elevation_m": 150.0,
            "crs": target_crs,
            "tile_source": "synthetic",
            "dsm_tile_source": "synthetic" if self.tree_height_m > 0.0 else None,
            "patch_affine_transform": patch_transform,
            "geo_info": {
                "patch_bounds_wgs84": [min_lon, min_lat, max_lon, max_lat],
                "patch_bounds_metric": [p_min_x, p_min_y, p_max_x, p_max_y],
                "buffered_bounds_metric": [b_min_x, b_min_y, b_max_x, b_max_y],
                "patch_width_m": p_max_x - p_min_x,
                "patch_height_m": p_max_y - p_min_y,
                "patch_area_m2": (p_max_x - p_min_x) * (p_max_y - p_min_y),
                "target_crs": target_crs,
            },
        }


def test_quebec_climatology_zones_and_snow_shedding():
    laurentians = get_quebec_climate_profile(45.77, -74.24)
    montreal = get_quebec_climate_profile(45.50, -73.57)
    north = get_quebec_climate_profile(48.42, -71.06)

    assert "Laurentians" in laurentians.zone_name
    assert "Montréal" in montreal.zone_name
    assert "Northern" in north.zone_name
    assert north.snow_load_kpa > laurentians.snow_load_kpa > montreal.snow_load_kpa
    assert compute_fixed_annual_tilt(45.77) == 39.8

    # Steeper tilt sheds snow better; 'cleared' removes snow loss
    loss_shallow = compute_monthly_snow_loss_fraction(0.22, 20.0, "natural")
    loss_steep = compute_monthly_snow_loss_fraction(0.22, 60.0, "natural")
    loss_cleared = compute_monthly_snow_loss_fraction(0.22, 35.0, "cleared")
    assert loss_shallow > loss_steep > 0.0
    assert loss_cleared == 0.0


def test_annual_simulation_unshaded_calibration_and_options():
    """Verify unshaded Laurentian site matches NRCan ~1,050-1,300 kWh/kWp/yr and responds to snow/tilt/canopy."""
    poly = [
        [-74.2405, 45.7700],
        [-74.2399, 45.7700],
        [-74.2399, 45.7703],
        [-74.2405, 45.7703],
        [-74.2405, 45.7700],
    ]
    bbox = GeoBoundingBox(min_lon=-74.2405, min_lat=45.7700, max_lon=-74.2399, max_lat=45.7703)

    orch_open = SimulationOrchestrator(
        elevation_provider=_FlatTerrainProvider(tree_height_m=0.0),
        solar_engine=PvlibSolarEngine(),
        occlusion_engine=NumPyOcclusionEngine(),
    )

    req_fixed_nat = AnnualSimulateRequest(
        bbox=bbox,
        polygon=poly,
        time_step_minutes=30,
        buffer_meters=100.0,
        resolution_m=2.0,
        tilt_strategy="fixed_annual",
        snow_loss_mode="natural",
    )
    res_fixed_nat = orch_open.run_annual_simulation(req_fixed_nat)

    assert len(res_fixed_nat.monthly) == 12
    assert res_fixed_nat.installed_dc_kw > 0
    assert 950.0 <= res_fixed_nat.specific_yield_kwh_per_kwp <= 1350.0, (
        f"Unexpected Laurentian specific yield: {res_fixed_nat.specific_yield_kwh_per_kwp} kWh/kWp/yr"
    )
    assert res_fixed_nat.annual_snow_loss_kwh > 0
    # Summer month (Jul) significantly exceeds winter month (Dec)
    assert res_fixed_nat.monthly[6].energy_kwh > res_fixed_nat.monthly[11].energy_kwh * 2.0

    # Snow cleared should produce strictly more annual kWh than natural snow
    req_cleared = req_fixed_nat.model_copy(update={"snow_loss_mode": "cleared"})
    res_cleared = orch_open.run_annual_simulation(req_cleared)
    assert res_cleared.annual_energy_kwh > res_fixed_nat.annual_energy_kwh
    assert res_cleared.annual_snow_loss_kwh == 0.0

    # Seasonal adjustable tilt should produce more annual kWh than fixed tilt
    req_seasonal = req_fixed_nat.model_copy(update={"tilt_strategy": "seasonal_monthly"})
    res_seasonal = orch_open.run_annual_simulation(req_seasonal)
    assert res_seasonal.annual_energy_kwh > res_fixed_nat.annual_energy_kwh

    # Adding a 25 m southern tree wall reduces annual energy and logs canopy loss
    orch_trees = SimulationOrchestrator(
        elevation_provider=_FlatTerrainProvider(tree_height_m=25.0),
        solar_engine=PvlibSolarEngine(),
        occlusion_engine=NumPyOcclusionEngine(),
    )
    res_trees = orch_trees.run_annual_simulation(req_fixed_nat)
    assert res_trees.annual_energy_kwh < res_fixed_nat.annual_energy_kwh
    assert res_trees.annual_canopy_loss_kwh > 0.0
    assert res_trees.annual_shade_loss_pct > res_fixed_nat.annual_shade_loss_pct

    # Conifer forest cover retains winter shade -> lower winter yield than hardwood cover
    res_conifer = orch_trees.run_annual_simulation(req_fixed_nat.model_copy(update={"forest_cover_type": "conifer"}))
    res_hardwood = orch_trees.run_annual_simulation(req_fixed_nat.model_copy(update={"forest_cover_type": "hardwood"}))
    assert res_conifer.monthly[0].canopy_transmittance < res_hardwood.monthly[0].canopy_transmittance
    assert res_conifer.annual_energy_kwh < res_hardwood.annual_energy_kwh


@pytest.mark.asyncio
async def test_api_simulate_annual_montreal_cached_tile():
    """End-to-end API test against real cached Montreal HRDEM tile."""
    transport = ASGITransport(app=app)
    payload = {
        "bbox": {
            "min_lon": -73.6186,
            "min_lat": 45.5026,
            "max_lon": -73.6180,
            "max_lat": 45.5030,
        },
        "polygon": [
            [-73.6186, 45.5026],
            [-73.6180, 45.5026],
            [-73.6180, 45.5030],
            [-73.6186, 45.5030],
            [-73.6186, 45.5026],
        ],
        "year": 2026,
        "time_step_minutes": 30,
        "deployment_mode": "ground_mount",
        "tilt_strategy": "fixed_annual",
        "snow_loss_mode": "natural",
    }
    t0 = time.perf_counter()
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post("/api/simulate/annual", json=payload)
    elapsed = time.perf_counter() - t0

    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert len(data["monthly"]) == 12
    assert data["annual_energy_kwh"] > 0
    assert data["specific_yield_kwh_per_kwp"] > 500
    assert data["climate_zone"].startswith("Montréal")
    assert elapsed < 15.0


def test_annual_and_daily_compute_budget_guards():
    from backend.app.schemas.simulate import SimulateRequest

    # AnnualSimulateRequest rejects excessive pixel*frame compute budgets (~80,000 m² at 0.5m / 5min = ~553M)
    with pytest.raises(ValueError, match="compute budget"):
        AnnualSimulateRequest(
            bbox=GeoBoundingBox(min_lon=-73.6195, min_lat=45.5005, max_lon=-73.6165, max_lat=45.5030),
            resolution_m=0.5,
            time_step_minutes=5,
        )

    # SimulateRequest enforces compute budget on context_bbox (~200,000 m² at 0.5m / 1min = ~1.15B) even without polygons
    with pytest.raises(ValueError, match="compute budget"):
        SimulateRequest(
            bbox=GeoBoundingBox(min_lon=-73.6182, min_lat=45.5022, max_lon=-73.6180, max_lat=45.5024),
            context_bbox=GeoBoundingBox.model_construct(min_lon=-73.621, min_lat=45.500, max_lon=-73.615, max_lat=45.504),
            date="2026-06-21",
            resolution_m=0.5,
            time_step_minutes=1,
        )
