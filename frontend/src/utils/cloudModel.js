/**
 * Cloud cover & weather attenuation model for solar PV generation.
 * Matches backend/app/services/solar/cloud_model.py (extended Kasten-Czeplak + beam/diffuse decomposition):
 *
 *   T_GHI(c) = 1 - 0.82 * c^2.4     (1.00 clear -> 0.18 heavy overcast/storm)
 *   k_dir(c) = (1 - c)^1.8          (1.00 clear -> 0.00 heavy overcast/storm)
 *   DNI(c)   = DNI_cs * k_dir(c)
 *   DHI(c)   = max(0, GHI_cs * T_GHI(c) - DNI(c) * sin(elevation))
 */

import { base64ToBytes } from './maskDecoder.js';

export const CLOUD_GHI_COEFF = 0.82;
export const CLOUD_GHI_EXP = 2.4;
export const CLOUD_BEAM_EXP = 1.8;
// Hay-Davies anisotropic split: 20% of cloud-scattered beam is redirected wide-angle
// into the overhead isotropic sky dome; 80% remains circumsolar along the solar direction.
export const CLOUD_DOME_SCATTER_EFF = 0.20;

export const CLOUD_LEVELS = [
  {
    pct: 0,
    value: 0.0,
    label: 'Clear Sky',
    shortLabel: 'Clear',
    icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.5" fill="currentColor" fill-opacity="0.25"></circle><line x1="12" y1="2" x2="12" y2="4.5"></line><line x1="12" y1="19.5" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="6.7" y2="6.7"></line><line x1="17.3" y1="17.3" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="4.5" y2="12"></line><line x1="19.5" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="6.7" y2="17.3"></line><line x1="17.3" y1="6.7" x2="19.07" y2="4.93"></line></svg>`
  },
  {
    pct: 25,
    value: 0.25,
    label: 'Mostly Clear',
    shortLabel: 'Few',
    icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v2"></path><path d="M4.93 4.93l1.41 1.41"></path><path d="M20 12h2"></path><path d="M19.07 4.93l-1.41 1.41"></path><path d="M15.95 12.6A4 4 0 0 0 9.2 8.7"></path><path d="M13 21H7a4 4 0 0 1-.8-7.92A4.5 4.5 0 0 1 15 14a3.5 3.5 0 0 1-2 7z" fill="currentColor" fill-opacity="0.18"></path></svg>`
  },
  {
    pct: 50,
    value: 0.5,
    label: 'Partly Cloudy',
    shortLabel: 'Partly',
    icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v1.8"></path><path d="M5.6 5.6l1.2 1.2"></path><path d="M18.4 5.6l-1.2 1.2"></path><path d="M8.5 10.5a3.5 3.5 0 0 1 6.7-1.4"></path><path d="M17.5 19H7a4 4 0 0 1-.5-7.97A5 5 0 0 1 16.3 12 3.5 3.5 0 0 1 17.5 19z" fill="currentColor" fill-opacity="0.22"></path></svg>`
  },
  {
    pct: 75,
    value: 0.75,
    label: 'Mostly Cloudy',
    shortLabel: 'Cloudy',
    icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H7a4.5 4.5 0 0 1-.6-8.96A5.5 5.5 0 0 1 17 11a4 4 0 0 1 .5 8z" fill="currentColor" fill-opacity="0.28"></path></svg>`
  },
  {
    pct: 100,
    value: 1.0,
    label: 'Heavy Overcast',
    shortLabel: 'Overcast',
    icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 16H7a4 4 0 0 1-.6-7.95A5.2 5.2 0 0 1 16.5 9a3.5 3.5 0 0 1 1 7z" fill="currentColor" fill-opacity="0.35"></path><line x1="8" y1="19" x2="7" y2="21.5"></line><line x1="12.5" y1="19" x2="11.5" y2="21.5"></line><line x1="17" y1="19" x2="16" y2="21.5"></line></svg>`
  }
];

export function clampCloudCover(cloudCover) {
  const n = Number(cloudCover);
  if (!Number.isFinite(n)) return 0.0;
  return Math.min(1.0, Math.max(0.0, n));
}

export function cloudGhiTransmittance(cloudCover) {
  const c = clampCloudCover(cloudCover);
  return 1.0 - CLOUD_GHI_COEFF * Math.pow(c, CLOUD_GHI_EXP);
}

export function cloudDirectTransmittance(cloudCover) {
  const c = clampCloudCover(cloudCover);
  return Math.pow(1.0 - c, CLOUD_BEAM_EXP);
}

export function getCloudLevelInfo(cloudCover) {
  const c = clampCloudCover(cloudCover);
  const pct = Math.round(c * 100);
  let nearest = CLOUD_LEVELS[0];
  let bestDist = Infinity;
  for (const lvl of CLOUD_LEVELS) {
    const d = Math.abs(lvl.pct - pct);
    if (d < bestDist) {
      bestDist = d;
      nearest = lvl;
    }
  }
  return { ...nearest, pct, value: c };
}

