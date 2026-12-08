"""
Quebec monthly solar climatology, physiographic snow-load zones, and winter snow-soiling model.

Single source of truth for regional Quebec snow load (kPa), climate zones, and
monthly cloud/snow derates shared by both Stage 2 (/api/site/constraints) and
Stage 3 (/api/simulate/annual).

Calibrated against Environment & Climate Change Canada (ECCC) climate normals,
NBCC ground snow load tables, and NRCan PV potential maps for Quebec regions.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Tuple

MONTH_LABELS: Tuple[str, ...] = (
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
)

MONTH_DAYS: Tuple[int, ...] = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)

# Baseline Southern Quebec / Laurentians monthly effective cloud cover fraction (0..1)
_BASE_MONTHLY_CLOUD_COVER: Tuple[float, ...] = (
    0.66,  # Jan
    0.60,  # Feb
    0.55,  # Mar
    0.56,  # Apr
    0.52,  # May
    0.49,  # Jun
    0.46,  # Jul
    0.48,  # Aug
    0.53,  # Sep
    0.62,  # Oct
    0.72,  # Nov
    0.70,  # Dec
)

# Baseline winter snow-soiling fractional loss at 35 deg fixed tilt (natural shedding)
_BASE_MONTHLY_SNOW_LOSS_35DEG: Tuple[float, ...] = (
    0.22,  # Jan
    0.18,  # Feb
    0.09,  # Mar
    0.02,  # Apr
    0.00,  # May
    0.00,  # Jun
    0.00,  # Jul
    0.00,  # Aug
    0.00,  # Sep
    0.00,  # Oct
    0.04,  # Nov
    0.18,  # Dec
)


@dataclass(frozen=True)
class QuebecRegionProfile:
    """Unified Quebec physiographic, snow-load, and solar climate profile."""
    climate_zone: str
    geology_zone: str
    snow_load_kpa: float
    default_bedrock_risk: str
    default_foundation: str
    default_geology_note: str
    monthly_cloud_cover: Tuple[float, ...]
    monthly_snow_loss_base: Tuple[float, ...]

    @property
    def zone_name(self) -> str:
        return self.climate_zone


# Backwards-compatible alias
QuebecClimateProfile = QuebecRegionProfile


def get_quebec_region_profile(lat: float, lon: float) -> QuebecRegionProfile:
    """
    Single source of truth for Quebec physiographic bedrock heuristic, NBCC ground snow load (kPa),
    and monthly solar cloud/snow climatology.
    """
    shield_lat_boundary = 45.65 + (lon - (-74.35)) * 0.39
    appalachian_lat_boundary = 45.15 + (lon - (-73.2)) * 0.42

    if lat > shield_lat_boundary or lat >= 47.0:
        geology_zone = "Canadian Shield / Laurentians"
        default_risk = "high"
        default_foundation = "rock_anchors"
        default_note = (
            "Shallow Precambrian Shield bedrock is common; budget for rock anchors "
            "or hoe-ramming during trenching."
        )
        if lat >= 48.0:
            climate_zone = "Northern Quebec / Saguenay–Abitibi"
            snow_kpa = 4.6
            cloud_offset = 0.03
            snow_scale = 1.22
        elif lat >= 46.5:
            climate_zone = "Québec / Charlevoix / Mauricie"
            snow_kpa = 4.2
            cloud_offset = 0.02
            snow_scale = 1.14
        else:
            climate_zone = "Laurentians / Outaouais"
            snow_kpa = 3.8
            cloud_offset = 0.01
            snow_scale = 1.06
    elif lat < appalachian_lat_boundary and lon > -73.1:
        geology_zone = "Appalachians / Estrie"
        climate_zone = "Appalachians / Estrie–Beauce"
        snow_kpa = 3.2 if lon < -70.0 else 3.9
        default_risk = "moderate"
        default_foundation = "helical_piles"
        default_note = (
            "Glacial till over hilly bedrock; helical piles or driven posts work in most "
            "lots with localized rock risk."
        )
        cloud_offset = 0.00
        snow_scale = 0.98 if lon < -70.0 else 1.10
    else:
        geology_zone = "St. Lawrence Lowlands"
        climate_zone = (
            "Montréal / Montérégie" if lon < -72.5 else "Québec / Centre-du-Québec"
        )
        snow_kpa = 2.6 if lon < -73.0 else 3.1
        default_risk = "low"
        default_foundation = "helical_piles"
        default_note = (
            "Deep clay, sand, and glacial till soils; standard helical piles and soil "
            "trenching are typically feasible."
        )
        cloud_offset = -0.02 if lon < -73.0 else 0.00
        snow_scale = 0.88 if lon < -73.0 else 0.96

    clouds = tuple(
        round(min(0.85, max(0.35, c + cloud_offset)), 3)
        for c in _BASE_MONTHLY_CLOUD_COVER
    )
    snow = tuple(
        round(min(0.45, max(0.0, s * snow_scale)), 4)
        for s in _BASE_MONTHLY_SNOW_LOSS_35DEG
    )
    return QuebecRegionProfile(
        climate_zone=climate_zone,
        geology_zone=geology_zone,
        snow_load_kpa=snow_kpa,
        default_bedrock_risk=default_risk,
        default_foundation=default_foundation,
        default_geology_note=default_note,
        monthly_cloud_cover=clouds,
        monthly_snow_loss_base=snow,
    )


def get_quebec_climate_profile(lat: float, lon: float) -> QuebecRegionProfile:
    """Alias returning the unified Quebec region + climate profile."""
    return get_quebec_region_profile(lat, lon)


def compute_monthly_snow_loss_fraction(
    base_snow_loss_35deg: float,
    tilt_deg: float,
    snow_loss_mode: str = "natural",
) -> float:
    """
    Adjusts winter snow-soiling fractional loss for panel tilt angle.
    Steeper tilts (>= 45-65 deg) shed snow much faster; shallow tilts (< 25 deg)
    retain snow significantly longer. Returns 0.0 when snow_loss_mode == 'cleared'.
    """
    if snow_loss_mode == "cleared" or base_snow_loss_35deg <= 0.0:
        return 0.0

    clamped_tilt = min(75.0, max(5.0, float(tilt_deg)))
    tilt_factor = max(0.25, min(1.65, 1.0 - (clamped_tilt - 35.0) * 0.021))
    return float(min(0.55, max(0.0, base_snow_loss_35deg * tilt_factor)))


def compute_fixed_annual_tilt(latitude: float) -> float:
    """
    Returns an optimal fixed annual tilt angle for Quebec latitudes,
    balancing summer insolation with winter sun angle and snow shedding.
    """
    return round(min(48.0, max(30.0, float(latitude) - 6.0)), 1)


def get_monthly_cloud_and_snow(
    lat: float,
    lon: float,
    tilts_by_month: List[float],
    snow_loss_mode: str = "natural",
) -> Tuple[QuebecRegionProfile, List[float], List[float]]:
    """
    Returns (region_profile, monthly_cloud_cover[12], monthly_snow_loss_frac[12]).
    """
    profile = get_quebec_region_profile(lat, lon)
    clouds = list(profile.monthly_cloud_cover)
    snow_losses = [
        round(
            compute_monthly_snow_loss_fraction(
                profile.monthly_snow_loss_base[i],
                tilts_by_month[i],
                snow_loss_mode=snow_loss_mode,
            ),
            4,
        )
        for i in range(12)
    ]
    return profile, clouds, snow_losses
