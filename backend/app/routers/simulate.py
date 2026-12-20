"""
FastAPI router for solar potential and terrain occlusion simulation.
"""

import logging
import time
from fastapi import APIRouter, Depends, HTTPException, status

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
from ..services.simulator import SimulationOrchestrator
from ..telemetry import (
    record_span_exception,
    set_active_span_attributes,
    simulation_area_histogram,
    simulation_duration_histogram,
    simulations_counter,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["Simulation"])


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
def simulate(
    request: SimulateRequest,
    elevation_provider: ElevationProvider = Depends(get_elevation_provider),
    solar_engine: SolarEngine = Depends(get_solar_engine),
    occlusion_engine: OcclusionEngine = Depends(get_occlusion_engine),
) -> SimulateResponse:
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
        response = orchestrator.run_simulation(request)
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
def simulate_annual(
    request: AnnualSimulateRequest,
    elevation_provider: ElevationProvider = Depends(get_elevation_provider),
    solar_engine: SolarEngine = Depends(get_solar_engine),
    occlusion_engine: OcclusionEngine = Depends(get_occlusion_engine),
) -> AnnualSimulateResponse:
    orchestrator = SimulationOrchestrator(
        elevation_provider=elevation_provider,
        solar_engine=solar_engine,
        occlusion_engine=occlusion_engine,
    )
    start_ms = time.perf_counter() * 1000.0
    try:
        response = orchestrator.run_annual_simulation(request)
        duration_ms = time.perf_counter() * 1000.0 - start_ms
        set_active_span_attributes({
            "luxterra.annual.year": request.year,
            "luxterra.annual.tilt_strategy": request.tilt_strategy,
            "luxterra.annual.snow_loss_mode": request.snow_loss_mode,
            "luxterra.annual.specific_yield": response.specific_yield_kwh_per_kwp,
            "luxterra.annual.duration_ms": round(duration_ms, 2),
        })
        return response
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