function trapezoidKwh(values, stepMinutes) {
  if (!values || values.length < 2) return 0.0;
  const dtHours = stepMinutes / 60.0;
  let sum = 0.0;
  for (let i = 0; i < values.length - 1; i++) {
    sum += 0.5 * (values[i] + values[i + 1]) * dtHours;
  }
  return sum;
}

/**
 * Computes direct/diffuse scale factors for a clear-sky TimestepMetric under cloudCover in [0, 1].
 */
export function computeTimestepCloudScales(metric, cloudCover) {
  const c = clampCloudCover(cloudCover);
  if (c <= 0.0) {
    return { dirScale: 1.0, difScale: 1.0, isoDifScale: 1.0, circumDifScale: 0.0 };
  }
  const tGhi = cloudGhiTransmittance(c);
  const kDir = cloudDirectTransmittance(c);

  const dniCs = Number(metric?.dni_w_m2) || 0.0;
  const dhiCs = Number(metric?.dhi_w_m2) || 0.0;
  if (dniCs > 1e-6 || dhiCs > 1e-6) {
    const elRad = ((Number(metric?.solar_elevation_deg) || 0.0) * Math.PI) / 180.0;
    const sinEl = Math.max(0.0, Math.sin(elRad));
    const bhiCs = dniCs * sinEl;
    const deltaCloud = Math.max(0.0, bhiCs * (tGhi - kDir));
    const dhiIso = dhiCs * tGhi + CLOUD_DOME_SCATTER_EFF * deltaCloud;
    const dhiCircum = (1.0 - CLOUD_DOME_SCATTER_EFF) * deltaCloud;
    const dhiC = dhiIso + dhiCircum;
    const difScale = dhiCs > 1e-6 ? dhiC / dhiCs : tGhi;
    const isoDifScale = dhiCs > 1e-6 ? dhiIso / dhiCs : tGhi;
    const circumDifScale = dhiCs > 1e-6 ? dhiCircum / dhiCs : 0.0;
    return { dirScale: kDir, difScale, isoDifScale, circumDifScale };
  }

  return { dirScale: kDir, difScale: tGhi, isoDifScale: tGhi, circumDifScale: 0.0 };
}

/**
 * Interpolates cloud-adaptive optimal row tilt angles and diffuse sky-view capture gain
 * for a given cloudCover in [0, 1] from layout.cloud_optimal_tilts.
 */
export function interpolateCloudOptimalLayout(layout, cloudCover) {
  if (!layout || !Array.isArray(layout.cloud_optimal_tilts) || layout.cloud_optimal_tilts.length === 0) {
    return { layout, avgTiltDeg: null, diffuseGainFactor: 1.0 };
  }
  const c = clampCloudCover(cloudCover);
  const schedule = layout.cloud_optimal_tilts;
  let e0 = schedule[0];
  let e1 = schedule[schedule.length - 1];
  for (let i = 0; i < schedule.length - 1; i++) {
    if (c >= schedule[i].cloud_cover && c <= schedule[i + 1].cloud_cover) {
      e0 = schedule[i];
      e1 = schedule[i + 1];
      break;
    }
  }
  const span = Math.max(1e-6, e1.cloud_cover - e0.cloud_cover);
  const t = Math.min(1.0, Math.max(0.0, (c - e0.cloud_cover) / span));

  const avgTiltDeg = Math.round(((1.0 - t) * e0.avg_tilt_deg + t * e1.avg_tilt_deg) * 10) / 10;
  const diffuseGainFactor = Math.max(
    1.0,
    (1.0 - t) * (e0.diffuse_gain_factor ?? 1.0) + t * (e1.diffuse_gain_factor ?? 1.0)
  );

  const rowTilts = {};
  const keys = new Set([
    ...Object.keys(e0.row_tilts || {}),
    ...Object.keys(e1.row_tilts || {}),
  ]);
  for (const k of keys) {
    const v0 = e0.row_tilts?.[k] ?? e1.row_tilts?.[k] ?? avgTiltDeg;
    const v1 = e1.row_tilts?.[k] ?? e0.row_tilts?.[k] ?? avgTiltDeg;
    rowTilts[k] = Math.round(((1.0 - t) * v0 + t * v1) * 10) / 10;
  }

  const tables = Array.isArray(layout.tables)
    ? layout.tables.map((tbl) => {
        const rKey = String(tbl.row_index);
        const newTilt = rowTilts[rKey] ?? rowTilts[tbl.row_index] ?? avgTiltDeg ?? tbl.tilt_deg;
        const slantH = tbl.slant_height_m || 4.56;
        const cosTilt = Math.cos((newTilt * Math.PI) / 180.0);
        const newDepth = Math.round(slantH * cosTilt * 100) / 100;
        let newCorners = tbl.corners_wgs84;
        if (
          Array.isArray(tbl.corners_wgs84) &&
          tbl.corners_wgs84.length === 4 &&
          Array.isArray(tbl.center_wgs84) &&
          tbl.center_wgs84.length >= 2
        ) {
          const cLat = tbl.center_wgs84[1];
          const halfDLat = (0.5 * slantH * cosTilt) / 111320.0;
          const [c0, c1, c2, c3] = tbl.corners_wgs84;
          newCorners = [
            [c0[0], Number((cLat - halfDLat).toFixed(7))],
            [c1[0], Number((cLat - halfDLat).toFixed(7))],
            [c2[0], Number((cLat + halfDLat).toFixed(7))],
            [c3[0], Number((cLat + halfDLat).toFixed(7))],
          ];
        }
        return {
          ...tbl,
          tilt_deg: newTilt,
          depth_m: newDepth,
          corners_wgs84: newCorners,
        };
      })
    : layout.tables;

  return {
    layout: {
      ...layout,
      tables,
    },
    avgTiltDeg,
    diffuseGainFactor,
  };
}

