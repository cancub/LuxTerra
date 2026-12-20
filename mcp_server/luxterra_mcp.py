#!/usr/bin/env python3
"""
LuxTerra Local Stdio MCP Server
Exposes tools for an AI model to list saved LuxTerra site profiles and place or
adjust 3D custom roof meshes on a property (anchored at the Home pin, or the
shadow border center if no Home pin is set).

Environment variables:
  LUXTERRA_EMAIL    User email associated with profiles (default: alfred.e.kenny@gmail.com)
  LUXTERRA_API_URL  Optional LuxTerra HTTP API base URL (e.g. http://127.0.0.1:8000).
                    If unset, operates directly on the local LuxTerra ProfileStore SQLite DB.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

DEFAULT_EMAIL = os.environ.get("LUXTERRA_EMAIL", "alfred.e.kenny@gmail.com").strip().lower()
API_URL = os.environ.get("LUXTERRA_API_URL", "").strip().rstrip("/")

TOOLS: List[Dict[str, Any]] = [
    {
        "name": "luxterra_list_profiles",
        "description": (
            "List saved LuxTerra property profiles for the current user, including profile ID, "
            "name, whether a Home pin is placed, and any existing 3D building overrides."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "email": {
                    "type": "string",
                    "description": f"Optional user email override (default: {DEFAULT_EMAIL})",
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "luxterra_add_roof_mesh",
        "description": (
            "Place a 3D roof mesh (from estimated 3D roof vertices) onto a LuxTerra property "
            "profile (e.g. 'Gore'). Anchors automatically at the profile's Home pin if set, "
            "otherwise at the center of the shadow region. Supports optional face/triangle "
            "indices; if omitted, auto-triangulates the 2D XY projection into an upper roof surface."
        ),
        "inputSchema": {
            "type": "object",
            "required": ["profile_name", "vertices"],
            "properties": {
                "profile_name": {
                    "type": "string",
                    "description": "Profile name (case-insensitive, e.g. 'Gore') or profile ID.",
                },
                "vertices": {
                    "type": "array",
                    "minItems": 3,
                    "maxItems": 2000,
                    "description": "3D roof vertices [[x, y, z], ...] where x=East, y=North, z=height above ground.",
                    "items": {
                        "type": "array",
                        "minItems": 3,
                        "maxItems": 3,
                        "items": {"type": "number"},
                    },
                },
                "faces": {
                    "type": "array",
                    "maxItems": 4000,
                    "description": "Optional face vertex index lists [[i, j, k], ...] (triangles or N-gons). Omit to auto-triangulate.",
                    "items": {
                        "type": "array",
                        "minItems": 3,
                        "items": {"type": "integer", "minimum": 0},
                    },
                },
                "units": {
                    "type": "string",
                    "enum": ["meters", "feet"],
                    "default": "meters",
                    "description": "Units for input vertices ('meters' or 'feet').",
                },
                "name": {
                    "type": "string",
                    "description": "Optional display label for this roof/building (e.g. 'Main House Roof').",
                },
                "building_id": {
                    "type": "string",
                    "description": "Optional existing building override ID to replace in-place.",
                },
                "anchor_lng_lat": {
                    "type": "array",
                    "minItems": 2,
                    "maxItems": 2,
                    "items": {"type": "number"},
                    "description": "Optional explicit [lon, lat] placement anchor (overrides Home pin).",
                },
                "rotation_deg": {
                    "type": "number",
                    "default": 0.0,
                    "description": "Initial clockwise rotation in degrees from North.",
                },
                "scale": {
                    "type": "number",
                    "default": 1.0,
                    "description": "Initial scale multiplier (1.0 = as provided).",
                },
                "scale_z": {
                    "type": "boolean",
                    "default": True,
                    "description": "True = uniform XYZ scaling; False = XY footprint scaling only.",
                },
                "eave_offset_m": {
                    "type": "number",
                    "default": 0.0,
                    "description": "Optional vertical height offset in meters.",
                },
                "email": {
                    "type": "string",
                    "description": f"Optional user email override (default: {DEFAULT_EMAIL})",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "luxterra_update_roof_transform",
        "description": (
            "Move, rotate, or scale an existing custom 3D roof mesh on a LuxTerra property profile."
        ),
        "inputSchema": {
            "type": "object",
            "required": ["profile_name", "building_id"],
            "properties": {
                "profile_name": {"type": "string", "description": "Profile name or ID."},
                "building_id": {"type": "string", "description": "Building override ID returned by luxterra_add_roof_mesh."},
                "anchor_lng_lat": {
                    "type": "array",
                    "minItems": 2,
                    "maxItems": 2,
                    "items": {"type": "number"},
                },
                "offset_east_m": {"type": "number", "default": 0.0},
                "offset_north_m": {"type": "number", "default": 0.0},
                "rotation_deg": {"type": "number"},
                "scale": {"type": "number"},
                "scale_z": {"type": "boolean"},
                "eave_offset_m": {"type": "number"},
                "email": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
]


def _http_request(method: str, path: str, email: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    url = f"{API_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "X-Auth-Request-Email": email,
        "Accept": "application/json",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} from LuxTerra API: {detail}") from exc


def _call_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    email = str(args.get("email") or DEFAULT_EMAIL).strip().lower()

    if API_URL:
        if name == "luxterra_list_profiles":
            session = _http_request("GET", "/api/profiles", email)
            return _summarize_profiles(email, session.get("profiles") or [])
        if name == "luxterra_add_roof_mesh":
            ref = urllib.parse.quote(str(args["profile_name"]), safe="")
            body = {k: v for k, v in args.items() if k not in ("profile_name", "email") and v is not None}
            return _http_request("POST", f"/api/profiles/{ref}/buildings/custom-roof", email, body)
        if name == "luxterra_update_roof_transform":
            ref = urllib.parse.quote(str(args["profile_name"]), safe="")
            bid = urllib.parse.quote(str(args["building_id"]), safe="")
            body = {k: v for k, v in args.items() if k not in ("profile_name", "building_id", "email") and v is not None}
            return _http_request("PATCH", f"/api/profiles/{ref}/buildings/{bid}/transform", email, body)
        raise ValueError(f"Unknown tool: {name}")

    # Direct local ProfileStore mode (zero HTTP server required)
    from starlette.requests import Request
    from backend.app.routers.profiles import (
        CustomRoofCreateRequest,
        CustomRoofTransformRequest,
        add_custom_roof_to_profile,
        update_custom_roof_transform,
    )
    from backend.app.services.profile_store import get_profile_store

    store = get_profile_store()
    fake_req = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/profiles",
            "headers": [(b"x-auth-request-email", email.encode("utf-8"))],
        }
    )

    if name == "luxterra_list_profiles":
        session = store.get_session(email)
        return _summarize_profiles(email, session.get("profiles") or [])

    if name == "luxterra_add_roof_mesh":
        payload_dict = {k: v for k, v in args.items() if k not in ("profile_name", "email") and v is not None}
        payload = CustomRoofCreateRequest(**payload_dict)
        return add_custom_roof_to_profile(
            profile_ref=str(args["profile_name"]),
            payload=payload,
            request=fake_req,
            store=store,
        )

    if name == "luxterra_update_roof_transform":
        payload_dict = {
            k: v for k, v in args.items() if k not in ("profile_name", "building_id", "email") and v is not None
        }
        payload = CustomRoofTransformRequest(**payload_dict)
        return update_custom_roof_transform(
            profile_ref=str(args["profile_name"]),
            building_id=str(args["building_id"]),
            payload=payload,
            request=fake_req,
            store=store,
        )

    raise ValueError(f"Unknown tool: {name}")


def _summarize_profiles(email: str, profiles: List[Dict[str, Any]]) -> Dict[str, Any]:
    out = []
    for p in profiles:
        buildings = [
            {
                "id": ov.get("id"),
                "mode": (ov.get("building") or {}).get("mode"),
                "name": (ov.get("building") or {}).get("name"),
                "anchor_lng_lat": (ov.get("building") or {}).get("anchor_lng_lat"),
            }
            for ov in (p.get("shadeOverrides") or [])
            if ov and ov.get("type") == "building"
        ]
        out.append(
            {
                "id": p.get("id"),
                "name": p.get("name"),
                "has_home_pin": bool(p.get("homePoint")),
                "home_point": p.get("homePoint"),
                "has_shadow_border": bool(p.get("contextPolygon") or p.get("contextBbox")),
                "buildings": buildings,
            }
        )
    return {"email": email, "count": len(out), "profiles": out}


def _write_message(msg: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(msg, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue

        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}

        # Notifications have no id and require no response
        if req_id is None:
            continue

        try:
            if method == "initialize":
                _write_message(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": params.get("protocolVersion") or "2024-11-05",
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "luxterra-mcp", "version": "1.0.0"},
                        },
                    }
                )
            elif method == "ping":
                _write_message({"jsonrpc": "2.0", "id": req_id, "result": {}})
            elif method == "tools/list":
                _write_message({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
            elif method == "tools/call":
                tool_name = params.get("name")
                tool_args = params.get("arguments") or {}
                result = _call_tool(tool_name, tool_args)
                _write_message(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(result, indent=2)}],
                            "isError": False,
                        },
                    }
                )
            else:
                _write_message(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32601, "message": f"Method not found: {method}"},
                    }
                )
        except Exception as exc:
            if method == "tools/call":
                _write_message(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": f"Error: {exc}"}],
                            "isError": True,
                        },
                    }
                )
            else:
                _write_message(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32603, "message": str(exc)},
                    }
                )


if __name__ == "__main__":
    main()
