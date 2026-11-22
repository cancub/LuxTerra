"""
Unit and API tests for the cloud cover attenuation and direct/diffuse decomposition model.
"""

import numpy as np
import pytest
from httpx import AsyncClient, ASGITransport

from backend.app.main import app
from backend.app.services.solar.cloud_model import (
    apply_cloud_cover_to_irradiance,
    cloud_direct_transmittance,
    cloud_ghi_transmittance,
    decompose_anisotropic_cloud_irradiance,
)


def test_cloud_model_boundary_and_diffuse_enhancement():
    dni_cs = np.array([800.0])
    dhi_cs = np.array([120.0])
    elev = np.array([60.0])
    sin_el = np.sin(np.radians(elev))
    ghi_cs = dni_cs * sin_el + dhi_cs

    # Clear sky: exact identity
    dni0, dhi0 = apply_cloud_cover_to_irradiance(dni_cs, dhi_cs, elev, 0.0)
    assert np.allclose(dni0, dni_cs)
    assert np.allclose(dhi0, dhi_cs)

    # Partly cloudy (50%): direct drops strongly, diffuse rises above clear-sky (cloud-edge scattering)
    dni50, dhi50 = apply_cloud_cover_to_irradiance(dni_cs, dhi_cs, elev, 0.5)
    ghi50 = dni50 * sin_el + dhi50
    assert dni50[0] < dni_cs[0] * 0.4
    assert dhi50[0] > dhi_cs[0]
    assert np.allclose(ghi50, ghi_cs * cloud_ghi_transmittance(0.5))

    # Heavy overcast (100%): zero direct beam, 100% diffuse, ~18% of clear-sky GHI
    dni100, dhi100 = apply_cloud_cover_to_irradiance(dni_cs, dhi_cs, elev, 1.0)
    assert dni100[0] == 0.0
    assert cloud_direct_transmittance(1.0) == 0.0
    assert np.allclose(dhi100, ghi_cs * 0.18)

    # Hay-Davies anisotropic split: circumsolar + isotropic dome equals total cloudy GHI,
    # while isotropic dome alone gives a modest (< 2x) boost at 50% clouds and drops at 100% clouds.
    bhi_b50, dhi_c50, dhi_iso50 = decompose_anisotropic_cloud_irradiance(dni_cs, dhi_cs, elev, 0.5)
    assert np.allclose(bhi_b50 + dhi_c50 + dhi_iso50, ghi_cs * cloud_ghi_transmittance(0.5))
    assert dhi_cs[0] < dhi_iso50[0] < dhi_cs[0] * 1.9
    _, _, dhi_iso100 = decompose_anisotropic_cloud_irradiance(dni_cs, dhi_cs, elev, 1.0)
    assert dhi_iso100[0] < dhi_cs[0]


@pytest.mark.asyncio
async def test_simulate_api_respects_cloud_cover():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        base = {
            "bbox": {
                "min_lon": -73.618,
                "min_lat": 45.503,
                "max_lon": -73.6168,
                "max_lat": 45.504,
            },
            "date": "2026-06-21",
            "time_step_minutes": 60,
            "deployment_mode": "rooftop",
        }
        r0 = await client.post("/api/simulate", json={**base, "cloud_cover": 0.0})
        r50 = await client.post("/api/simulate", json={**base, "cloud_cover": 0.5})
        r100 = await client.post("/api/simulate", json={**base, "cloud_cover": 1.0})

        assert r0.status_code == 200
        assert r50.status_code == 200
        assert r100.status_code == 200

        d0, d50, d100 = r0.json(), r50.json(), r100.json()
        assert d0["metadata"]["cloud_cover"] == 0.0
        assert d50["metadata"]["cloud_cover"] == 0.5
        assert d100["metadata"]["cloud_cover"] == 1.0

        kwh0 = d0["daily_summary"]["total_daily_kwh"]
        kwh50 = d50["daily_summary"]["total_daily_kwh"]
        kwh100 = d100["daily_summary"]["total_daily_kwh"]
        assert kwh0 > kwh50 > kwh100 > 0.0

        # At 100% heavy overcast, direct beam and directional shadow losses drop to 0
        for m in d100["timeseries"]:
            assert m["incident_power_kw"] == 0.0
            assert m["geological_loss_kw"] == 0.0
            assert m["canopy_loss_kw"] == 0.0


@pytest.mark.asyncio
async def test_simulate_ground_mount_cloud_optimal_tilts_schedule():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        poly = [
            [-73.6180, 45.5030],
            [-73.6172, 45.5030],
            [-73.6172, 45.5036],
            [-73.6180, 45.5036],
            [-73.6180, 45.5030],
        ]
        res = await client.post("/api/simulate", json={
            "bbox": {
                "min_lon": -73.6180,
                "min_lat": 45.5030,
                "max_lon": -73.6172,
                "max_lat": 45.5036,
            },
            "polygon": poly,
            "date": "2026-06-21",
            "time_step_minutes": 60,
            "deployment_mode": "ground_mount",
        })
        assert res.status_code == 200
        layout = res.json()["layout"]
        assert layout is not None
        schedule = layout["cloud_optimal_tilts"]
        assert isinstance(schedule, list)
        assert len(schedule) == 11
        assert schedule[0]["cloud_cover"] == 0.0
        assert schedule[-1]["cloud_cover"] == 1.0
        # Overcast optimal tilt flattens toward horizontal relative to clear-sky optimal tilt
        assert schedule[-1]["avg_tilt_deg"] < schedule[0]["avg_tilt_deg"]
        assert schedule[-1]["diffuse_gain_factor"] >= 1.0

