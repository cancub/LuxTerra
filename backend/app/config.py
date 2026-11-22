"""
Centralized application configuration and injectable simulation defaults.
"""

import os
from typing import List
from pydantic import BaseModel, Field


def _default_cors_origins() -> List[str]:
    raw = os.getenv("LUXTERRA_CORS_ORIGINS", "")
    if raw.strip():
        return [o.strip() for o in raw.split(",") if o.strip()]
    return [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:8000",
        "http://127.0.0.1:8000",
    ]


class AppConfig(BaseModel):
    """
    Configuration parameters for LuxTerra backend services.
    All numeric parameters are injectable and configurable.
    """
    app_title: str = "LuxTerra Solar & Occlusion API"
    app_version: str = "1.0.0"

    # Geographic and DTM limits
    max_patch_area_m2: float = Field(
        default_factory=lambda: float(os.getenv("LUXTERRA_MAX_PATCH_AREA_M2", "100000.0"))
    )
    max_context_area_m2: float = Field(
        default_factory=lambda: float(os.getenv("LUXTERRA_MAX_CONTEXT_AREA_M2", "300000.0"))
    )
    default_buffer_meters: float = 1000.0

    # CORS (override with LUXTERRA_CORS_ORIGINS env var in production if cross-origin access is needed)
    cors_origins: List[str] = Field(default_factory=_default_cors_origins)


# Singleton default config instance
config = AppConfig()


def get_config() -> AppConfig:
    """Dependency provider for application configuration."""
    return config
