"""
FastAPI router for email-linked user sessions and saved site profiles.
"""

import json
import math
import time
import uuid
from typing import Any, Dict, List, Literal, Optional
from fastapi import APIRouter, Depends, HTTPException, Path as FastAPIPath, Request
from pydantic import BaseModel, Field

from ..services.elevation.roof_mesh import (
    METERS_PER_DEG_LAT,
    compute_mesh_footprint_wgs84,
    normalize_roof_mesh,
)
from ..services.profile_store import ProfileStore, get_profile_store


router = APIRouter(prefix="/api/profiles", tags=["Profiles"])

MAX_PROFILE_JSON_BYTES = 512 * 1024       # 512 KB per profile
MAX_STATE_JSON_BYTES = 1024 * 1024        # 1 MB for app_state
MAX_MERGE_JSON_BYTES = 4 * 1024 * 1024    # 4 MB for full merge payload


def _enforce_json_size(obj: Any, max_bytes: int, label: str) -> None:
    if obj is None:
        return
    try:
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=f"{label} must be JSON-serializable.") from exc
    if len(raw) > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"{label} exceeds maximum allowed size ({max_bytes // 1024} KB).",
        )


def get_request_email(request: Request) -> str:
    """
    Resolve the authenticated user's email from the canonical oauth2-proxy header
    (X-Auth-Request-Email), falling back to 'local@localhost' for local development.
    """
    val = request.headers.get("X-Auth-Request-Email")
    if val and val.strip():
        return val.strip().lower()
    return "local@localhost"


class SessionMergeRequest(BaseModel):
    profiles: List[Dict[str, Any]] = Field(default_factory=list, max_length=500)
    active_view_id: Optional[str] = None
    app_state: Optional[Dict[str, Any]] = None


class SessionStateUpdateRequest(BaseModel):
    active_view_id: Optional[str] = None
    app_state: Optional[Dict[str, Any]] = None


class SessionResponse(BaseModel):
    email: str
    profiles: List[Dict[str, Any]] = Field(default_factory=list)
    active_view_id: Optional[str] = None
    app_state: Optional[Dict[str, Any]] = None


@router.get("", response_model=SessionResponse, summary="Get Email-Linked Session & Profiles")
def get_profiles_session(
    request: Request,
    store: ProfileStore = Depends(get_profile_store),
) -> SessionResponse:
    email = get_request_email(request)
    return SessionResponse(**store.get_session(email))


@router.post("/merge", response_model=SessionResponse, summary="Merge Device Session into Email Session")
def merge_profiles_session(
    payload: SessionMergeRequest,
    request: Request,
    store: ProfileStore = Depends(get_profile_store),
) -> SessionResponse:
    email = get_request_email(request)
    _enforce_json_size(payload.profiles, MAX_MERGE_JSON_BYTES, "profiles")
    _enforce_json_size(payload.app_state, MAX_STATE_JSON_BYTES, "app_state")
    merged = store.merge_session(
        email=email,
        incoming_profiles=payload.profiles,
        incoming_active_view_id=payload.active_view_id,
        incoming_app_state=payload.app_state,
    )
    return SessionResponse(**merged)


@router.put("/state", response_model=SessionResponse, summary="Update Active Profile & App State")
def update_session_state(
    payload: SessionStateUpdateRequest,
    request: Request,
    store: ProfileStore = Depends(get_profile_store),
) -> SessionResponse:
    email = get_request_email(request)
    _enforce_json_size(payload.app_state, MAX_STATE_JSON_BYTES, "app_state")
    fields_set = payload.model_fields_set
    updated = store.update_state(
        email=email,
        active_view_id=payload.active_view_id,
        has_active_view_id="active_view_id" in fields_set,
        app_state=payload.app_state,
        has_app_state="app_state" in fields_set,
    )
    return SessionResponse(**updated)


@router.put("/{profile_id}", summary="Upsert Saved Site Profile")
def upsert_profile(
    profile_id: str = FastAPIPath(..., min_length=1, max_length=128),
    profile: Dict[str, Any] = ...,
    request: Request = ...,
    store: ProfileStore = Depends(get_profile_store),
) -> Dict[str, Any]:
    if not profile_id.strip():
        raise HTTPException(status_code=422, detail="profile_id must be a non-empty string.")
    _enforce_json_size(profile, MAX_PROFILE_JSON_BYTES, "profile")
    email = get_request_email(request)
    clean = dict(profile)
    clean["id"] = profile_id.strip()
    try:
        saved = store.upsert_profile(email, clean)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"email": email, "profile": saved}


