"""
Tests for custom 3D roof mesh normalization, rasterization, REST API placement,
and local stdio MCP server handshake.
"""

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.services.elevation.roof_mesh import (
    normalize_roof_mesh,
    rasterize_custom_roof_heights,
)
from backend.app.services.profile_store import ProfileStore, get_profile_store


GABLE_ROOF_VERTS = [
    [-5.0, -4.0, 5.0],  # SW eave
    [5.0, -4.0, 5.0],   # SE eave
    [5.0, 4.0, 5.0],    # NE eave
    [-5.0, 4.0, 5.0],   # NW eave
    [-5.0, 0.0, 8.0],   # W ridge
    [5.0, 0.0, 8.0],    # E ridge
]


def test_normalize_roof_mesh_auto_triangulates_and_converts_feet():
    mesh = normalize_roof_mesh(GABLE_ROOF_VERTS)
    assert len(mesh["mesh_vertices"]) == 6
    assert len(mesh["mesh_faces"]) >= 4
    assert len(mesh["mesh_hull_indices"]) == 4
    assert mesh["width_m"] == 10.0
    assert mesh["depth_m"] == 8.0
    assert mesh["max_height_m"] == 8.0

    mesh_ft = normalize_roof_mesh(GABLE_ROOF_VERTS, units="feet")
    assert abs(mesh_ft["width_m"] - 3.05) < 0.05
    assert abs(mesh_ft["max_height_m"] - 2.44) < 0.05


def test_rasterize_custom_roof_heights_interpolates_ridge_and_respects_scale_z():
    mesh = normalize_roof_mesh(GABLE_ROOF_VERTS)
    xs_1d = np.linspace(-10.0, 10.0, 41)
    ys_1d = np.linspace(10.0, -10.0, 41)
    xs_2d, ys_2d = np.meshgrid(xs_1d, ys_1d)

    spec_uniform = SimpleNamespace(
        mesh_vertices=mesh["mesh_vertices"],
        mesh_faces=mesh["mesh_faces"],
        rotation_deg=0.0,
        scale=1.0,
        scale_z=True,
        eave_offset_m=0.0,
    )
    mask, heights = rasterize_custom_roof_heights(xs_2d, ys_2d, spec_uniform, 0.0, 0.0)
    assert np.any(mask)
    # Center (0, 0) is right on the ridge -> 8.0 m
    assert abs(float(heights[20, 20]) - 8.0) < 0.05

    # Shrink by 0.5x with scale_z=False -> Z peak stays 8.0 m
    spec_xy_only = SimpleNamespace(
        mesh_vertices=mesh["mesh_vertices"],
        mesh_faces=mesh["mesh_faces"],
        rotation_deg=90.0,
        scale=0.5,
        scale_z=False,
        eave_offset_m=0.0,
    )
    mask2, heights2 = rasterize_custom_roof_heights(xs_2d, ys_2d, spec_xy_only, 0.0, 0.0)
    assert np.sum(mask2) < np.sum(mask)
    assert abs(float(np.max(heights2)) - 8.0) < 0.25


