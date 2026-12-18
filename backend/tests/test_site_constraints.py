"""Unit tests for Quebec site constraints router, MRNF deposit classifier, spatial conflicts & validation."""

from unittest.mock import AsyncMock, patch
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.routers.site import (
    clear_site_gis_cache,
    compute_trench_summary,
    estimate_quebec_geology_and_snow,
    parse_wms_key_values,
)
from backend.app.schemas.site import EcoforestryResult
from backend.app.services.solar.quebec_climatology import get_quebec_region_profile


def test_parse_wms_key_values_and_mrnf_deposit_classification():
    sample = """
    Layer 'ori_pee_depots'
      Feature 503136:
        dep_sur = '1AY'
        dep_sur_desc = 'Dépôt glaciaire, épaisseur moyenne de 50 cm à 1 m'
    """
    kv = parse_wms_key_values(sample)
    assert kv["dep_sur"] == "1AY"
    assert "50 cm" in kv["dep_sur_desc"]

    # Exposed / shallow bedrock
    eco_shallow = EcoforestryResult(available=True, deposit_code="R1A", deposit_description="Roc affleurant moins de 25 cm")
    g_shallow = estimate_quebec_geology_and_snow(-74.268, 45.777, eco_shallow)
    assert g_shallow.bedrock_risk == "high"
    assert g_shallow.trench_bedrock_risk == "high"
    assert g_shallow.recommended_foundation == "rock_anchors"
    assert g_shallow.from_mrnf_deposit is True

    # Deep till
    eco_deep = EcoforestryResult(available=True, deposit_code="1A", deposit_description="Till épais")
    g_deep = estimate_quebec_geology_and_snow(-74.268, 45.777, eco_deep)
    assert g_deep.bedrock_risk == "low"
    assert g_deep.recommended_foundation == "helical_piles"

    # Regression check: Marine clay 4M / 4MA must be 'low' bedrock risk (NOT misclassified as thin till 'M'!)
    eco_marine = EcoforestryResult(available=True, deposit_code="4M", deposit_description="Dépôt marin argileux")
    g_marine = estimate_quebec_geology_and_snow(-73.567, 45.502, eco_marine)
    assert g_marine.bedrock_risk == "low"
    assert g_marine.recommended_foundation == "helical_piles"

    # Thin till 1AM -> moderate bedrock risk
    eco_thin = EcoforestryResult(available=True, deposit_code="1AM", deposit_description="Till mince")
    g_thin = estimate_quebec_geology_and_snow(-73.567, 45.502, eco_thin)
    assert g_thin.bedrock_risk == "moderate"

    # Multi-point trench risk: deep till at array, exposed rock at trench midpoint -> trench_bedrock_risk = high
    eco_trench_rock = EcoforestryResult(
        available=True,
        deposit_code="1A",
        deposit_description="Till épais",
        trench_deposit_code="R1A",
        trench_deposit_description="Roc affleurant",
    )
    g_tr = estimate_quebec_geology_and_snow(-74.268, 45.777, eco_trench_rock)
    assert g_tr.bedrock_risk == "low"
    assert g_tr.trench_bedrock_risk == "high"


def test_unified_snow_load_and_regions():
    # Unified snow_load_kpa matches between Stage 2 (site.py) and Stage 3 (quebec_climatology.py)
    gore = estimate_quebec_geology_and_snow(-74.268, 45.777)
    gore_clim = get_quebec_region_profile(45.777, -74.268)
    assert gore.snow_load_kpa == gore_clim.snow_load_kpa
    assert gore.bedrock_risk == "high"
    assert gore.recommended_foundation == "rock_anchors"
    assert gore.snow_load_kpa >= 3.5

    mtl = estimate_quebec_geology_and_snow(-73.567, 45.502)
    mtl_clim = get_quebec_region_profile(45.502, -73.567)
    assert mtl.snow_load_kpa == mtl_clim.snow_load_kpa
    assert mtl.bedrock_risk == "low"

    magog = estimate_quebec_geology_and_snow(-72.147, 45.265)
    assert magog.bedrock_risk == "moderate"