@router.delete("/{profile_id}", summary="Delete Saved Site Profile")
def delete_profile(
    profile_id: str,
    request: Request,
    store: ProfileStore = Depends(get_profile_store),
) -> Dict[str, Any]:
    email = get_request_email(request)
    deleted = store.delete_profile(email, profile_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Profile not found.")
    return {"email": email, "deleted": True, "id": profile_id}


class CustomRoofCreateRequest(BaseModel):
    vertices: List[List[float]] = Field(
        ...,
        min_length=3,
        max_length=2000,
        description="3D roof vertices [[x, y, z], ...] in local metric (or feet) coordinates; z is height above ground",
    )
    faces: Optional[List[List[int]]] = Field(
        default=None,
        max_length=4000,
        description="Optional face index lists [[i, j, k], ...]; if omitted, XY projection is auto-triangulated",
    )
    units: Literal["meters", "feet"] = Field(default="meters", description="Input coordinate units ('meters' or 'feet')")
    name: Optional[str] = Field(default=None, max_length=120, description="Optional label (e.g. 'Main House Roof')")
    building_id: Optional[str] = Field(default=None, max_length=128, description="Optional existing override ID to replace")
    anchor_lng_lat: Optional[List[float]] = Field(
        default=None, min_length=2, max_length=2, description="Optional explicit [lon, lat]; defaults to Home pin or shadow border center"
    )
    rotation_deg: float = Field(default=0.0, ge=-360.0, le=360.0)
    scale: float = Field(default=1.0, ge=0.1, le=10.0)
    scale_z: bool = Field(default=True, description="True = uniform XYZ scale; False = XY footprint only")
    eave_offset_m: float = Field(default=0.0, ge=-20.0, le=30.0)


class CustomRoofTransformRequest(BaseModel):
    anchor_lng_lat: Optional[List[float]] = Field(default=None, min_length=2, max_length=2)
    offset_east_m: float = Field(default=0.0, ge=-500.0, le=500.0)
    offset_north_m: float = Field(default=0.0, ge=-500.0, le=500.0)
    rotation_deg: Optional[float] = Field(default=None, ge=-360.0, le=360.0)
    scale: Optional[float] = Field(default=None, ge=0.1, le=10.0)
    scale_z: Optional[bool] = None
    eave_offset_m: Optional[float] = Field(default=None, ge=-20.0, le=30.0)


def _find_profile_by_ref(store: ProfileStore, email: str, profile_ref: str) -> Optional[Dict[str, Any]]:
    ref = (profile_ref or "").strip()
    if not ref:
        return None
    session = store.get_session(email)
    profiles = session.get("profiles") or []
    for p in profiles:
        if str(p.get("id", "")).strip() == ref:
            return p
    ref_lower = ref.lower()
    for p in profiles:
        if str(p.get("name", "")).strip().lower() == ref_lower:
            return p
    return None


def _ring_centroid(ring: Any) -> Optional[List[float]]:
    if not isinstance(ring, list) or len(ring) < 3:
        return None
    pts = ring
    if len(pts) > 3 and pts[0][0] == pts[-1][0] and pts[0][1] == pts[-1][1]:
        pts = pts[:-1]
    lons = [float(p[0]) for p in pts if isinstance(p, (list, tuple)) and len(p) >= 2]
    lats = [float(p[1]) for p in pts if isinstance(p, (list, tuple)) and len(p) >= 2]
    if not lons:
        return None
    return [sum(lons) / len(lons), sum(lats) / len(lats)]


def _resolve_initial_anchor(profile: Dict[str, Any], explicit_anchor: Optional[List[float]]) -> tuple[List[float], str]:
    if explicit_anchor and len(explicit_anchor) == 2:
        lon, lat = float(explicit_anchor[0]), float(explicit_anchor[1])
        if not (math.isfinite(lon) and math.isfinite(lat) and -180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
            raise HTTPException(status_code=422, detail="anchor_lng_lat must be valid WGS84 [lon, lat].")
        return [lon, lat], "explicit"

    hp = profile.get("homePoint")
    if isinstance(hp, list) and len(hp) >= 2 and all(isinstance(v, (int, float)) and math.isfinite(v) for v in hp[:2]):
        return [float(hp[0]), float(hp[1])], "home_pin"

    ctx_c = _ring_centroid(profile.get("contextPolygon"))
    if ctx_c:
        return ctx_c, "shadow_border_center"

    ctx_bbox = profile.get("contextBbox")
    if isinstance(ctx_bbox, list) and len(ctx_bbox) == 4:
        return [(float(ctx_bbox[0]) + float(ctx_bbox[2])) / 2.0, (float(ctx_bbox[1]) + float(ctx_bbox[3])) / 2.0], "shadow_border_center"

    poly_c = _ring_centroid(profile.get("polygon"))
    if poly_c:
        return poly_c, "panel_area_center"

    bbox = profile.get("bbox")
    if isinstance(bbox, list) and len(bbox) == 4:
        return [(float(bbox[0]) + float(bbox[2])) / 2.0, (float(bbox[1]) + float(bbox[3])) / 2.0], "panel_area_center"

    raise HTTPException(
        status_code=422,
        detail="Profile has no Home pin, shadow border, or panel area to anchor the roof. Pass anchor_lng_lat explicitly.",
    )


@router.post(
    "/{profile_ref}/buildings/custom-roof",
    summary="Place a 3D Custom Roof Mesh on a Saved Profile",
)
def add_custom_roof_to_profile(
    profile_ref: str = FastAPIPath(..., min_length=1, max_length=128),
    payload: CustomRoofCreateRequest = ...,
    request: Request = ...,
    store: ProfileStore = Depends(get_profile_store),
) -> Dict[str, Any]:
    email = get_request_email(request)
    profile = _find_profile_by_ref(store, email, profile_ref)
    if not profile:
        raise HTTPException(status_code=404, detail=f"Profile '{profile_ref}' not found for {email}.")

    try:
        mesh = normalize_roof_mesh(payload.vertices, faces=payload.faces, units=payload.units)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    anchor, placed_at = _resolve_initial_anchor(profile, payload.anchor_lng_lat)
    footprint_ring, footprint_bbox = compute_mesh_footprint_wgs84(
        mesh["mesh_vertices"],
        anchor,
        rotation_deg=payload.rotation_deg,
        scale=payload.scale,
        hull_indices=mesh["mesh_hull_indices"],
        faces=mesh["mesh_faces"],
    )

    building_id = (payload.building_id or "").strip() or f"ov_{int(time.time() * 1000)}_{uuid.uuid4().hex[:4]}"
    override_entry: Dict[str, Any] = {
        "id": building_id,
        "type": "building",
        "polygon": footprint_ring,
        "bbox": footprint_bbox,
        "building": {
            "mode": "custom_mesh",
            "name": payload.name or "Custom 3D Roof",
            "mesh_vertices": mesh["mesh_vertices"],
            "mesh_faces": mesh["mesh_faces"],
            "mesh_hull_indices": mesh["mesh_hull_indices"],
            "anchor_lng_lat": [round(anchor[0], 7), round(anchor[1], 7)],
            "rotation_deg": float(payload.rotation_deg) % 360.0,
            "scale": float(payload.scale),
            "scale_z": bool(payload.scale_z),
            "eave_offset_m": float(payload.eave_offset_m),
            "eave_height_m": max(1.0, min(35.0, float(mesh["max_height_m"]))),
        },
    }

    updated_profile = dict(profile)
    existing_overrides = list(updated_profile.get("shadeOverrides") or [])
    replaced = False
    for i, ov in enumerate(existing_overrides):
        if ov and ov.get("id") == building_id:
            existing_overrides[i] = override_entry
            replaced = True
            break
    if not replaced:
        existing_overrides.append(override_entry)
    updated_profile["shadeOverrides"] = existing_overrides
    updated_profile["updatedAt"] = int(time.time() * 1000)

    _enforce_json_size(updated_profile, MAX_PROFILE_JSON_BYTES, "profile")
    store.upsert_profile(email, updated_profile)

    return {
        "email": email,
        "profile_id": updated_profile.get("id"),
        "profile_name": updated_profile.get("name"),
        "building_id": building_id,
        "placed_at": placed_at,
        "anchor_lng_lat": override_entry["building"]["anchor_lng_lat"],
        "dimensions": {
            "width_m": mesh["width_m"],
            "depth_m": mesh["depth_m"],
            "min_height_m": mesh["min_height_m"],
            "max_height_m": mesh["max_height_m"],
        },
        "vertex_count": len(mesh["mesh_vertices"]),
        "triangle_count": len(mesh["mesh_faces"]),
        "override": override_entry,
    }


@router.patch(
    "/{profile_ref}/buildings/{building_id}/transform",
    summary="Move, Rotate, or Scale a Custom 3D Roof Mesh on a Profile",
)
def update_custom_roof_transform(
    profile_ref: str = FastAPIPath(..., min_length=1, max_length=128),
    building_id: str = FastAPIPath(..., min_length=1, max_length=128),
    payload: CustomRoofTransformRequest = ...,
    request: Request = ...,
    store: ProfileStore = Depends(get_profile_store),
) -> Dict[str, Any]:
    email = get_request_email(request)
    profile = _find_profile_by_ref(store, email, profile_ref)
    if not profile:
        raise HTTPException(status_code=404, detail=f"Profile '{profile_ref}' not found for {email}.")

    updated_profile = dict(profile)
    overrides = list(updated_profile.get("shadeOverrides") or [])
    target_idx = next((i for i, ov in enumerate(overrides) if ov and ov.get("id") == building_id), -1)
    if target_idx == -1:
        raise HTTPException(status_code=404, detail=f"Building '{building_id}' not found on profile '{profile_ref}'.")

    ov = dict(overrides[target_idx])
    spec = dict(ov.get("building") or {})
    if spec.get("mode") != "custom_mesh" or not spec.get("mesh_vertices"):
        raise HTTPException(status_code=422, detail=f"Building '{building_id}' is not a custom_mesh roof.")

    cur_anchor = list(spec.get("anchor_lng_lat") or _ring_centroid(ov.get("polygon")) or [0.0, 0.0])
    if payload.anchor_lng_lat is not None:
        lon, lat = float(payload.anchor_lng_lat[0]), float(payload.anchor_lng_lat[1])
        if not (math.isfinite(lon) and math.isfinite(lat) and -180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
            raise HTTPException(status_code=422, detail="anchor_lng_lat must be valid WGS84 [lon, lat].")
        cur_anchor = [lon, lat]

    if payload.offset_east_m != 0.0 or payload.offset_north_m != 0.0:
        m_per_lon = max(1e-6, METERS_PER_DEG_LAT * math.cos(math.radians(cur_anchor[1])))
        cur_anchor[0] += float(payload.offset_east_m) / m_per_lon
        cur_anchor[1] += float(payload.offset_north_m) / METERS_PER_DEG_LAT

    if payload.rotation_deg is not None:
        spec["rotation_deg"] = float(payload.rotation_deg) % 360.0
    if payload.scale is not None:
        spec["scale"] = float(payload.scale)
    if payload.scale_z is not None:
        spec["scale_z"] = bool(payload.scale_z)
    if payload.eave_offset_m is not None:
        spec["eave_offset_m"] = float(payload.eave_offset_m)

    spec["anchor_lng_lat"] = [round(cur_anchor[0], 7), round(cur_anchor[1], 7)]
    ring, bbox = compute_mesh_footprint_wgs84(
        spec["mesh_vertices"],
        spec["anchor_lng_lat"],
        rotation_deg=spec.get("rotation_deg", 0.0),
        scale=spec.get("scale", 1.0),
        hull_indices=spec.get("mesh_hull_indices"),
        faces=spec.get("mesh_faces"),
    )
    ov["polygon"] = ring
    ov["bbox"] = bbox
    ov["building"] = spec
    overrides[target_idx] = ov
    updated_profile["shadeOverrides"] = overrides
    updated_profile["updatedAt"] = int(time.time() * 1000)

    _enforce_json_size(updated_profile, MAX_PROFILE_JSON_BYTES, "profile")
    store.upsert_profile(email, updated_profile)
    return {
        "email": email,
        "profile_id": updated_profile.get("id"),
        "building_id": building_id,
        "override": ov,
    }
