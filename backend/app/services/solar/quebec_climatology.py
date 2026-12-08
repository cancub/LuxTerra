"""
Quebec monthly solar climatology and winter snow-soiling model.

Calibrated against Environment & Climate Change Canada (ECCC) climate normals
and Natural Resources Canada (NRCan) PV potential maps for Quebec regions
(Montréal/Montérégie, Laurentians/Outaouais, Québec/Charlevoix, Saguenay/Abitibi).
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
# calibrated for our Kasten-Czeplak cloud transmittance curve T_GHI(c) = 1 - 0.82 * c^2.4
# so unshaded south-facing panels at optimal fixed tilt match NRCan ~1,150-1,220 kWh/kWp/yr.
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
# for Laurentians / Southern Quebec (~3.4 kPa snow load).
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
class QuebecClimateProfile:
    zone_name: str
    snow_load_kpa: float
    monthly_cloud_cover: Tuple[float, ...]
    monthly_snow_loss_base: Tuple[float, ...]


def get_quebec_climate_profile(lat: float, lon: float) -> QuebecClimateProfile:
    """
    Returns a latitude/longitude-calibrated Quebec climate profile with monthly
    cloud cover and baseline snow-soiling factors.
    """
    if lat >= 48.0:
        zone = "Northern Quebec / Saguenay–Abitibi"
        snow_kpa = 4.2
        cloud_offset = 0.03
        snow_scale = 1.20
    elif lat >= 46.6:
        zone = "Québec / Charlevoix / Mauricie"
        snow_kpa = 3.8
        cloud_offset = 0.02
        snow_scale = 1.12
    elif lat >= 45.65 and lon <= -73.7:
        zone = "Laurentians / Outaouais"
        snow_kpa = 3.6
        cloud_offset = 0.01
        snow_scale = 1.06
    else:
        zone = "Montréal / Montérégie / Estrie"
        snow_kpa = 3.1
        cloud_offset = -0.02
        snow_scale = 0.90

    clouds = tuple(
        round(min(0.85, max(0.35, c + cloud_offset)), 3)
        for c in _BASE_MONTHLY_CLOUD_COVER
    )
    snow = tuple(
        round(min(0.45, max(0.0, s * snow_scale)), 4)
        for s in _BASE_MONTHLY_SNOW_LOSS_35DEG
    )
    return QuebecClimateProfile(
        zone_name=zone,
        snow_load_kpa=snow_kpa,
        monthly_cloud_cover=clouds,
        monthly_snow_loss_base=snow,
    )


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

    # Tilt shedding multiplier: 1.0 at 35 deg, ~0.48 at 60 deg, ~1.45 at 15 deg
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
) -> Tuple[QuebecClimateProfile, List[float], List[float]]:
    """
    Returns (climate_profile, monthly_cloud_cover[12], monthly_snow_loss_frac[12]).
    """
    profile = get_quebec_climate_profile(lat, lon)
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