/**
 * Applies physical cloud cover attenuation to a clear-sky SimulateResponse payload
 * without needing a backend round-trip. Returns a new simulation object with updated
 * timeseries and daily_summary while sharing immutable mask/layout references.
 */
export function applyCloudCoverToSimulation(simData, cloudCover) {
  if (!simData) return null;
  const c = clampCloudCover(cloudCover);
  const baseCloud = clampCloudCover(simData.metadata?.cloud_cover || 0.0);
  if (Math.abs(c - baseCloud) < 1e-6) {
    return simData;
  }

  const { layout: adaptedLayout, avgTiltDeg, diffuseGainFactor } = interpolateCloudOptimalLayout(simData.layout, c);

  const baseTs = Array.isArray(simData.timeseries) ? simData.timeseries : [];
  const stepMin = simData.metadata?.time_step_minutes || 1;
  const kDir = cloudDirectTransmittance(c);

  const powerVals = [];
  const unshadedVals = [];
  const canopyLossVals = [];
  const selfLossVals = [];
  let peakPowerKw = 0.0;
  let peakTime = null;
  let unshadedPeakKw = 0.0;

  const timeseries = baseTs.map((m) => {
    if (!m.is_daylight) {
      powerVals.push(0.0);
      unshadedVals.push(0.0);
      canopyLossVals.push(0.0);
      selfLossVals.push(0.0);
      return m;
    }

    const { dirScale, isoDifScale, circumDifScale } = computeTimestepCloudScales(m, c);
    const baseIncident = m.incident_power_kw || 0.0;
    const baseDiffuse = m.diffuse_power_kw || 0.0;
    const baseGeoLoss = m.geological_loss_kw || 0.0;
    const baseCanopyLoss = m.canopy_loss_kw || 0.0;
    const baseSelfLoss = m.self_shading_loss_kw || 0.0;
    const baseDirectReaching = Math.max(0.0, (m.power_kw || 0.0) - baseDiffuse);
    const dirTransmittance = baseIncident > 1e-6 ? Math.min(1.0, Math.max(0.0, baseDirectReaching / baseIncident)) : 1.0;
    const effectiveDifScale = (isoDifScale + dirTransmittance * circumDifScale) * diffuseGainFactor;

    const incidentKw = Math.round(baseIncident * dirScale * 1000) / 1000;
    const diffuseKw = Math.round(baseDiffuse * effectiveDifScale * 1000) / 1000;
    const geoLossKw = Math.round(baseGeoLoss * dirScale * 1000) / 1000;
    const canopyLossKw = Math.round(baseCanopyLoss * dirScale * 1000) / 1000;
    const selfLossKw = Math.round(baseSelfLoss * dirScale * 1000) / 1000;
    const unshadedKw = Math.round((incidentKw + diffuseKw) * 1000) / 1000;
    const powerKw = Math.round(Math.max(0.0, baseDirectReaching * dirScale + diffuseKw) * 1000) / 1000;

    powerVals.push(powerKw);
    unshadedVals.push(unshadedKw);
    canopyLossVals.push(canopyLossKw);
    selfLossVals.push(selfLossKw);

    if (powerKw > peakPowerKw) {
      peakPowerKw = powerKw;
      peakTime = m.timestamp;
    }
    if (unshadedKw > unshadedPeakKw) {
      unshadedPeakKw = unshadedKw;
    }

    return {
      ...m,
      power_kw: powerKw,
      unshaded_power_kw: unshadedKw,
      incident_power_kw: incidentKw,
      diffuse_power_kw: diffuseKw,
      geological_loss_kw: geoLossKw,
      canopy_loss_kw: canopyLossKw,
      self_shading_loss_kw: selfLossKw,
      is_diffuse_only: Boolean(m.is_diffuse_only || (kDir < 0.01 && diffuseKw > 0.0)),
    };
  });

  const totalDailyKwh = trapezoidKwh(powerVals, stepMin);
  const unshadedDailyKwh = trapezoidKwh(unshadedVals, stepMin);
  const canopyLossKwh = trapezoidKwh(canopyLossVals, stepMin);
  const selfLossKwh = trapezoidKwh(selfLossVals, stepMin);

  const dailySummary = {
    ...(simData.daily_summary || {}),
    total_daily_kwh: Math.round(totalDailyKwh * 100) / 100,
    unshaded_daily_kwh: Math.round(unshadedDailyKwh * 100) / 100,
    canopy_loss_kwh: Math.round(canopyLossKwh * 100) / 100,
    canopy_loss_pct: unshadedDailyKwh > 0 ? Math.round((canopyLossKwh / unshadedDailyKwh) * 1000) / 10 : 0.0,
    self_shading_loss_kwh: Math.round(selfLossKwh * 100) / 100,
    self_shading_loss_pct: unshadedDailyKwh > 0 ? Math.round((selfLossKwh / unshadedDailyKwh) * 1000) / 10 : 0.0,
    peak_power_kw: Math.round(peakPowerKw * 1000) / 1000,
    unshaded_peak_kw: Math.round(unshadedPeakKw * 1000) / 1000,
    peak_time: peakTime || simData.daily_summary?.peak_time || null,
    ...(avgTiltDeg !== null ? { optimal_tilt_deg: avgTiltDeg } : {}),
  };

  return {
    ...simData,
    layout: adaptedLayout,
    metadata: {
      ...(simData.metadata || {}),
      cloud_cover: Math.round(c * 1000) / 1000,
      ...(avgTiltDeg !== null ? { optimal_tilt_deg: avgTiltDeg } : {}),
    },
    daily_summary: dailySummary,
    timeseries,
    clear_sky_timeseries: simData.timeseries,
  };
}

