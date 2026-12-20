"""
FastAPI application entrypoint for LuxTerra.
"""

from contextlib import asynccontextmanager
from functools import lru_cache
from pathlib import Path
from fastapi import FastAPI, Depends
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from .config import AppConfig, get_config
from .services.occlusion.factory import is_gpu_available
from .routers.simulate import router as simulate_router
from .routers.elevation import router as elevation_router
from .routers.telemetry import router as telemetry_router
from .routers.site import router as site_router, close_site_http_client
from .routers.profiles import router as profiles_router
from .telemetry import init_telemetry, shutdown_telemetry

cfg = get_config()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await close_site_http_client()
    shutdown_telemetry()


app = FastAPI(
    title=cfg.app_title,
    version=cfg.app_version,
    description="High-resolution Quebec solar potential and geological terrain-shadow simulation API.",
    lifespan=lifespan,
)

init_telemetry(app)

app.add_middleware(GZipMiddleware, minimum_size=4096, compresslevel=1)
app.add_middleware(
    CORSMiddleware,
    allow_origins=cfg.cors_origins,
    allow_credentials=("*" not in cfg.cors_origins),
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_security_headers(request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return response

app.include_router(simulate_router)
app.include_router(elevation_router)
app.include_router(telemetry_router)
app.include_router(site_router)
app.include_router(profiles_router)


@lru_cache(maxsize=1)
def _get_gpu_status() -> tuple[bool, str | None]:
    """Cache static GPU availability and device name across /api/health probes."""
    gpu_active = is_gpu_available()
    device_name = None
    if gpu_active:
        try:
            import cupy as cp
            device_name = cp.cuda.runtime.getDeviceProperties(0)['name'].decode('utf-8')
        except Exception:
            device_name = "NVIDIA CUDA Device"
    return gpu_active, device_name


@app.get("/api/health", tags=["System"])
def health_check(app_cfg: AppConfig = Depends(get_config)):
    """
    Health check returning system status, version, and GPU acceleration status.
    """
    gpu_active, device_name = _get_gpu_status()

    return {
        "status": "ok",
        "app": app_cfg.app_title,
        "version": app_cfg.app_version,
        "gpu_available": gpu_active,
        "gpu_device": device_name,
        "max_patch_area_m2": app_cfg.max_patch_area_m2,
        "default_buffer_meters": app_cfg.default_buffer_meters
    }


# Serve production frontend static assets if built
FRONTEND_DIST_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if FRONTEND_DIST_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST_DIR), html=True), name="frontend")