def test_compute_trench_summary_multi_array_and_waypoints():
    home = [-74.2680, 45.7780]
    poly1 = [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]]
    poly2 = [[-74.2690, 45.7768], [-74.2687, 45.7768], [-74.2687, 45.7770], [-74.2690, 45.7770]]
    summary = compute_trench_summary(home, [poly1, poly2])
    assert len(summary.runs) == 2
    assert summary.total_horizontal_m > summary.shared_trunk_horizontal_m > 100.0

    # Adding a lateral detour waypoint strictly lengthens the trench path
    detour = compute_trench_summary(home, [poly1, poly2], trench_waypoints=[[-74.2670, 45.7775]])
    assert detour.shared_trunk_horizontal_m > summary.shared_trunk_horizontal_m + 30.0


def test_site_constraints_rejects_oversized_bbox():
    client = TestClient(app)
    resp = client.post(
        "/api/site/constraints",
        json={"bbox": [-75.0, 45.0, -73.0, 46.0]},
    )
    assert resp.status_code == 422


def test_site_constraints_endpoint_with_spatial_conflict_and_caching():
    clear_site_gis_cache()

    async def fake_fetch_json(url, params):
        if "MH_potentiels" in url:
            # Wetland directly overlaps panel polygon at (-74.2682, 45.7769)
            return {
                "type": "FeatureCollection",
                "features": [{
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[
                            [-74.2685, 45.7767],
                            [-74.2680, 45.7767],
                            [-74.2680, 45.7771],
                            [-74.2685, 45.7771],
                            [-74.2685, 45.7767],
                        ]],
                    },
                    "properties": {"CLASSE": "Marécage"},
                }],
            }
        if "GRHQ_HR_REST" in url:
            # Stream far away in corner of bbox (no direct conflict with panels or trench)
            return {
                "type": "FeatureCollection",
                "features": [{
                    "type": "Feature",
                    "geometry": {
                        "type": "LineString",
                        "coordinates": [[-74.2661, 45.7788], [-74.2660, 45.7789]],
                    },
                    "properties": {"TYPECE": "Cours d'eau", "PERENNITE": "Permanent"},
                }],
            }
        if "cadastre_bd_allegee" in url:
            return {
                "type": "FeatureCollection",
                "features": [{
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[
                            [-74.2700, 45.7760],
                            [-74.2660, 45.7760],
                            [-74.2660, 45.7790],
                            [-74.2700, 45.7790],
                            [-74.2700, 45.7760],
                        ]],
                    },
                    "properties": {"NO_LOT": "5 080 051"},
                }],
            }
        return {}

    wms_mock = AsyncMock(
        return_value="    dep_sur = '1AY'\n    dep_sur_desc = 'Till mince 50 cm à 1 m'\n    type_couv = 'R'\n    gr_ess = 'EPN'\n"
    )
    json_mock = AsyncMock(side_effect=fake_fetch_json)

    client = TestClient(app)
    payload = {
        "bbox": [-74.270, 45.776, -74.266, 45.779],
        "home_point": [-74.268, 45.778],
        "panel_polygons": [
            [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]]
        ],
    }

    with (
        patch("backend.app.routers.site._fetch_json_async", json_mock),
        patch("backend.app.routers.site._fetch_text_async", wms_mock),
    ):
        resp = client.post("/api/site/constraints", json=payload)
        assert resp.status_code == 200
        body = resp.json()
        assert body["wetlands"]["detected"] is True
        assert body["wetlands"]["direct_conflict"] is True
        assert "panels" in body["wetlands"]["conflict_targets"]
        assert body["hydrography"]["stream_detected"] is True
        assert body["hydrography"]["direct_conflict"] is False
        assert body["ecoforestry"]["cover_type"] == "Conifer (Résineux)"
        assert body["ecoforestry"]["cover_code"] == "conifer"
        assert body["geology_estimate"]["from_mrnf_deposit"] is True
        assert body["trench"]["total_horizontal_m"] > 100.0

        # Second call for same area hits TTL cache (zero extra upstream HTTP calls!)
        calls_before = json_mock.call_count + wms_mock.call_count
        resp2 = client.post("/api/site/constraints", json=payload)
        assert resp2.status_code == 200
        assert (json_mock.call_count + wms_mock.call_count) == calls_before

        # Permit profile: lot area, clearing %, 1ha check, clearing wetland conflict, and setbacks
        permit_payload = {
            **payload,
            "context_polygon": [
                [-74.2700, 45.7760],
                [-74.2660, 45.7760],
                [-74.2660, 45.7790],
                [-74.2700, 45.7790],
                [-74.2700, 45.7760],
            ],
            "clearing_polygons": [
                [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]]
            ],
        }
        resp3 = client.post("/api/site/constraints", json=permit_payload)
        assert resp3.status_code == 200
        p3 = resp3.json()["permit_profile"]
        cad3 = resp3.json()["cadastre"]
        assert cad3["detected"] is True
        assert cad3["lot_number"] == "5 080 051"
        assert cad3["area_m2"] > 80000
        assert len(cad3["simplified_polygon"]) >= 4

        # Direct point cadastre lookup endpoint for New Profile Wizard
        cad_resp = client.get("/api/site/cadastre", params={"lon": -74.268, "lat": 45.777})
        assert cad_resp.status_code == 200
        assert cad_resp.json()["lot_number"] == "5 080 051"
        assert len(cad_resp.json()["simplified_polygon"]) >= 4
        assert p3["lot_number"] == "5 080 051"
        assert p3["lot_source"] == "cadastre"
        assert p3["lot_area_m2"] > 80000
        assert 400 < p3["clearing_area_m2"] < 900
        assert p3["clearing_pct_of_lot"] < 2.0
        assert p3["exceeds_1ha_threshold"] is False
        assert p3["clearing_wetland_conflict"] is True
        assert p3["clearing_stream_conflict"] is False
        assert p3["clearing_buffer_overlap_m2"] == p3["clearing_area_m2"]
        assert p3["clearing_wetland_overlap_m2"] == p3["clearing_area_m2"]
        assert p3["clearing_stream_overlap_m2"] == 0.0
        assert p3["panel_buffer_overlap_m2"] > 400.0
        assert p3["riparian_conflict_geojson"]["type"] == "FeatureCollection"
        targets = {f["properties"]["target"] for f in p3["riparian_conflict_geojson"]["features"]}
        assert targets == {"clearing", "panels"}
        assert p3["min_panel_setback_m"] > 30.0
        assert p3["min_clearing_setback_m"] > 30.0

        # Subtract overlapping already_cleared polygons from clearing_area_m2 and conflicts
        half_cleared_payload = {
            **permit_payload,
            "already_cleared_polygons": [
                [[-74.2684, 45.7768], [-74.26825, 45.7768], [-74.26825, 45.7770], [-74.2684, 45.7770]]
            ],
        }
        resp4 = client.post("/api/site/constraints", json=half_cleared_payload)
        assert resp4.status_code == 200
        p4 = resp4.json()["permit_profile"]
        assert abs(p4["clearing_area_m2"] - p3["clearing_area_m2"] / 2.0) < 2.0

        full_cleared_payload = {
            **permit_payload,
            "already_cleared_polygons": permit_payload["clearing_polygons"],
        }
        resp5 = client.post("/api/site/constraints", json=full_cleared_payload)
        assert resp5.status_code == 200
        p5 = resp5.json()["permit_profile"]
        assert p5["clearing_area_m2"] == 0.0
        assert p5["clearing_wetland_conflict"] is False