/**
 * Re-weights the spatial daily solar potential grid (0..100, 255=outside)
 * instantaneously for a given cloudCover in [0, 1].
 */
export function computeCloudWeightedSolarPotential(solarPotential, cloudCover = 0.0) {
  if (!solarPotential) return null;
  if (!solarPotential._directBytes && solarPotential.direct_ratio_u8_b64) {
    solarPotential._directBytes = base64ToBytes(solarPotential.direct_ratio_u8_b64);
  }
  if (!solarPotential._diffuseBytes && solarPotential.diffuse_svf_u8_b64) {
    solarPotential._diffuseBytes = base64ToBytes(solarPotential.diffuse_svf_u8_b64);
  }
  if (!solarPotential._basePotentialBytes && solarPotential.potential_u8_b64) {
    solarPotential._basePotentialBytes = base64ToBytes(solarPotential.potential_u8_b64);
  }

  const c = clampCloudCover(cloudCover);
  const directBytes = solarPotential._directBytes;
  const diffuseBytes = solarPotential._diffuseBytes;
  if (!directBytes || !diffuseBytes || directBytes.length !== diffuseBytes.length) {
    return solarPotential._basePotentialBytes || null;
  }

  const csDirect = Math.max(0.0, Number(solarPotential.clear_sky_direct_wh_m2) || 0.0);
  const csDiffuse = Math.max(0.0, Number(solarPotential.clear_sky_diffuse_wh_m2) || 0.0);
  const csGhi = csDirect + csDiffuse;
  if (csGhi <= 1e-6) {
    return solarPotential._basePotentialBytes || directBytes;
  }

  const tGhi = cloudGhiTransmittance(c);
  const kDir = cloudDirectTransmittance(c);
  const bhiBeam = csDirect * kDir;
  const deltaCloud = Math.max(0.0, csDirect * (tGhi - kDir));
  const dhiCircum = (1.0 - CLOUD_DOME_SCATTER_EFF) * deltaCloud;
  const dhiIso = csDiffuse * tGhi + CLOUD_DOME_SCATTER_EFF * deltaCloud;
  const wDir = (bhiBeam + dhiCircum) / csGhi;
  const wDif = dhiIso / csGhi;

  const n = directBytes.length;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const dVal = directBytes[i];
    const sVal = diffuseBytes[i];
    if (dVal === 255 || sVal === 255) {
      out[i] = 255;
    } else {
      const score = Math.round(wDir * dVal + wDif * sVal);
      out[i] = score < 0 ? 0 : score > 100 ? 100 : score;
    }
  }
  return out;
}
