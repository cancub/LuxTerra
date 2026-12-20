/**
 * profileReport.js
 * Pure, self-contained HTML + SVG generator for the LuxTerra Full Profile Report
 * (Print / Save PDF & downloadable standalone HTML with embedded visuals, cost breakdown,
 * financial projection, and regulatory/logistical issue analysis).
 */

import { computeDaylightWindow } from '../components/TimeScrubber.js';

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtCad(n) {
  const v = Math.round(Number(n) || 0);
  const sign = v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-CA')}`;
}

function fmtNum(n, digits = 0) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtExactM2(val) {
  const n = Number(val) || 0;
  if (n <= 0) return '0 m²';
  if (n < 10) return `${n.toFixed(1)} m²`;
  return `${Math.round(n).toLocaleString('en-US')} m²`;
}

function getLocalIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getPeakElevationDeg(timeseries) {
  if (!Array.isArray(timeseries) || timeseries.length === 0) return null;
  let peak = -Infinity;
  for (const pt of timeseries) {
    const el = Number(pt?.solar_elevation_deg);
    if (Number.isFinite(el) && el > peak) peak = el;
  }
  return peak > 0 ? peak : null;
}

/**
 * Render a clean, print-ready SVG of a day's AC power output & shade losses
 * (clear-sky potential ceiling, terrain loss, canopy loss, actual AC power).
 */