def test_custom_roof_api_places_on_home_pin_and_transforms(tmp_path: Path):
    store = ProfileStore(tmp_path / "profiles.db")
    email = "tester@example.com"
    store.upsert_profile(
        email,
        {
            "id": "view_gore_1",
            "name": "Gore",
            "homePoint": [-74.2782, 45.7435],
            "contextBbox": [-74.281, 45.741, -74.276, 45.745],
            "shadeOverrides": [],
        },
    )
    store.upsert_profile(
        email,
        {
            "id": "view_no_home",
            "name": "NoHomeLot",
            "contextBbox": [-74.281, 45.741, -74.276, 45.745],
            "shadeOverrides": [],
        },
    )

    app.dependency_overrides[get_profile_store] = lambda: store
    try:
        client = TestClient(app)
        headers = {"X-Auth-Request-Email": email}

        # 1. Place by profile name "gore" (case-insensitive) -> anchors at homePoint
        res = client.post(
            "/api/profiles/gore/buildings/custom-roof",
            headers=headers,
            json={"vertices": GABLE_ROOF_VERTS, "name": "Gore House"},
        )
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["placed_at"] == "home_pin"
        assert abs(data["anchor_lng_lat"][0] - (-74.2782)) < 1e-5
        assert abs(data["anchor_lng_lat"][1] - 45.7435) < 1e-5
        assert data["vertex_count"] == 6
        assert data["triangle_count"] >= 4
        bid = data["building_id"]

        # 2. Transform (nudge + rotate + shrink XY only)
        res2 = client.patch(
            f"/api/profiles/Gore/buildings/{bid}/transform",
            headers=headers,
            json={"offset_east_m": 5.0, "rotation_deg": 45.0, "scale": 0.8, "scale_z": False},
        )
        assert res2.status_code == 200, res2.text
        ov2 = res2.json()["override"]
        assert ov2["building"]["rotation_deg"] == 45.0
        assert ov2["building"]["scale"] == 0.8
        assert ov2["building"]["scale_z"] is False
        assert ov2["building"]["anchor_lng_lat"][0] > -74.2782

        # 3. Profile without Home pin -> falls back to shadow_border_center
        res3 = client.post(
            "/api/profiles/NoHomeLot/buildings/custom-roof",
            headers=headers,
            json={"vertices": GABLE_ROOF_VERTS},
        )
        assert res3.status_code == 200, res3.text
        assert res3.json()["placed_at"] == "shadow_border_center"
    finally:
        app.dependency_overrides.pop(get_profile_store, None)


def test_mcp_stdio_server_lists_tools():
    script = Path(__file__).resolve().parents[2] / "mcp_server" / "luxterra_mcp.py"
    req_lines = "\n".join(
        [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
        ]
    ) + "\n"
    proc = subprocess.run(
        [sys.executable, str(script)],
        input=req_lines,
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )
    lines = [json.loads(ln) for ln in proc.stdout.strip().splitlines() if ln.strip()]
    assert len(lines) == 2
    assert lines[0]["result"]["serverInfo"]["name"] == "luxterra-mcp"
    tool_names = [t["name"] for t in lines[1]["result"]["tools"]]
    assert "luxterra_list_profiles" in tool_names
    assert "luxterra_add_roof_mesh" in tool_names
    assert "luxterra_update_roof_transform" in tool_names


def test_rasterize_custom_roof_returns_upward_normals_and_heightfield_normals():
    from backend.app.services.simulator import _compute_heightfield_roof_normals

    # South-facing 45° sloped roof plane: z = 5.0 + y (rises northward, faces South -> normal (0, -1/sqrt2, 1/sqrt2))
    verts = [
        [-4.0, -4.0, 1.0],
        [4.0, -4.0, 1.0],
        [4.0, 4.0, 9.0],
        [-4.0, 4.0, 9.0],
    ]
    faces = [[0, 1, 2], [0, 2, 3]]
    spec = SimpleNamespace(
        mesh_vertices=verts,
        mesh_faces=faces,
        rotation_deg=0.0,
        scale=1.0,
        scale_z=True,
        eave_offset_m=0.0,
    )
    xs = np.linspace(-5.0, 5.0, 21)
    ys = np.linspace(5.0, -5.0, 21)
    xs_2d, ys_2d = np.meshgrid(xs, ys)
    mask, heights, normals = rasterize_custom_roof_heights(
        xs_2d, ys_2d, spec, anchor_easting=0.0, anchor_northing=0.0, return_normals=True
    )
    assert np.any(mask)
    inv_s2 = 1.0 / np.sqrt(2.0)
    assert np.allclose(normals[mask, 0], 0.0, atol=1e-4)
    assert np.allclose(normals[mask, 1], -inv_s2, atol=1e-4)
    assert np.allclose(normals[mask, 2], inv_s2, atol=1e-4)

    # Same slope via heightfield gradient normals
    hf_normals = _compute_heightfield_roof_normals(heights, mask, dx=0.5, dy=0.5)
    assert np.allclose(hf_normals[mask, 0], 0.0, atol=1e-3)
    assert np.allclose(hf_normals[mask, 1], -inv_s2, atol=1e-3)
    assert np.allclose(hf_normals[mask, 2], inv_s2, atol=1e-3)
