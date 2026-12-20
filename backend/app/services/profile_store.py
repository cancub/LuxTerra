"""
SQLite-backed per-email session and saved-profile store for LuxTerra.
Links saved solar site profiles, active profile ID, and app state to the
authenticated user's email (from Traefik/oauth2-proxy X-Auth-Request-Email).
"""

import json
import math
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional


DEFAULT_DB_PATH = str(
    Path(__file__).resolve().parents[3] / "data" / "profiles" / "luxterra_profiles.db"
)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _parse_ts_ms(val: Any, fallback: int = 0) -> int:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if math.isfinite(val):
            return int(val)
        return fallback
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return fallback
        try:
            return int(float(s))
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            return fallback
    return fallback


def _profile_timestamp(p: Dict[str, Any]) -> int:
    for key in ("updatedAt", "createdAt"):
        ts = _parse_ts_ms(p.get(key), -1)
        if ts >= 0:
            return ts
    return 0


def _bbox_signature(p: Dict[str, Any]) -> Optional[tuple]:
    bbox = p.get("bbox")
    if isinstance(bbox, list) and len(bbox) == 4:
        try:
            return tuple(round(float(v), 5) for v in bbox)
        except (TypeError, ValueError):
            return None
    ctx = p.get("contextBbox")
    if isinstance(ctx, list) and len(ctx) == 4:
        try:
            return tuple(round(float(v), 5) for v in ctx)
        except (TypeError, ValueError):
            return None
    return None