export function buildDailyPowerCurveSvg(timeseries, { title = 'Daily Power Curve', dateLabel = '' } = {}) {
  if (!Array.isArray(timeseries) || timeseries.length < 2) {
    return '';
  }

  const win = computeDaylightWindow(timeseries, 30);
  const startIdx = win.startIdx;
  const endIdx = Math.max(startIdx + 1, win.endIdx);
  const slice = timeseries.slice(startIdx, endIdx + 1);
  if (slice.length < 2) return '';

  let maxKw = 0.5;
  let totalKwh = 0;
  let peakActualKw = 0;
  let hasSelfShading = false;
  let stepHours = 10 / 60;
  if (slice.length >= 2 && slice[0].timestamp && slice[1].timestamp) {
    const dtMs = new Date(slice[1].timestamp).getTime() - new Date(slice[0].timestamp).getTime();
    if (dtMs > 0 && dtMs < 3600000 * 4) stepHours = dtMs / 3600000;
  }

  const pts = slice.map((pt, i) => {
    const actual = Math.max(0, Number(pt.power_kw ?? pt.ac_power_kw) || 0);
    const canopyLoss = Math.max(0, Number(pt.canopy_loss_kw) || 0);
    const terrainLoss = Math.max(0, Number(pt.geological_loss_kw ?? pt.terrain_loss_kw) || 0);
    const selfShadingLoss = Math.max(0, Number(pt.self_shading_loss_kw) || 0);
    if (selfShadingLoss > 0.05) hasSelfShading = true;
    const canopyTop = actual + canopyLoss;
    const geoTop = canopyTop + terrainLoss;
    const unshaded = Math.max(geoTop + selfShadingLoss, Number(pt.unshaded_power_kw ?? pt.unshaded_ac_power_kw) || 0);
    const clearSky = Math.max(unshaded, Number(pt.clear_sky_power_kw ?? pt.clear_sky_ac_power_kw) || unshaded);
    if (clearSky > maxKw) maxKw = clearSky;
    if (actual > peakActualKw) peakActualKw = actual;
    totalKwh += actual * stepHours;
    return {
      idx: i,
      actual,
      canopyTop,
      geoTop,
      clearSky,
      time: pt.timestamp ? String(pt.timestamp).slice(11, 16) : ''
    };
  });

  const W = 540;
  const H = 165;
  const padL = 44;
  const padR = 14;
  const padT = 18;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const yMax = maxKw * 1.1;

  const xOf = (i) => padL + (i / Math.max(1, pts.length - 1)) * innerW;
  const yOf = (kw) => padT + innerH - (Math.max(0, kw) / yMax) * innerH;
  const baseY = padT + innerH;

  const buildAreaPath = (getter) => {
    const top = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(getter(p)).toFixed(1)}`).join(' ');
    return `${top} L${xOf(pts.length - 1).toFixed(1)},${baseY.toFixed(1)} L${xOf(0).toFixed(1)},${baseY.toFixed(1)} Z`;
  };
  const buildBandPath = (upperGetter, lowerGetter) => {
    const upper = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(upperGetter(p)).toFixed(1)}`).join(' ');
    const lower = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      lower.push(`L${xOf(i).toFixed(1)},${yOf(lowerGetter(pts[i])).toFixed(1)}`);
    }
    return `${upper} ${lower.join(' ')} Z`;
  };
  const buildLinePath = (getter) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(getter(p)).toFixed(1)}`).join(' ');

  const tickIndices = [0, Math.floor(pts.length * 0.25), Math.floor(pts.length * 0.5), Math.floor(pts.length * 0.75), pts.length - 1];
  const uniqueTicks = [...new Set(tickIndices)];
  const xTicksSvg = uniqueTicks.map((i) => {
    const x = xOf(i).toFixed(1);
    return `<text x="${x}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(pts[i]?.time || '')}</text>`;
  }).join('');

  const yDigits = yMax >= 20 ? 0 : 1;
  const yGridSvg = [0, 0.5, 1].map((f) => {
    const val = yMax * f;
    const y = yOf(val).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e2e8f0" stroke-width="1" />
      <text x="${padL - 6}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${val.toFixed(yDigits)}</text>
    `;
  }).join('');

  return `
    <div class="chart-card">
      <div class="chart-header">
        <div>
          <span class="chart-title">${escapeHtml(title)}</span>
          ${dateLabel ? `<span class="chart-sub"> · ${escapeHtml(dateLabel)}</span>` : ''}
        </div>
        <div class="chart-kpis">
          <span><strong>${totalKwh.toFixed(1)} kWh</strong>/day</span>
          <span>Peak <strong>${peakActualKw.toFixed(1)} kW</strong></span>
        </div>
      </div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${escapeHtml(title)}">
        ${yGridSvg}
        ${hasSelfShading ? `<path d="${buildBandPath((p) => p.clearSky, (p) => p.geoTop)}" fill="#cbd5e1" fill-opacity="0.32" />` : ''}
        <path d="${buildBandPath((p) => p.geoTop, (p) => p.canopyTop)}" fill="#94a3b8" fill-opacity="0.45" />
        <path d="${buildBandPath((p) => p.canopyTop, (p) => p.actual)}" fill="#16a34a" fill-opacity="0.32" />
        <path d="${buildAreaPath((p) => p.actual)}" fill="#ea580c" fill-opacity="0.72" />
        <path d="${buildLinePath((p) => p.clearSky)}" fill="none" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="3 3" />
        <path d="${buildLinePath((p) => p.geoTop)}" fill="none" stroke="#64748b" stroke-width="1" stroke-dasharray="2 2" />
        <path d="${buildLinePath((p) => p.canopyTop)}" fill="none" stroke="#15803d" stroke-width="1.2" stroke-dasharray="3 2" />
        <path d="${buildLinePath((p) => p.actual)}" fill="none" stroke="#c2410c" stroke-width="2" />
        ${xTicksSvg}
        <text x="10" y="${padT + innerH / 2}" text-anchor="middle" font-size="9.5" fill="#64748b" transform="rotate(-90 10 ${padT + innerH / 2})">kW AC</text>
      </svg>
      <div class="chart-legend">
        <span><i style="background:#ea580c"></i>Actual Output</span>
        <span><i style="background:#16a34a;opacity:0.55"></i>Canopy Shade Loss</span>
        <span><i style="background:#94a3b8;opacity:0.75"></i>Terrain Shade Loss</span>
        ${hasSelfShading ? '<span><i style="background:#cbd5e1"></i>Row Self-Shading</span>' : ''}
        <span><i style="border-top:2px dashed #94a3b8;background:none;height:0"></i>Unshaded Clear-Sky Potential</span>
      </div>
    </div>
  `;
}

/**
 * Render a clean, print-ready 12-month Solar Production vs. Quebec Demand SVG chart.
 */
export function buildMonthlyProductionSvg(monthlyProfile) {
  if (!Array.isArray(monthlyProfile) || monthlyProfile.length === 0) return '';

  const W = 740;
  const H = 200;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  let maxKwh = 100;
  for (const m of monthlyProfile) {
    const demand = Number(m.loadKwh ?? m.demandKwh) || 0;
    maxKwh = Math.max(maxKwh, Number(m.solarKwh) || 0, demand);
  }
  const yMax = maxKwh * 1.12;
  const yOf = (v) => padT + innerH - (Math.max(0, v) / yMax) * innerH;
  const baseY = padT + innerH;

  const slotW = innerW / monthlyProfile.length;
  const barW = Math.max(10, Math.min(24, slotW * 0.42));

  const gridSvg = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const val = Math.round(yMax * f);
    const y = yOf(val).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e2e8f0" stroke-width="1" />
      <text x="${padL - 6}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${val.toLocaleString('en-US')}</text>
    `;
  }).join('');

  const barsSvg = monthlyProfile.map((m, i) => {
    const cx = padL + slotW * (i + 0.5);
    const sVal = Math.max(0, Number(m.solarKwh) || 0);
    const dVal = Math.max(0, Number(m.loadKwh ?? m.demandKwh) || 0);
    const sy = yOf(sVal);
    const dy = yOf(dVal);
    const sH = Math.max(0, baseY - sy);
    const dH = Math.max(0, baseY - dy);
    return `
      <rect x="${(cx - barW - 1).toFixed(1)}" y="${sy.toFixed(1)}" width="${barW.toFixed(1)}" height="${sH.toFixed(1)}" rx="2.5" fill="#ea580c" fill-opacity="0.85" />
      <rect x="${(cx + 1).toFixed(1)}" y="${dy.toFixed(1)}" width="${barW.toFixed(1)}" height="${dH.toFixed(1)}" rx="2.5" fill="#3b82f6" fill-opacity="0.45" />
      <text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#475569">${escapeHtml(m.label || '')}</text>
    `;
  }).join('');

  return `
    <div class="chart-card">
      <div class="chart-header">
        <span class="chart-title">12-Month Simulated Production vs. Québec Seasonal Demand</span>
        <span class="chart-sub">HRDEM 3D LiDAR + Climatology</span>
      </div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="12-month solar production vs demand">
        ${gridSvg}
        ${barsSvg}
        <text x="12" y="${padT + innerH / 2}" text-anchor="middle" font-size="9.5" fill="#64748b" transform="rotate(-90 12 ${padT + innerH / 2})">kWh / month</text>
      </svg>
      <div class="chart-legend">
        <span><i style="background:#ea580c"></i>Solar Production (kWh)</span>
        <span><i style="background:#3b82f6;opacity:0.5"></i>Household Demand (kWh)</span>
      </div>
    </div>
  `;
}

const SAFE_IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

function renderSnapshotCard(imgDataUrl, title, caption = '') {
  if (typeof imgDataUrl !== 'string' || !SAFE_IMAGE_DATA_URI_RE.test(imgDataUrl.trim())) return '';
  return `
    <figure class="snap-card">
      <img src="${escapeHtml(imgDataUrl.trim())}" alt="${escapeHtml(title)}" />
      <figcaption>
        <strong>${escapeHtml(title)}</strong>
        ${caption ? `<span>${escapeHtml(caption)}</span>` : ''}
      </figcaption>
    </figure>
  `;
}

