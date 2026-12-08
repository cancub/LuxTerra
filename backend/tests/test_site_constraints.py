"""Unit tests for Quebec site constraints router & physiographic helpers."""

from unittest.mock import patch
from fastapi.testclient import TestClient

from app.main import app
from app.routers.site import (
    compute_trench_summary,
    estimate_quebec_geology_and_snow,
    parse_wms_key_values,
)
from app.schemas.site import EcoforestryResult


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

    eco_shallow = EcoforestryResult(available=True, deposit_code="R1A", deposit_description="Roc affleurant moins de 25 cm")
    g_shallow = estimate_quebec_geology_and_snow(-74.268, 45.777, eco_shallow)
    assert g_shallow.bedrock_risk == "high"
    assert g_shallow.recommended_foundation == "rock_anchors"
    assert g_shallow.from_mrnf_deposit is True

    eco_deep = EcoforestryResult(available=True, deposit_code="1A", deposit_description="Till épais")
    g_deep = estimate_quebec_geology_and_snow(-74.268, 45.777, eco_deep)
    assert g_deep.bedrock_risk == "low"
    assert g_deep.recommended_foundation == "helical_piles"
    assert g_deep.from_mrnf_deposit is True


def test_estimate_quebec_geology_and_snow_regions():
    # Gore / Laurentians -> Canadian Shield (high bedrock risk)
    gore = estimate_quebec_geology_and_snow(-74.268, 45.777)
    assert gore.bedrock_risk == "high"
    assert gore.recommended_foundation == "rock_anchors"
    assert gore.snow_load_kpa >= 3.5

    # Montreal -> St. Lawrence Lowlands (low bedrock risk)
    mtl = estimate_quebec_geology_and_snow(-73.567, 45.502)
    assert mtl.bedrock_risk == "low"
    assert mtl.recommended_foundation == "helical_piles"

    # Magog / Estrie -> Appalachians (moderate)
    magog = estimate_quebec_geology_and_snow(-72.147, 45.265)
    assert magog.bedrock_risk == "moderate"


def test_compute_trench_summary_multi_array():
    home = [-74.2680, 45.7780]
    poly1 = [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]]
    poly2 = [[-74.2690, 45.7768], [-74.2687, 45.7768], [-74.2687, 45.7770], [-74.2690, 45.7770]]
    summary = compute_trench_summary(home, [poly1, poly2])
    assert len(summary.runs) == 2
    assert summary.total_horizontal_m > summary.shared_trunk_horizontal_m > 100.0


def test_site_constraints_endpoint_with_mocked_quebec_apis():
    def fake_fetch_text(url, params, timeout=5.0):
        if "MH_potentiels" in url:
            return '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[[-74.27,45.77],[-74.26,45.77],[-74.26,45.78],[-74.27,45.77]]]},"properties":{"CLASSE":"Marécage"}}]}'
        if "GRHQ_HR_REST" in url:
            return '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"LineString","coordinates":[[-74.27,45.77],[-74.26,45.78]]},"properties":{"TYPECE":"Cours d\'eau","PERENNITE":"Permanent"}}]}'
        if "mffpecofor" in url:
            return "    dep_sur = '1AY'\n    dep_sur_desc = 'Till mince 50 cm à 1 m'\n    type_couv = 'F'\n    gr_ess = 'ERFT'\n"
        return "{}"

    client = TestClient(app)
    with patch("app.routers.site._fetch_text_sync", side_effect=fake_fetch_text):
        resp = client.post(
            "/api/site/constraints",
            json={
                "bbox": [-74.270, 45.776, -74.266, 45.779],
                "home_point": [-74.268, 45.778],
                "panel_polygons": [
                    [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]]
                ],
            },
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["wetlands"]["detected"] is True
    assert body["wetlands"]["geojson"]["type"] == "FeatureCollection"
    assert "Marécage" in body["wetlands"]["classes"]
    assert body["hydrography"]["stream_detected"] is True
    assert body["hydrography"]["perennial"] is True
    assert body["hydrography"]["geojson"]["type"] == "FeatureCollection"
    assert body["ecoforestry"]["available"] is True
    assert body["ecoforestry"]["deposit_code"] == "1AY"
    assert body["ecoforestry"]["cover_type"] == "Hardwood (Feuillu)"
    assert body["geology_estimate"]["from_mrnf_deposit"] is True
    assert body["trench"]["total_horizontal_m"] > 100.0
