"""
Unit and API tests for email-linked sessions & profile merging.
"""

from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.services.profile_store import ProfileStore
from backend.app.routers.profiles import get_profile_store


def _make_client(tmp_path):
    store = ProfileStore(db_path=str(tmp_path / "profiles.db"))
    app.dependency_overrides[get_profile_store] = lambda: store
    return TestClient(app), store


def test_merge_two_device_sessions_by_email(tmp_path):
    client, _ = _make_client(tmp_path)
    try:
        headers = {"X-Auth-Request-Email": "User@Example.COM"}

        # Device 1 (desktop) has Gore + lucie
        r1 = client.post(
            "/api/profiles/merge",
            headers=headers,
            json={
                "profiles": [
                    {"id": "v_gore", "name": "Gore", "bbox": [-74.2, 45.7, -74.19, 45.71], "updatedAt": 1000},
                    {"id": "v_lucie", "name": "lucie", "bbox": [-74.3, 45.8, -74.29, 45.81], "updatedAt": 2000},
                ],
                "active_view_id": "v_lucie",
            },
        )
        assert r1.status_code == 200
        d1 = r1.json()
        assert d1["email"] == "user@example.com"
        assert {p["id"] for p in d1["profiles"]} == {"v_gore", "v_lucie"}
        assert d1["active_view_id"] == "v_lucie"

        # Device 2 (mobile) has sldl + older copy of Gore without thumbnail
        r2 = client.post(
            "/api/profiles/merge",
            headers=headers,
            json={
                "profiles": [
                    {"id": "v_sldl", "name": "sldl", "bbox": [-70.05, 47.33, -70.04, 47.34], "updatedAt": 3000},
                    {"id": "v_gore", "name": "Gore", "bbox": [-74.2, 45.7, -74.19, 45.71], "updatedAt": 500},
                ],
                "active_view_id": "v_sldl",
            },
        )
        assert r2.status_code == 200
        d2 = r2.json()
        assert {p["id"] for p in d2["profiles"]} == {"v_gore", "v_lucie", "v_sldl"}
        assert [p["id"] for p in d2["profiles"]] == ["v_sldl", "v_lucie", "v_gore"]
        # Newer desktop Gore timestamp (1000 > 500) preserved
        gore = next(p for p in d2["profiles"] if p["id"] == "v_gore")
        assert gore["updatedAt"] == 1000

        # Other user is completely isolated
        r_other = client.get("/api/profiles", headers={"X-Auth-Request-Email": "other@example.com"})
        assert r_other.status_code == 200
        assert r_other.json()["profiles"] == []
    finally:
        app.dependency_overrides.clear()


def test_upsert_delete_and_state_isolation(tmp_path):
    client, _ = _make_client(tmp_path)
    try:
        headers = {"X-Auth-Request-Email": "alf@example.com"}

        res_put = client.put(
            "/api/profiles/v_1",
            headers=headers,
            json={"id": "v_1", "name": "Site 1", "updatedAt": 1234},
        )
        assert res_put.status_code == 200

        res_state = client.put(
            "/api/profiles/state",
            headers=headers,
            json={"active_view_id": "v_1"},
        )
        assert res_state.status_code == 200
        assert res_state.json()["active_view_id"] == "v_1"

        res_del = client.delete("/api/profiles/v_1", headers=headers)
        assert res_del.status_code == 200
        assert client.get("/api/profiles", headers=headers).json()["profiles"] == []
        assert client.get("/api/profiles", headers=headers).json()["active_view_id"] is None
    finally:
        app.dependency_overrides.clear()


def test_merge_accepts_iso8601_timestamps(tmp_path):
    client, _ = _make_client(tmp_path)
    try:
        headers = {"X-Auth-Request-Email": "alfred.e.kenny@gmail.com"}
        res = client.post(
            "/api/profiles/merge",
            headers=headers,
            json={
                "profiles": [
                    {
                        "id": "v_iso",
                        "name": "lucie",
                        "createdAt": "2026-12-17T13:36:19.757Z",
                        "updatedAt": "2026-12-17T14:00:00.000Z",
                    }
                ],
                "active_view_id": "v_iso",
            },
        )
        assert res.status_code == 200
        data = res.json()
        assert data["email"] == "alfred.e.kenny@gmail.com"
        assert len(data["profiles"]) == 1
        assert isinstance(data["profiles"][0]["createdAt"], int)
        assert data["profiles"][0]["createdAt"] > 0
    finally:
        app.dependency_overrides.clear()