function renderSolsticePotentialPage({
  imgDataUrl,
  heading,
  dateLabel,
  seasonNote,
  refKwhM2 = null,
  scale = 'colorblind'
}) {
  if (typeof imgDataUrl !== 'string' || !SAFE_IMAGE_DATA_URI_RE.test(imgDataUrl.trim())) return '';
  const isRainbow = scale === 'rainbow';
  const gradientCss = isRainbow
    ? 'linear-gradient(90deg, #1e40af 0%, #06b6d4 25%, #22c55e 50%, #facc15 75%, #ef4444 100%)'
    : 'linear-gradient(90deg, #1e3a8a 0%, #3b82f6 25%, #e2e8f0 50%, #f87171 75%, #dc2626 100%)';
  const midLabel = isRainbow ? '50% (Green · Moderate)' : '50% (Neutral · Moderate)';
  const refClause = Number.isFinite(refKwhM2) && refKwhM2 > 0
    ? ` (${refKwhM2.toFixed(2)} kWh/m² total clear-sky direct + diffuse irradiance)`
    : '';

  return `
    <div class="page-break"></div>
    <section class="potential-page">
      <h2>${escapeHtml(heading)}</h2>
      <figure class="snap-card potential-hero-snap">
        <img src="${escapeHtml(imgDataUrl.trim())}" alt="${escapeHtml(heading)}" />
        <figcaption>
          <strong>${escapeHtml(dateLabel)} · Clear-Sky Daily Solar Potential with Clearing Overlays</strong>
          <span>${escapeHtml(seasonNote)}</span>
        </figcaption>
      </figure>
      <div class="potential-legend-box">
        <div class="potential-scale-header">
          <strong>Daily Solar Potential Color Scale (0% – 100%)</strong>
          <span>${isRainbow ? 'Rainbow Spectrum' : 'Colorblind-Safe RdBu Scale'}</span>
        </div>
        <div class="potential-scale-bar" style="background:${gradientCss};"></div>
        <div class="potential-scale-ticks">
          <span>0% (Deep Blue · Heavily Shaded)</span>
          <span>${midLabel}</span>
          <span>100% (Red · Full Unimpeded Sun)</span>
        </div>
        <div class="potential-overlay-legend">
          <span><i class="swatch-poly" style="background:rgba(20,184,166,0.22);border-color:#14b8a6;"></i><strong>Already Cleared</strong> (trees already removed since LiDAR scan)</span>
          <span><i class="swatch-poly" style="background:rgba(239,68,68,0.20);border-color:#ef4444;"></i><strong>Planned Clearings</strong> (Remove Canopy zones)</span>
        </div>
        <div class="potential-explain">
          <p><strong>What the colors show:</strong> Each 1 m² ground pixel represents the percentage (0%–100%) of total daily clear-sky solar energy (direct sunlight + diffuse sky light) reaching that location after accounting for 3D terrain elevation, tree canopy height and seasonal leaf transmittance, buildings, and your already-cleared and planned clearing zones.</p>
          <p><strong>What it is relative to:</strong> 100% is normalized to an unobstructed, completely unshaded clear-sky day on <strong>${escapeHtml(dateLabel)}</strong> at this site's latitude${escapeHtml(refClause)}. Values are relative to that solstice day's own maximum clear-sky potential (not to the opposite season).</p>
        </div>
      </div>
    </section>
  `;
}

/**
 * Build the complete standalone HTML document for a LuxTerra profile report.
 */
