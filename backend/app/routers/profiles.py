"""
FastAPI router for email-linked user sessions and saved site profiles.
"""

import json
from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Depends, HTTPException, Path as FastAPIPath, Request
from pydantic import BaseModel, Field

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
