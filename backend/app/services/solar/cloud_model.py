"""
Physical cloud cover attenuation and direct/diffuse sky decomposition model.

Uses an extended Kasten-Czeplak (1980) transmittance curve for global horizontal
irradiance (GHI) combined with nonlinear direct-beam (DNI) extinction and
energy-conserving diffuse horizontal irradiance (DHI) sky-scattering:

  T_GHI(c) = 1 - 0.82 * c^2.4     (1.00 clear -> 0.18 heavy overcast/storm)
  k_dir(c) = (1 - c)^1.8          (1.00 clear -> 0.00 heavy overcast/storm)
  DNI(c)   = DNI_cs * k_dir(c)
  DHI(c)   = max(0, GHI_cs * T_GHI(c) - DNI(c) * sin(elevation))

This reproduces real-world cloud-edge diffuse enhancement under partly cloudy skies
(40-65% cover) while smoothly collapsing to 100% diffuse with zero hard shadows
under heavy overcast.
"""

from __future__ import annotations

from typing import Tuple, Union
import numpy as np

CLOUD_GHI_COEFF: float = 0.82
CLOUD_GHI_EXP: float = 2.4
CLOUD_BEAM_EXP: float = 1.8
# Hay-Davies anisotropic split: fraction of cloud-scattered beam redirected wide-angle
# into the isotropic overhead sky dome (the remaining 80% is forward-scattered circumsolar).
CLOUD_DOME_SCATTER_EFF: float = 0.20

ArrayOrFloat = Union[float, np.ndarray]


def clamp_cloud_cover(cloud_cover: float) -> float:
    """Clamp cloud cover fraction to [0.0, 1.0]."""
    return float(min(1.0, max(0.0, float(cloud_cover))))


def cloud_ghi_transmittance(cloud_cover: float) -> float:
    """Return global horizontal irradiance transmittance factor T_GHI(c) in [0.18, 1.0]."""
    c = clamp_cloud_cover(cloud_cover)
    return float(1.0 - CLOUD_GHI_COEFF * (c ** CLOUD_GHI_EXP))


def cloud_direct_transmittance(cloud_cover: float) -> float:
    """Return direct beam (DNI) transmittance factor k_dir(c) in [0.0, 1.0]."""
    c = clamp_cloud_cover(cloud_cover)
    return float((1.0 - c) ** CLOUD_BEAM_EXP)


def apply_cloud_cover_to_irradiance(
    dni_cs: ArrayOrFloat,
    dhi_cs: ArrayOrFloat,
    elevation_deg: ArrayOrFloat,
    cloud_cover: float,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Decompose clear-sky (DNI, DHI) under cloud cover fraction c in [0, 1].
    Returns (dni_cloudy, dhi_cloudy) as float64 numpy arrays.
    """
    c = clamp_cloud_cover(cloud_cover)
    dni_arr = np.asarray(dni_cs, dtype=np.float64)
    dhi_arr = np.asarray(dhi_cs, dtype=np.float64)
    if c <= 0.0:
        return dni_arr, dhi_arr

    elev_arr = np.asarray(elevation_deg, dtype=np.float64)
    sin_el = np.maximum(0.0, np.sin(np.radians(elev_arr)))
    ghi_cs = dni_arr * sin_el + dhi_arr

    t_ghi = cloud_ghi_transmittance(c)
    k_dir = cloud_direct_transmittance(c)

    dni_c = dni_arr * k_dir
    ghi_c = ghi_cs * t_ghi
    dhi_c = np.maximum(0.0, ghi_c - dni_c * sin_el)
    return dni_c, dhi_c


def decompose_anisotropic_cloud_irradiance(
    dni_cs: ArrayOrFloat,
    dhi_cs: ArrayOrFloat,
    elevation_deg: ArrayOrFloat,
    cloud_cover: float,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Hay-Davies anisotropic decomposition of horizontal irradiance under cloud cover c in [0, 1].
    Returns (bhi_beam, dhi_circumsolar, dhi_isotropic_dome):
      - bhi_beam + dhi_circumsolar travel from the solar direction (attenuated by directional shade)
      - dhi_isotropic_dome enters from the upper sky hemisphere (scaled by local 3D SVF)
      - bhi_beam + dhi_circumsolar + dhi_isotropic_dome == GHI_cs * T_GHI(c)
    """
    c = clamp_cloud_cover(cloud_cover)
    dni_arr = np.asarray(dni_cs, dtype=np.float64)
    dhi_arr = np.asarray(dhi_cs, dtype=np.float64)
    elev_arr = np.asarray(elevation_deg, dtype=np.float64)
    sin_el = np.maximum(0.0, np.sin(np.radians(elev_arr)))
    bhi_cs = dni_arr * sin_el
    if c <= 0.0:
        return bhi_cs, np.zeros_like(bhi_cs), dhi_arr

    t_ghi = cloud_ghi_transmittance(c)
    k_dir = cloud_direct_transmittance(c)

    bhi_beam = bhi_cs * k_dir
    delta_cloud = np.maximum(0.0, bhi_cs * (t_ghi - k_dir))
    dhi_iso = dhi_arr * t_ghi + CLOUD_DOME_SCATTER_EFF * delta_cloud
    dhi_circum = (1.0 - CLOUD_DOME_SCATTER_EFF) * delta_cloud
    return bhi_beam, dhi_circum, dhi_iso