export function buildProfileReportHtml({
  profileName = 'Solar Site Profile',
  generatedAt = getLocalIsoDate(),
  location = null,
  centerCoords = null,
  system = {},
  estimate = null,
  siteConstraints = null,
  overridesSummary = [],
  visuals = {},
  winterTimeseries = null,
  summerTimeseries = null
} = {}) {
  const est = estimate || {};
  const pr = est.permitReadiness || {};
  const b = est.breakdown || {};
  const proj = est.projection25Yr || null;
  const feeder = est.feederSizing || {};
  const geo = siteConstraints?.geology_estimate || {};
  const eco = siteConstraints?.ecoforestry || {};
  const alerts = Array.isArray(est.alerts) ? est.alerts : [];

  const hasPanelRiparianConflict = Number(pr.panelRiparianOverlapM2) > 0;
  const hasAnyRiparianConflict = !pr.riparianClear || hasPanelRiparianConflict;
  const hasWarningAlert = alerts.some((a) => a.level === 'warning');
  const readinessLabel = (pr.readinessStatus === 'permit_blocker' || hasPanelRiparianConflict)
    ? 'Permit Blocker Detected'
    : (pr.readinessStatus === 'review_needed' || hasWarningAlert)
      ? 'Site Review Recommended'
      : pr.readinessStatus === 'straightforward'
        ? 'Straightforward'
        : 'Clear · No Warnings';
  const readinessClass = (pr.readinessStatus === 'permit_blocker' || hasPanelRiparianConflict)
    ? 'badge-danger'
    : (pr.readinessStatus === 'review_needed' || hasWarningAlert)
      ? 'badge-warn'
      : 'badge-ok';

  const safeSlug = String(profileName || 'luxterra-profile')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'luxterra-profile';

  const locationLine = location
    ? `${location.name}${location.region && location.region !== 'Québec' ? `, ${location.region}` : ''}`
    : (Array.isArray(centerCoords) && centerCoords.length >= 2
      ? `${Number(centerCoords[1]).toFixed(5)}° N, ${Math.abs(Number(centerCoords[0])).toFixed(5)}° W`
      : 'Québec, Canada');

  const breakdownRows = [
    {
      label: 'Solar Modules',
      detail: `${system.panelCount || 0} panels · ${fmtNum(system.installedDcKw, 1)} kWp DC`,
      cost: b.modules
    },
    {
      label: 'Inverters & Balance of System',
      detail: `${fmtNum(system.acCapacityKw, 1)} kW AC (DC/AC ${fmtNum(system.dcAcRatio, 2)})`,
      cost: b.inverters
    },
    {
      label: 'Racking & Mounting Structure',
      detail: (system.deploymentMode === 'rooftop' || system.deploymentMode === 'roof_mount')
        ? 'Roof-mount array'
        : 'Ground-mount steel racking',
      cost: b.racking
    },
    ...(b.foundations > 0 ? [{
      label: 'Ground Foundations',
      detail: `Avg terrain slope ${fmtNum(est.arrayAvgSlopeDeg, 1)}° (${fmtNum(est.slopeFactor, 2)}× slope factor)`,
      cost: b.foundations
    }] : []),
    ...(b.battery > 0 ? [{
      label: 'Battery Storage Bank',
      detail: 'Off-grid energy storage',
      cost: b.battery
    }] : []),
    ...(b.treeClearing > 0 || est.clearingAreaM2 > 0 ? [{
      label: 'Site Prep & Tree Clearing',
      detail: `Net ${fmtExactM2(est.clearingAreaM2)} (excludes Already Cleared)${est.clearingAvgHeightM > 0 ? ` · ${fmtNum(est.clearingAvgHeightM, 1)} m avg CHM (${fmtNum(est.clearingHeightFactor, 2)}×)` : ''}`,
      cost: b.treeClearing
    }] : []),
    ...(b.trenching > 0 || est.trenchMeters > 0 ? [{
      label: 'Underground Trenching',
      detail: `${fmtNum(est.trenchMeters, 1)} m 3D run${est.trenchMaxSlopeDeg > 0 ? ` · max ${fmtNum(est.trenchMaxSlopeDeg, 0)}° grade` : ''}`,
      cost: b.trenching
    }] : []),
    ...(b.feederWire > 0 ? [{
      label: 'CEC Underground Feeder Conductors',
      detail: `${feeder.gaugeLabel || 'Sized per CEC'}${feeder.parallelSets > 1 ? ` × ${feeder.parallelSets} parallel sets` : ''}${Number.isFinite(feeder.actualDropPct) ? ` · ${feeder.actualDropPct.toFixed(2)}% V-drop` : ''}`,
      cost: b.feederWire
    }] : []),
    ...(b.serviceUpgrade > 0 ? [{
      label: 'Electrical Service Entrance Upgrade',
      detail: (Number(system.acCapacityKw) || 0) > 19.2
        ? 'Required above 200A / 19.2 kW AC residential threshold'
        : 'Selected in cost estimator settings',
      cost: b.serviceUpgrade
    }] : []),
    {
      label: 'Engineering, Permitting & Commissioning',
      detail: 'Stamped drawings, interconnection & municipal permit package',
      cost: b.softCosts
    }
  ];

  const winterSnaps = Array.isArray(visuals.winterShadows) ? visuals.winterShadows : [];
  const summerSnaps = Array.isArray(visuals.summerShadows) ? visuals.summerShadows : [];

  const winterCurveHtml = buildDailyPowerCurveSvg(winterTimeseries, {
    title: 'Winter Solstice Power & Shade Loss',
    dateLabel: 'Dec 21 (Clear Sky)'
  });
  const summerCurveHtml = buildDailyPowerCurveSvg(summerTimeseries, {
    title: 'Summer Solstice Power & Shade Loss',
    dateLabel: 'Jun 21 (Clear Sky)'
  });
  const monthlyChartHtml = buildMonthlyProductionSvg(est.monthlyProfile);

  const alertsHtml = alerts.length > 0
    ? alerts.map((a) => `
        <div class="alert-item ${a.level === 'warning' ? 'is-warn' : 'is-info'}">
          <div class="alert-title">${a.level === 'warning' ? '⚠ ' : 'ℹ '}${escapeHtml(a.title)}</div>
          <div class="alert-detail">${escapeHtml(a.detail)}</div>
        </div>
      `).join('')
    : '<div class="alert-item is-ok"><div class="alert-title">✓ No major site or regulatory blockers flagged</div><div class="alert-detail">All automated Québec GIS, LiDAR slope, and sizing checks passed without warnings.</div></div>';

  const overridesRowsHtml = Array.isArray(overridesSummary) && overridesSummary.length > 0
    ? `
      <table class="compact-table">
        <thead>
          <tr><th>Modification Type</th><th>Count</th><th>Gross Drawn Area</th></tr>
        </thead>
        <tbody>
          ${overridesSummary.map((row) => `
            <tr>
              <td><span class="dot" style="background:${escapeHtml(row.color)}"></span>${escapeHtml(row.label)}</td>
              <td>${row.count}</td>
              <td>${fmtExactM2(row.areaM2)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>LuxTerra Report — ${escapeHtml(profileName)}</title>
  <style>
    :root {
      --ink: #0f172a;
      --muted: #475569;
      --subtle: #64748b;
      --border: #e2e8f0;
      --surface: #f8fafc;
      --accent: #ea580c;
      --ok: #15803d;
      --warn: #b45309;
      --danger: #b91c1c;
    }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      color: var(--ink);
      background: #ffffff;
      max-width: 960px;
      margin: 0 auto;
      padding: 24px 28px 48px;
      line-height: 1.48;
      font-size: 13.5px;
    }
    .toolbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 10px 14px;
      margin: -24px -28px 20px;
      background: rgba(248, 250, 252, 0.96);
      border-bottom: 1px solid var(--border);
      backdrop-filter: blur(8px);
    }
    .toolbar-brand { font-weight: 700; color: var(--ink); font-size: 0.92rem; }
    .toolbar-actions { display: flex; gap: 8px; }
    .btn {
      border: 1px solid var(--border);
      background: #fff;
      color: var(--ink);
      border-radius: 8px;
      padding: 7px 14px;
      font-weight: 600;
      font-size: 0.84rem;
      cursor: pointer;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .report-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      padding-bottom: 14px;
      border-bottom: 2px solid var(--ink);
      margin-bottom: 18px;
    }
    .report-header h1 { font-size: 1.55rem; margin: 0 0 4px; letter-spacing: -0.02em; }
    .report-meta { color: var(--subtle); font-size: 0.86rem; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 700;
      white-space: nowrap;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .badge-ok { background: #dcfce7; color: var(--ok); }
    .badge-warn { background: #fef3c7; color: var(--warn); }
    .badge-danger { background: #fee2e2; color: var(--danger); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
      margin-bottom: 20px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 13px;
    }
    .kpi-label { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--subtle); font-weight: 600; }
    .kpi-val { font-size: 1.25rem; font-weight: 700; color: var(--ink); margin-top: 2px; }
    .kpi-sub { font-size: 0.76rem; color: var(--muted); margin-top: 2px; }
    h2 {
      font-size: 1.08rem;
      margin: 24px 0 10px;
      padding-bottom: 5px;
      border-bottom: 1px solid var(--border);
      color: var(--ink);
      page-break-after: avoid;
    }
    h3 { font-size: 0.92rem; margin: 14px 0 8px; color: var(--muted); page-break-after: avoid; }
    .snap-stack {
      display: flex;
      flex-direction: column;
      gap: 14px;
      margin-bottom: 16px;
    }
    .snap-card {
      margin: 0;
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: #fff;
      break-inside: avoid;
    }
    .snap-card img {
      display: block;
      width: 100%;
      height: auto;
      max-height: 440px;
      object-fit: cover;
      background: #0f172a;
    }
    .snap-card figcaption {
      padding: 9px 12px;
      font-size: 0.8rem;
      border-top: 1px solid var(--border);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 2px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .snap-card figcaption span { color: var(--subtle); font-size: 0.74rem; }
    .hero-snap { margin-bottom: 14px; }
    .hero-snap img { aspect-ratio: 16 / 9; }
    .chart-card {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 14px;
      background: #fff;
      break-inside: avoid;
    }
    .chart-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 6px;
    }
    .chart-title { font-weight: 700; font-size: 0.88rem; }
    .chart-sub { color: var(--subtle); font-size: 0.78rem; }
    .chart-kpis { display: flex; gap: 12px; font-size: 0.82rem; color: var(--muted); }
    .chart-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      margin-top: 6px;
      font-size: 0.74rem;
      color: var(--subtle);
    }
    .chart-legend span { display: inline-flex; align-items: center; gap: 5px; }
    .chart-legend i {
      display: inline-block;
      width: 12px;
      height: 8px;
      border-radius: 2px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0 16px;
      font-size: 0.85rem;
      break-inside: avoid;
    }
    th, td {
      text-align: left;
      padding: 7px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { background: var(--surface); color: var(--muted); font-weight: 600; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    tr.subtotal-row td { font-weight: 600; background: var(--surface); }
    tr.grant-row td { color: var(--ok); font-weight: 600; }
    tr.total-row td { font-weight: 700; font-size: 0.94rem; border-top: 2px solid var(--ink); border-bottom: 2px solid var(--ink); background: #fff7ed; }
    .compact-table { max-width: 480px; }
    .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 7px; vertical-align: middle; }
    .alert-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
    .alert-item {
      border-radius: 8px;
      padding: 9px 12px;
      border: 1px solid var(--border);
      break-inside: avoid;
    }
    .alert-item.is-warn { background: #fffbeb; border-color: #fde68a; }
    .alert-item.is-info { background: #f0f9ff; border-color: #bae6fd; }
    .alert-item.is-ok { background: #f0fdf4; border-color: #bbf7d0; }
    .alert-title { font-weight: 700; font-size: 0.84rem; margin-bottom: 2px; }
    .alert-item.is-warn .alert-title { color: #92400e; }
    .alert-item.is-info .alert-title { color: #075985; }
    .alert-item.is-ok .alert-title { color: #166534; }
    .alert-detail { color: var(--muted); font-size: 0.81rem; }
    .note {
      background: #fff7ed;
      border: 1px solid #fed7aa;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 0.82rem;
      color: #7c2d12;
      break-inside: avoid;
    }
    .page-break { page-break-before: always; }
    .potential-page { break-inside: avoid; }
    .potential-hero-snap { margin-bottom: 12px; }
    .potential-hero-snap img { max-height: 460px; width: 100%; object-fit: cover; }
    .potential-legend-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      background: var(--surface);
      break-inside: avoid;
    }
    .potential-scale-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      font-size: 0.82rem;
      margin-bottom: 6px;
    }
    .potential-scale-header span { color: var(--subtle); font-size: 0.76rem; }
    .potential-scale-bar {
      height: 14px;
      border-radius: 999px;
      border: 1px solid rgba(15, 23, 42, 0.14);
      margin-bottom: 4px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .potential-scale-ticks {
      display: flex;
      justify-content: space-between;
      font-size: 0.74rem;
      color: var(--muted);
      margin-bottom: 10px;
    }
    .potential-overlay-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      font-size: 0.78rem;
      color: var(--ink);
      padding: 8px 0;
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      margin-bottom: 10px;
    }
    .potential-overlay-legend span { display: inline-flex; align-items: center; gap: 6px; }
    .swatch-poly {
      display: inline-block;
      width: 14px;
      height: 10px;
      border-radius: 2px;
      border: 2px solid;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .potential-explain { font-size: 0.8rem; color: var(--muted); display: flex; flex-direction: column; gap: 6px; }
    .potential-explain p { margin: 0; }
    .potential-explain strong { color: var(--ink); }
    @media print {
      .toolbar { display: none; }
      body { max-width: none; padding: 0; font-size: 11.5px; }
      .kpi-grid { gap: 8px; }
      .snap-card img { max-height: 360px; }
      .potential-hero-snap img { max-height: 430px; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-brand">LuxTerra · Full Site &amp; Solar Assessment Report</div>
    <div class="toolbar-actions">
      <button type="button" class="btn" id="btn-download-html">Download HTML</button>
      <button type="button" class="btn btn-primary" onclick="window.print()">Print / Save PDF</button>
    </div>
  </div>

  <header class="report-header">
    <div>
      <h1>${escapeHtml(profileName)}</h1>
      <div class="report-meta">
        ${escapeHtml(locationLine)}
        ${pr.lotNumber ? ` · Lot <strong>${escapeHtml(pr.lotNumber)}</strong>` : ''}
        · Generated ${escapeHtml(generatedAt)}
      </div>
    </div>
    <span class="badge ${readinessClass}">${escapeHtml(readinessLabel)}</span>
  </header>

  <section class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">Installed System</div>
      <div class="kpi-val">${fmtNum(system.installedDcKw, 1)} kWp</div>
      <div class="kpi-sub">${system.panelCount || 0} panels · ${fmtNum(system.acCapacityKw, 1)} kW AC</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Annual Production</div>
      <div class="kpi-val">${fmtNum(est.estimatedAnnualKwh)} kWh</div>
      <div class="kpi-sub">${fmtNum(est.specificYield)} kWh/kWp${est.annualShadeLossPct !== null && est.annualShadeLossPct !== undefined ? ` · ${fmtNum(est.annualShadeLossPct, 1)}% shade loss` : ''}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Net Installed Cost</div>
      <div class="kpi-val">${fmtCad(est.netCost)}</div>
      <div class="kpi-sub">${est.costPerWattDc ? `$${est.costPerWattDc.toFixed(2)}/W DC net` : 'CAD'}${est.logisVertGrant > 0 ? ` · −${fmtCad(est.logisVertGrant)} LogisVert` : ''}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Est. Payback</div>
      <div class="kpi-val">${proj?.escalatedPaybackYears ? `${proj.escalatedPaybackYears} yrs` : (est.paybackYears ? `${est.paybackYears} yrs` : '—')}</div>
      <div class="kpi-sub">${est.annualSavingsCad ? `${fmtCad(est.annualSavingsCad)}/yr Yr-1 savings` : 'Rate D'}</div>
    </div>
  </section>

  <h2>1. Site Overview &amp; LiDAR Canopy</h2>
  ${visuals.siteOverview ? `<div class="hero-snap">${renderSnapshotCard(visuals.siteOverview, 'Site Overview & Constraints', [
    'Satellite view with solar arrays',
    est.trenchMeters > 0 ? 'Home tie-in & 3D trench route' : null,
    pr.lotNumber ? `cadastre lot ${pr.lotNumber}` : null,
    siteConstraints ? 'mapped Québec wetlands, GRHQ streams & 15 m buffers' : null
  ].filter(Boolean).join(', '))}</div>` : ''}
  ${visuals.canopyGeology ? `
    <div class="page-break"></div>
    <div class="hero-snap">
      ${renderSnapshotCard(visuals.canopyGeology, 'LiDAR Canopy & Site Modifications', 'Green = tree canopy CHM · Amber = geology · Purple = buildings · Teal = already cleared · Red = planned clearings')}
    </div>
  ` : ''}
  ${!visuals.winterSolarPotential && !visuals.summerSolarPotential && visuals.solarPotential ? `
    <div class="hero-snap">
      ${renderSnapshotCard(visuals.solarPotential, 'Daily Solar Potential Heatmap', 'Blue (0%) = heavily shaded · Red (100%) = peak unimpeded clear-sky sun exposure for the simulated date')}
    </div>
  ` : ''}
  ${overridesRowsHtml}

  ${renderSolsticePotentialPage({
    imgDataUrl: visuals.winterSolarPotential,
    heading: '2. Winter Solstice Solar Potential (Dec 21)',
    dateLabel: 'December 21 (Winter Solstice)',
    seasonNote: (() => {
      const pk = getPeakElevationDeg(winterTimeseries);
      return `Lowest sun angle of the year (${pk ? `${pk.toFixed(1)}° peak solar elevation at this site` : '~21° peak elevation'}) with winter deciduous canopy transmittance.`;
    })(),
    refKwhM2: visuals.winterSolarPotentialRefKwhM2,
    scale: visuals.potentialScale || 'colorblind'
  })}

  ${renderSolsticePotentialPage({
    imgDataUrl: visuals.summerSolarPotential,
    heading: '3. Summer Solstice Solar Potential (Jun 21)',
    dateLabel: 'June 21 (Summer Solstice)',
    seasonNote: (() => {
      const pk = getPeakElevationDeg(summerTimeseries);
      return `Highest sun angle and longest daylight duration of the year (${pk ? `${pk.toFixed(1)}° peak solar elevation at this site` : '~68° peak elevation'}) with full summer leaf-on canopy.`;
    })(),
    refKwhM2: visuals.summerSolarPotentialRefKwhM2,
    scale: visuals.potentialScale || 'colorblind'
  })}

  <div class="page-break"></div>
  <h2>${visuals.winterSolarPotential || visuals.summerSolarPotential ? '4' : '2'}. Solstice Shadow Study &amp; Production Curves</h2>
  ${winterSnaps.length > 0 ? `
    <h3>Winter Solstice — December 21 (Worst-Case Low Sun)</h3>
    <div class="snap-stack">
      ${winterSnaps.map((s) => renderSnapshotCard(s.dataUrl, s.label, s.caption)).join('')}
    </div>
  ` : ''}
  ${winterCurveHtml}

  ${summerSnaps.length > 0 ? `
    <div class="page-break"></div>
    <h3>Summer Solstice — June 21 (Peak Sun)</h3>
    <div class="snap-stack">
      ${summerSnaps.map((s) => renderSnapshotCard(s.dataUrl, s.label, s.caption)).join('')}
    </div>
  ` : ''}
  ${summerCurveHtml}

  ${monthlyChartHtml}
  ${est.yieldSource === 'simulated_12mo' ? `
    <table class="compact-table">
      <thead><tr><th>Annual Yield &amp; Loss Breakdown</th><th class="num">Value</th></tr></thead>
      <tbody>
        <tr><td>Simulated Net Annual Output</td><td class="num"><strong>${fmtNum(est.estimatedAnnualKwh)} kWh/yr</strong></td></tr>
        <tr><td>Annual Tree Canopy Shade Loss (Direct)</td><td class="num">${fmtNum(est.annualCanopyLossKwh)} kWh/yr</td></tr>
        <tr><td>Annual Terrain / Geology Shade Loss (Direct)</td><td class="num">${fmtNum(est.annualTerrainLossKwh)} kWh/yr</td></tr>
        ${est.annualSelfShadingLossKwh > 0 ? `<tr><td>Annual Row Self-Shading Loss</td><td class="num">${fmtNum(est.annualSelfShadingLossKwh)} kWh/yr</td></tr>` : ''}
        ${est.annualDiffuseSvfLossKwh > 0 ? `<tr><td>Diffuse Sky-View &amp; Horizon Obstruction Loss</td><td class="num">${fmtNum(est.annualDiffuseSvfLossKwh)} kWh/yr</td></tr>` : ''}
        <tr><td>Estimated Snow-Soiling Loss</td><td class="num">${fmtNum(est.annualSnowLossKwh)} kWh/yr</td></tr>
        ${est.annualShadeLossPct !== null && est.annualShadeLossPct !== undefined ? `<tr><td>Total Combined Shade Loss</td><td class="num">${fmtNum(est.annualShadeLossPct, 1)}%</td></tr>` : ''}
        <tr><td>Household Self-Sufficiency</td><td class="num">${fmtNum(est.selfSufficiencyPct)}%</td></tr>
      </tbody>
    </table>
  ` : ''}

  <div class="page-break"></div>
  <h2>${visuals.winterSolarPotential || visuals.summerSolarPotential ? '5' : '3'}. Cost Breakdown &amp; 25-Year Financial Analysis (CAD)</h2>
  <table>
    <thead>
      <tr><th>Component</th><th>Basis / Site Parameters</th><th class="num">Estimated Cost</th></tr>
    </thead>
    <tbody>
      ${breakdownRows.map((r) => `
        <tr>
          <td>${escapeHtml(r.label)}</td>
          <td>${escapeHtml(r.detail)}</td>
          <td class="num">${fmtCad(r.cost)}</td>
        </tr>
      `).join('')}
      <tr class="subtotal-row">
        <td colspan="2">Pre-Tax Subtotal</td>
        <td class="num">${fmtCad(est.subtotalPreTax)}</td>
      </tr>
      <tr>
        <td colspan="2">${est.taxesCost > 0 ? 'Québec Taxes (5% GST + 9.975% QST = 14.975%)' : 'Québec Taxes (excluded in estimator settings)'}</td>
        <td class="num">${fmtCad(est.taxesCost)}</td>
      </tr>
      <tr class="subtotal-row">
        <td colspan="2">Gross Installed Cost</td>
        <td class="num">${fmtCad(est.grossTotal)}</td>
      </tr>
      ${est.logisVertGrant > 0 ? `
        <tr class="grant-row">
          <td colspan="2">Hydro-Québec LogisVert Grant ($1,000/kW DC, capped at 40% of eligible pre-tax cost; excludes batteries &amp; service upgrades)</td>
          <td class="num">−${fmtCad(est.logisVertGrant)}</td>
        </tr>
      ` : ''}
      <tr class="total-row">
        <td colspan="2">Net Out-of-Pocket Investment</td>
        <td class="num">${fmtCad(est.netCost)}</td>
      </tr>
    </tbody>
  </table>

  ${proj ? `
    <table>
      <thead><tr><th>25-Year Rate D Projection</th><th class="num">Estimate</th></tr></thead>
      <tbody>
        <tr><td>Year-1 Electricity Bill Savings</td><td class="num">${fmtCad(est.annualSavingsCad)}/yr</td></tr>
        <tr><td>Simple Payback (Flat Rate)</td><td class="num">${est.paybackYears ? `${est.paybackYears} years` : '—'}</td></tr>
        <tr><td>Escalated Payback (incl. rate escalation &amp; panel degradation)</td><td class="num">${proj.escalatedPaybackYears ? `${proj.escalatedPaybackYears} years` : '—'}</td></tr>
        <tr><td>25-Year Cumulative Bill Savings</td><td class="num">${fmtCad(proj.savings25YrCad ?? proj.totalSavings25Yr)}</td></tr>
        <tr><td>25-Year Net Profit (After System Cost)</td><td class="num"><strong>${fmtCad(proj.netProfit25YrCad ?? proj.netProfit25Yr)}</strong></td></tr>
      </tbody>
    </table>
  ` : ''}

  <h2>${visuals.winterSolarPotential || visuals.summerSolarPotential ? '6' : '4'}. Potential Issues, Logistics &amp; Regulatory Readiness</h2>
  <div class="alert-list">
    ${alertsHtml}
  </div>

  <h3>Québec Municipal &amp; Environmental Permit Checklist</h3>
  <table>
    <tbody>
      ${pr.lotNumber ? `<tr><th style="width:40%">Official Cadastre Lot (NO_LOT)</th><td><strong>${escapeHtml(pr.lotNumber)}</strong> (MRNF Cadastre du Québec allégé)</td></tr>` : ''}
      <tr><th>${pr.lotSource === 'cadastre' ? 'Cadastral Lot Area' : 'Assumed Lot Area (Shadow Border)'}</th><td>${pr.lotAreaM2 ? `${fmtNum(pr.lotAreaM2)} m² (${fmtNum(pr.lotAreaFt2)} ft² / ${(pr.lotAreaM2 / 10000).toFixed(2)} ha)` : 'Not specified'}</td></tr>
      <tr><th>Net Proposed Clearing (Déboisement)</th><td>${fmtExactM2(pr.clearingAreaM2)} (${fmtNum(pr.clearingAreaFt2)} ft²)${pr.lotAreaM2 > 0 ? ` — <strong>${pr.clearingPctOfLot}% of lot</strong>` : ''}</td></tr>
      <tr><th>MRC 1 ha Forestry Engineer Threshold</th><td>${pr.exceeds1HaThreshold ? '<strong>Conflict</strong> — Exceeds 10,000 m²; licensed forestry engineer (<em>Prescription sylvicole</em>) likely required' : 'Pass — Under 10,000 m² (1 ha)'}</td></tr>
      <tr><th>15 m Riparian &amp; Wetland Buffers</th><td>${!siteConstraints
        ? 'Unverified — Québec GIS constraints data unavailable'
        : !hasAnyRiparianConflict
          ? 'Pass — Outside 15 m GRHQ watercourse &amp; MELCCFP wetland buffers'
          : `<strong>Conflict</strong> — ${[
              !pr.riparianClear ? `${fmtExactM2(pr.clearingRiparianOverlapM2)} of clearing overlaps 15 m buffer` : null,
              hasPanelRiparianConflict ? `${fmtExactM2(pr.panelRiparianOverlapM2)} of solar panels overlap 15 m buffer` : null
            ].filter(Boolean).join(' · ')}`
      }</td></tr>
      <tr><th>HRDEM LiDAR Clearing Grade (&gt;30% limit)</th><td>${pr.clearingAreaM2 > 0 ? `${fmtNum(pr.maxSlopePct, 1)}% max slope (${fmtNum(pr.steepAreaPct, 1)}% of clearing &gt; 30% grade)` : 'N/A — No tree clearing planned'}</td></tr>
      <tr><th>Front Wooded Buffer (Bande boisée avant)</th><td>${pr.roadEdgeCount > 0 ? (pr.frontBufferConflict ? '<strong>Conflict</strong> — Clearing intrudes into 15 m road buffer' : `Pass — Behind 15 m road buffer (${pr.roadEdgeCount} road edge${pr.roadEdgeCount > 1 ? 's' : ''})`) : 'No mapped Quebec road within 100 m'}</td></tr>
      <tr><th>Minimum Lot-Line Setbacks</th><td>Panels: ${pr.minPanelSetbackM !== null && pr.minPanelSetbackM !== undefined ? `${Number(pr.minPanelSetbackM).toFixed(1)} m` : 'N/A'} · Clearing: ${pr.minClearingSetbackM !== null && pr.minClearingSetbackM !== undefined ? `${Number(pr.minClearingSetbackM).toFixed(1)} m` : 'N/A'}</td></tr>
      <tr><th>Mature Canopy / Certificat d'autorisation</th><td>${pr.likelyMatureDbh ? 'Canopy ≥ 5 m (likely ≥ 10 cm DHP) — Municipal <em>Certificat d\'autorisation</em> typically required' : 'Low/no mature canopy in clearing area'}</td></tr>
      <tr><th>Surficial Geology, Forest Stand &amp; Snow Load</th><td>${escapeHtml(geo.zone || 'Québec')}${eco.deposit_code ? ` · MRNF ${escapeHtml(eco.deposit_code)}` : ''}${eco.cover_type ? ` · ${escapeHtml(eco.cover_type)}` : ''}${est.snowLoadKpa ? ` · Snow load ${est.snowLoadKpa} kPa` : ''}</td></tr>
    </tbody>
  </table>

  <div class="note">
    <strong>Submission &amp; Engineering Note:</strong> This report summarizes modeled 3D HRDEM LiDAR shading, Québec open-data constraints (MELCCFP wetlands, MRNF GRHQ watercourses, Cadastre, Ecoforestry, RQRR roads), and indicative CAD costs. Verify municipal setbacks, Hydro-Québec interconnection capacity, and certified engineering drawings prior to construction.
  </div>

  <script>
    (function () {
      var btn = document.getElementById('btn-download-html');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var html = '<!DOCTYPE html>\\n' + document.documentElement.outerHTML;
        var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = ${JSON.stringify(`${safeSlug}-report-${String(generatedAt || '').replace(/[^0-9A-Za-z_-]/g, '')}.html`).replace(/</g, '\\u003c')};
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      });
    })();
  </script>
</body>
</html>`;
}