def test_detect_site_roads_endpoint_parses_rqrr_geojson():
    from backend.app.routers import site as site_router

    site_router._GIS_CACHE.clear()
    fake_geojson = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "ODONYME": "Chemin des Aigles",
                    "CLASSIFICATION_ROUTIERE": "Locale",
                },
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[-74.2705, 45.77595], [-74.2655, 45.77595]],
                },
            }
        ],
    }

    async def fake_fetch_json(url, params):
        if "/7/query" in url:
            return fake_geojson
        return {"type": "FeatureCollection", "features": []}

    lot = [
        [-74.2700, 45.7760],
        [-74.2660, 45.7760],
        [-74.2660, 45.7790],
        [-74.2700, 45.7790],
        [-74.2700, 45.7760],
    ]
    with patch.object(site_router, "_fetch_json_async", side_effect=fake_fetch_json):
        client = TestClient(app)
        resp = client.post("/api/site/roads", json={"context_polygon": lot, "search_radius_m": 100})
        assert resp.status_code == 200
        body = resp.json()
        assert body["detected"] is True
        assert body["available"] is True
        assert len(body["roads"]) == 1
        assert body["roads"][0]["name"] == "Chemin des Aigles"
        assert body["roads"][0]["classification"] == "Locale"
        assert body["roads"][0]["distance_m"] < 10.0
        assert body["roads"][0]["nearest_edge_index"] == 0
        assert len(body["roads"][0]["coords"]) >= 2
