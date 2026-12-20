"""
FastAPI router for solar potential and terrain occlusion simulation.
"""

import asyncio
import logging
import threading
import time
import weakref
from typing import Any, Callable, TypeVar
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from ..schemas.simulate import (
    SimulateRequest,
    SimulateResponse,
    AnnualSimulateRequest,
    AnnualSimulateResponse,
)
from ..interfaces.elevation_source import ElevationProvider
from ..interfaces.solar_engine import SolarEngine
from ..interfaces.occlusion_engine import OcclusionEngine

from ..dependencies import (
    get_elevation_provider,
    get_solar_engine,
    get_occlusion_engine,
)
from ..services.simulator import SimulationCancelledError, SimulationOrchestrator
from ..telemetry import (
    record_span_exception,
    set_active_span_attributes,
    simulation_area_histogram,
    simulation_duration_histogram,
    simulations_counter,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["Simulation"])

_T = TypeVar("_T")
_SIMULATION_LOOP_LOCKS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = (
    weakref.WeakKeyDictionary()
)


def _get_simulation_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    lock = _SIMULATION_LOOP_LOCKS.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _SIMULATION_LOOP_LOCKS[loop] = lock
    return lock


async def _run_serialized_with_disconnect_cancel(
    raw_request: Request,
    fn: Callable[..., _T],
    *args: Any,
) -> _T:
    """
    Serialize full simulation memory allocations (elevation rasters, NumPy grids,
    GPU raymarching, and base64 payload encoding) to one in-flight request at a time,
    and abort immediately when the HTTP client disconnects (e.g. rapid Undo/Redo).
    """
    if await raw_request.is_disconnected():
        raise SimulationCancelledError("Client disconnected before acquiring simulation lock")

    async with _get_simulation_lock():
        if await raw_request.is_disconnected():
            raise SimulationCancelledError("Client disconnected while waiting for simulation lock")

        cancel_event = threading.Event()

        async def _watch_disconnect() -> None:
            while not cancel_event.is_set():
                await asyncio.sleep(0.15)
                try:
                    if await raw_request.is_disconnected():
                        cancel_event.set()
                        return
                except Exception:
                    return

        watcher = asyncio.create_task(_watch_disconnect())
        try:
            return await asyncio.to_thread(fn, *args, cancel_event)
        finally:
            cancel_event.set()
            watcher.cancel()
            try:
                await watcher
            except asyncio.CancelledError:
                pass


@router.post(
    "/simulate",
    response_model=SimulateResponse,
    status_code=status.HTTP_200_OK,
    summary="Full-Day Solar and Terrain Shadow Batch Simulation",
    description=(
        "Precalculates the 24-hour timeseries of solar irradiance, GPU terrain shadow masks, "
        "and usable electrical generation (kW) for any patch up to 100,000 m² in Quebec."
    )
)
async def simulate(
    request: SimulateRequest,
    raw_request: Request,
    elevation_provider: ElevationProvider = Depends(get_elevation_provider),
    solar_engine: SolarEngine = Depends(get_solar_engine),
    occlusion_engine: OcclusionEngine = Depends(get_occlusion_engine),
) -> Any:
    """
    Executes full-day batch simulation.
    """
    orchestrator = SimulationOrchestrator(
        elevation_provider=elevation_provider,
        solar_engine=solar_engine,
        occlusion_engine=occlusion_engine,
    )

    start_ms = time.perf_counter() * 1000.0
    canopy_mode = str(getattr(request, "canopy_mode", "seasonal") or "seasonal")
    try:
        response = await _run_serialized_with_disconnect_cancel(
            raw_request,
            orchestrator.run_simulation,
            request,
        )
        duration_ms = time.perf_counter() * 1000.0 - start_ms
        area_m2 = float(getattr(response.metadata, "patch_area_m2", 0.0) or 0.0)
        simulations_counter.add(1, {"outcome": "success", "canopy_mode": canopy_mode})
        simulation_duration_histogram.record(duration_ms, {"outcome": "success", "canopy_mode": canopy_mode})
        if area_m2 > 0:
            simulation_area_histogram.record(area_m2, {"canopy_mode": canopy_mode})
        set_active_span_attributes({
            "luxterra.simulation.area_m2": area_m2,
            "luxterra.simulation.canopy_mode": canopy_mode,
            "luxterra.simulation.cloud_cover": float(request.cloud_cover),
            "luxterra.simulation.duration_ms": round(duration_ms, 2),
        })
        return response
    except SimulationCancelledError:
        simulations_counter.add(1, {"outcome": "cancelled", "canopy_mode": canopy_mode})
        logger.info("Simulation cancelled: client disconnected")
        return Response(status_code=499)
    except FileNotFoundError as e:
        simulations_counter.add(1, {"outcome": "not_found", "canopy_mode": canopy_mode})
        logger.warning(f"Elevation data not found: {e}")
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e)
        )
    except ValueError as e:
        simulations_counter.add(1, {"outcome": "validation_error", "canopy_mode": canopy_mode})
        logger.warning(f"Validation error in simulation request: {e}")
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(e)
        )
    except Exception as e:
        simulations_counter.add(1, {"outcome": "error", "canopy_mode": canopy_mode})
        record_span_exception(e)
        logger.error(f"Unexpected error during simulation: {e}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Simulation failed due to an internal error."
        )


@router.post(
    "/simulate/annual",
    response_model=AnnualSimulateResponse,
    status_code=status.HTTP_200_OK,
    summary="12-Month Climatology-Weighted Site-Specific Annual Yield Simulation",
    description=(
        "Simulates 12 monthly representative days using the site's actual HRDEM LiDAR DTM/DSM, "
        "seasonal canopy phenology, shade overrides, row self-shading, and Quebec monthly cloud "
        "and winter snow-soiling climatology."
    ),
)
async def simulate_annual(
    request: AnnualSimulateRequest,
    raw_request: Request,
    elevation_provider: ElevationProvider = Depends(get_elevation_provider),
    solar_engine: SolarEngine = Depends(get_solar_engine),
    occlusion_engine: OcclusionEngine = Depends(get_occlusion_engine),
) -> Any:
    orchestrator = SimulationOrchestrator(
        elevation_provider=elevation_provider,
        solar_engine=solar_engine,
        occlusion_engine=occlusion_engine,
    )
    start_ms = time.perf_counter() * 1000.0
    try:
        response = await _run_serialized_with_disconnect_cancel(
            raw_request,
            orchestrator.run_annual_simulation,
            request,
        )
        duration_ms = time.perf_counter() * 1000.0 - start_ms
        set_active_span_attributes({
            "luxterra.annual.year": request.year,
            "luxterra.annual.tilt_strategy": request.tilt_strategy,
            "luxterra.annual.snow_loss_mode": request.snow_loss_mode,
            "luxterra.annual.specific_yield": response.specific_yield_kwh_per_kwp,
            "luxterra.annual.duration_ms": round(duration_ms, 2),
        })
        return response
    except SimulationCancelledError:
        logger.info("Annual simulation cancelled: client disconnected")
        return Response(status_code=499)
    except FileNotFoundError as e:
        logger.warning(f"Elevation data not found for annual simulation: {e}")
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e))
    except ValueError as e:
        logger.warning(f"Validation error in annual simulation request: {e}")
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(e))
    except Exception as e:
        record_span_exception(e)
        logger.error(f"Unexpected error during annual simulation: {e}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Annual simulation failed due to an internal error.",
        )
