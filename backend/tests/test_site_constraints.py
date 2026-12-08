"""Unit tests for Quebec site constraints router & physiographic helpers."""

from unittest.mock import patch
from fastapi.testclient import TestClient

from app.main import app
from app.routers.site import compute_trench_summary, estimate_quebec_geology_and_snow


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
    def fake_fetch(url, params, timeout=4.5):
        if "MH_potentiels" in url:
            return {"features": [{"attributes": {"CLASSE": "Marécage", "TYPE": "Marécage arborescent"}}]}
        return {"features": [{"attributes": {"TYPECE": "Cours d'eau", "PERENNITE": "Permanent"}}]}

    client = TestClient(app)
    with patch("app.routers.site._fetch_json_sync", side_effect=fake_fetch):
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
    assert "Marécage" in body["wetlands"]["classes"]
    assert body["hydrography"]["stream_detected"] is True
    assert body["hydrography"]["perennial"] is True
    assert body["geology_estimate"]["bedrock_risk"] == "high"
    assert body["trench"]["total_horizontal_m"] > 100.0