class ProfileStore:
    """Thread-safe SQLite persistence for per-email LuxTerra sessions."""

    def __init__(self, db_path: Optional[str] = None):
        self.db_path = db_path or os.getenv("LUXTERRA_PROFILE_DB_PATH", DEFAULT_DB_PATH)
        self._lock = threading.RLock()
        self._init_db()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        db_dir = os.path.dirname(self.db_path)
        if db_dir:
            os.makedirs(db_dir, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS profiles (
                        email TEXT NOT NULL,
                        id TEXT NOT NULL,
                        name TEXT NOT NULL DEFAULT '',
                        payload_json TEXT NOT NULL,
                        updated_at INTEGER NOT NULL DEFAULT 0,
                        created_at INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY (email, id)
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS user_state (
                        email TEXT PRIMARY KEY,
                        active_view_id TEXT,
                        app_state_json TEXT,
                        updated_at INTEGER NOT NULL DEFAULT 0
                    )
                    """
                )
                conn.commit()

    def get_session(self, email: str) -> Dict[str, Any]:
        norm_email = (email or "local@localhost").strip().lower()
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT payload_json FROM profiles WHERE email = ? ORDER BY updated_at DESC, created_at DESC",
                    (norm_email,),
                ).fetchall()
                profiles: List[Dict[str, Any]] = []
                for row in rows:
                    try:
                        profiles.append(json.loads(row["payload_json"]))
                    except json.JSONDecodeError:
                        continue

                state_row = conn.execute(
                    "SELECT active_view_id, app_state_json FROM user_state WHERE email = ?",
                    (norm_email,),
                ).fetchone()
                active_view_id = state_row["active_view_id"] if state_row else None
                app_state = None
                if state_row and state_row["app_state_json"]:
                    try:
                        app_state = json.loads(state_row["app_state_json"])
                    except json.JSONDecodeError:
                        app_state = None

                return {
                    "email": norm_email,
                    "profiles": profiles,
                    "active_view_id": active_view_id,
                    "app_state": app_state,
                }

    def upsert_profile(self, email: str, profile: Dict[str, Any]) -> Dict[str, Any]:
        norm_email = (email or "local@localhost").strip().lower()
        pid = str(profile.get("id") or "").strip()
        if not pid:
            raise ValueError("Profile must have a non-empty 'id'.")
        now = _now_ms()
        clean = dict(profile)
        clean["id"] = pid
        created_at = _parse_ts_ms(clean.get("createdAt"), now)
        updated_at = _parse_ts_ms(clean.get("updatedAt"), created_at)
        clean["createdAt"] = created_at
        clean["updatedAt"] = updated_at
        name = str(clean.get("name") or "")

        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO profiles (email, id, name, payload_json, updated_at, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(email, id) DO UPDATE SET
                        name = excluded.name,
                        payload_json = excluded.payload_json,
                        updated_at = excluded.updated_at,
                        created_at = MIN(profiles.created_at, excluded.created_at)
                    """,
                    (norm_email, pid, name, json.dumps(clean), updated_at, created_at),
                )
                conn.commit()
        return clean

    def delete_profile(self, email: str, profile_id: str) -> bool:
        norm_email = (email or "local@localhost").strip().lower()
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    "DELETE FROM profiles WHERE email = ? AND id = ?",
                    (norm_email, profile_id),
                )
                conn.execute(
                    "UPDATE user_state SET active_view_id = NULL WHERE email = ? AND active_view_id = ?",
                    (norm_email, profile_id),
                )
                conn.commit()
                return cur.rowcount > 0

    def update_state(
        self,
        email: str,
        active_view_id: Optional[str] = None,
        has_active_view_id: bool = False,
        app_state: Optional[Dict[str, Any]] = None,
        has_app_state: bool = False,
    ) -> Dict[str, Any]:
        norm_email = (email or "local@localhost").strip().lower()
        now = _now_ms()
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT active_view_id, app_state_json FROM user_state WHERE email = ?",
                    (norm_email,),
                ).fetchone()
                cur_active = row["active_view_id"] if row else None
                cur_app_json = row["app_state_json"] if row else None

                next_active = active_view_id if has_active_view_id else cur_active
                next_app_json = json.dumps(app_state) if has_app_state else cur_app_json

                conn.execute(
                    """
                    INSERT INTO user_state (email, active_view_id, app_state_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(email, active_view_id) DO NOTHING
                    """,
                    (norm_email, next_active, next_app_json, now),
                ) if False else conn.execute(
                    """
                    INSERT INTO user_state (email, active_view_id, app_state_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(email) DO UPDATE SET
                        active_view_id = excluded.active_view_id,
                        app_state_json = excluded.app_state_json,
                        updated_at = excluded.updated_at
                    """,
                    (norm_email, next_active, next_app_json, now),
                )
                conn.commit()
        return self.get_session(norm_email)

    def merge_session(
        self,
        email: str,
        incoming_profiles: List[Dict[str, Any]],
        incoming_active_view_id: Optional[str] = None,
        incoming_app_state: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Merge a device's localStorage profiles & state into the email's backend session.
        Deduplicates by profile ID (newer timestamp wins, preserving thumbnails/location)
        and by identical (lowercase name, bbox) signature.
        """
        norm_email = (email or "local@localhost").strip().lower()
        with self._lock:
            existing = self.get_session(norm_email)
            by_id: Dict[str, Dict[str, Any]] = {}
            sig_to_id: Dict[tuple, str] = {}

            for p in existing["profiles"]:
                pid = str(p.get("id") or "").strip()
                if not pid:
                    continue
                by_id[pid] = dict(p)
                sig = (str(p.get("name") or "").strip().lower(), _bbox_signature(p))
                if sig[0] and sig[1] is not None:
                    sig_to_id[sig] = pid

            for raw in incoming_profiles or []:
                if not isinstance(raw, dict):
                    continue
                pid = str(raw.get("id") or "").strip()
                if not pid:
                    continue
                inc = dict(raw)
                sig = (str(inc.get("name") or "").strip().lower(), _bbox_signature(inc))
                matched_id = pid if pid in by_id else sig_to_id.get(sig)

                if matched_id and matched_id in by_id:
                    cur = by_id[matched_id]
                    if _profile_timestamp(inc) > _profile_timestamp(cur):
                        merged = {**cur, **inc, "id": matched_id}
                        if not merged.get("thumbnail") and cur.get("thumbnail"):
                            merged["thumbnail"] = cur["thumbnail"]
                        if not merged.get("location") and cur.get("location"):
                            merged["location"] = cur["location"]
                        by_id[matched_id] = merged
                    else:
                        if not cur.get("thumbnail") and inc.get("thumbnail"):
                            cur["thumbnail"] = inc["thumbnail"]
                        if not cur.get("location") and inc.get("location"):
                            cur["location"] = inc["location"]
                else:
                    by_id[pid] = inc
                    if sig[0] and sig[1] is not None:
                        sig_to_id[sig] = pid

            merged_list = sorted(by_id.values(), key=_profile_timestamp, reverse=True)

            with self._connect() as conn:
                for p in merged_list:
                    pid = str(p["id"])
                    now = _now_ms()
                    created_at = _parse_ts_ms(p.get("createdAt"), now)
                    updated_at = _parse_ts_ms(p.get("updatedAt"), created_at)
                    p["createdAt"] = created_at
                    p["updatedAt"] = updated_at
                    conn.execute(
                        """
                        INSERT INTO profiles (email, id, name, payload_json, updated_at, created_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT(email, id) DO UPDATE SET
                            name = excluded.name,
                            payload_json = excluded.payload_json,
                            updated_at = excluded.updated_at,
                            created_at = MIN(profiles.created_at, excluded.created_at)
                        """,
                        (norm_email, pid, str(p.get("name") or ""), json.dumps(p), updated_at, created_at),
                    )

                merged_ids = {str(p["id"]) for p in merged_list}
                next_active = existing["active_view_id"]
                if not next_active or next_active not in merged_ids:
                    if incoming_active_view_id and incoming_active_view_id in merged_ids:
                        next_active = incoming_active_view_id
                    elif merged_list:
                        next_active = str(merged_list[0]["id"])
                    else:
                        next_active = None

                next_app_state = existing["app_state"] if existing["app_state"] is not None else incoming_app_state
                conn.execute(
                    """
                    INSERT INTO user_state (email, active_view_id, app_state_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(email) DO UPDATE SET
                        active_view_id = excluded.active_view_id,
                        app_state_json = excluded.app_state_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        norm_email,
                        next_active,
                        json.dumps(next_app_state) if next_app_state is not None else None,
                        _now_ms(),
                    ),
                )
                conn.commit()

        return self.get_session(norm_email)


@lru_cache(maxsize=1)
def get_profile_store() -> ProfileStore:
    return ProfileStore()
