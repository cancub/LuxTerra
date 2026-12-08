/**
 * costEstimator.js
 * Pure Quebec solar system cost estimation, CEC voltage-drop feeder sizing,
 * site-prep / tree-clearing costing, Hydro-Québec LogisVert grant, and Rate D ROI model.
 */

import { computeDistanceMeters, computePolygonDimensions } from './geometry.js';

export const QUEBEC_TAX_RATE = 0.14975; // 5% GST + 9.975% QST
export const LOGISVERT_PER_KW = 1000;   // $1,000 / kW installed DC
export const LOGISVERT_MAX_PCT = 0.40;  // Capped at 40% of eligible pre-tax cost
export const HQ_RATE_D_TIER1_KWH_YR = 40 * 365; // 14,600 kWh/yr (40 kWh/day)

export const DEFAULT_COST_CONFIG = Object.freeze({
  systemType: 'grid_tied',         // 'grid_tied' | 'off_grid'
  feederType: 'ac',                // 'ac' | 'dc'
  conductorMaterial: 'aluminum',   // 'aluminum' | 'copper'
  trenchTopology: 'shared',        // 'shared' | 'separate'
  foundationType: 'auto',          // 'auto' | 'helical_piles' | 'concrete_piers' | 'rock_anchors'
  serviceUpgrade: 'auto',          // 'auto' | 'none' | '200a' | '400a'
  maxVoltageDropPct: 3.0,
  applyLogisVert: true,
  includeTaxes: true,
  annualUsageKwh: 25000,
  batteryKwh: 30,
  // Editable unit rates (CAD)
  moduleCostPerWatt: 0.55,
  inverterCostPerWattAc: 0.38,
  groundRackingPerPanel: 260,
  rooftopRackingPerPanel: 115,
  trenchSoilPerMeter: 55,
  trenchRockPerMeter: 210,
  clearingPerM2: 14,
  batteryCostPerKwh: 850,
  softCostPct: 22,
  rateDTier1: 0.069,
  rateDTier2: 0.107
});

// Standard North American conductor sizes (cross-section mm², ampacity at 75°C, base $/m per conductor)
const CONDUCTOR_TABLE = [
  { label: '10 AWG', areaMm2: 5.26, ampCu: 35, ampAl: 25, costCu: 1.4, costAl: 0.9 },
  { label: '8 AWG', areaMm2: 8.37, ampCu: 50, ampAl: 40, costCu: 2.3, costAl: 1.3 },
  { label: '6 AWG', areaMm2: 13.3, ampCu: 65, ampAl: 50, costCu: 3.6, costAl: 1.8 },
  { label: '4 AWG', areaMm2: 21.2, ampCu: 85, ampAl: 65, costCu: 5.5, costAl: 2.5 },
  { label: '2 AWG', areaMm2: 33.6, ampCu: 115, ampAl: 90, costCu: 8.4, costAl: 3.6 },
  { label: '1/0 AWG', areaMm2: 53.5, ampCu: 150, ampAl: 120, costCu: 13.5, costAl: 5.4 },
  { label: '2/0 AWG', areaMm2: 67.4, ampCu: 175, ampAl: 135, costCu: 17.0, costAl: 6.6 },
  { label: '3/0 AWG', areaMm2: 85.0, ampCu: 200, ampAl: 155, costCu: 21.5, costAl: 8.2 },
  { label: '4/0 AWG', areaMm2: 107.2, ampCu: 230, ampAl: 180, costCu: 27.0, costAl: 10.2 },
  { label: '250 kcmil', areaMm2: 126.7, ampCu: 255, ampAl: 205, costCu: 33.0, costAl: 12.5 },
  { label: '350 kcmil', areaMm2: 177.3, ampCu: 310, ampAl: 250, costCu: 46.0, costAl: 17.0 },
  { label: '500 kcmil', areaMm2: 253.4, ampCu: 380, ampAl: 310, costCu: 65.0, costAl: 23.5 }
];

const FOUNDATION_COST_PER_PANEL = Object.freeze({
  helical_piles: 165,
  concrete_piers: 235,
  rock_anchors: 320
});

const SERVICE_UPGRADE_COST = Object.freeze({
  none: 0,
  '200a': 4500,
  '400a': 18500
});

/**
 * Compute centroid [lon, lat] of a polygon ring.
 * @param {Array<[number, number]>} ring
 * @returns {[number, number] | null}
 */
export function computePolygonCentroid(ring) {
  if (!Array.isArray(ring) || ring.length === 0) return null;
  const last = ring[ring.length - 1];
  const pts = ring.length > 1 && ring[0][0] === last[0] && ring[0][1] === last[1]
    ? ring.slice(0, -1)
    : ring;
  if (pts.length === 0) return null;
  let lon = 0;
  let lat = 0;
  for (const pt of pts) {
    lon += Number(pt[0]);
    lat += Number(pt[1]);
  }
  return [lon / pts.length, lat / pts.length];
}

/**
 * Compute trench route lengths from solar array polygons to the Home tie-in point.
 * @param {[number, number] | null} homePoint
 * @param {Array<Array<[number, number]>>} panelPolygons
 * @param {'shared' | 'separate'} topology
 */
export function computeTrenchRoutes(homePoint, panelPolygons, topology = 'shared') {
  if (!Array.isArray(homePoint) || homePoint.length < 2 || !Array.isArray(panelPolygons) || panelPolygons.length === 0) {
    return { totalMeters: 0, segments: [], combinerPoint: null };
  }

  const centroids = panelPolygons
    .map((poly, idx) => ({ idx, pt: computePolygonCentroid(poly) }))
    .filter((entry) => entry.pt !== null);

  if (centroids.length === 0) {
    return { totalMeters: 0, segments: [], combinerPoint: null };
  }

  if (topology === 'separate' || centroids.length === 1) {
    const segments = centroids.map((c) => {
      const meters = computeDistanceMeters(c.pt[0], c.pt[1], homePoint[0], homePoint[1]);
      return { from: c.pt, to: homePoint, meters, kind: 'trunk' };
    });
    const totalMeters = segments.reduce((acc, s) => acc + s.meters, 0);
    return { totalMeters, segments, combinerPoint: null };
  }

  // Shared trunk: place combiner at centroid closest to Home, connect other arrays to combiner
  let nearest = centroids[0];
  let minDist = computeDistanceMeters(nearest.pt[0], nearest.pt[1], homePoint[0], homePoint[1]);
  for (let i = 1; i < centroids.length; i++) {
    const d = computeDistanceMeters(centroids[i].pt[0], centroids[i].pt[1], homePoint[0], homePoint[1]);
    if (d < minDist) {
      minDist = d;
      nearest = centroids[i];
    }
  }

  const segments = [{ from: nearest.pt, to: homePoint, meters: minDist, kind: 'trunk' }];
  for (const c of centroids) {
    if (c.idx === nearest.idx) continue;
    const branchDist = computeDistanceMeters(c.pt[0], c.pt[1], nearest.pt[0], nearest.pt[1]);
    segments.push({ from: c.pt, to: nearest.pt, meters: branchDist, kind: 'branch' });
  }
  const totalMeters = segments.reduce((acc, s) => acc + s.meters, 0);
  return { totalMeters, segments, combinerPoint: nearest.pt };
}

/**
 * Sum area (m²) of all 'remove_canopy' overrides for tree-clearing cost estimation.
 * @param {Array} shadeOverrides
 * @returns {number}
 */
export function computeClearingAreaM2(shadeOverrides) {
  if (!Array.isArray(shadeOverrides) || shadeOverrides.length === 0) return 0;
  let total = 0;
  for (const ov of shadeOverrides) {
    if (ov?.type !== 'remove_canopy' || !Array.isArray(ov.polygon) || ov.polygon.length < 3) continue;
    const dims = computePolygonDimensions(ov.polygon);
    if (dims && Number.isFinite(dims.areaM2)) {
      total += dims.areaM2;
    }
  }
  return total;
}

/**
 * Size underground feeder conductors per CEC voltage-drop and 125% continuous ampacity rules.
 */
export function sizeFeederConductor({
  powerKw,
  distanceM,
  feederType = 'ac',
  material = 'aluminum',
  maxVoltageDropPct = 3.0
}) {
  if (!Number.isFinite(powerKw) || powerKw <= 0 || !Number.isFinite(distanceM) || distanceM <= 0) {
    return {
      gaugeLabel: 'N/A',
      voltageV: 240,
      currentA: 0,
      parallelSets: 1,
      actualDropPct: 0,
      wireCostTotal: 0
    };
  }

  const isCopper = material === 'copper';
  // Effective resistivity at ~60°C operating temperature (Ohm * mm² / m)
  const rho = isCopper ? 0.0199 : 0.0327;
  const isDc = feederType === 'dc';
  const isThreePhase = !isDc && powerKw > 24.0;
  const voltageV = isDc ? 600 : (isThreePhase ? 480 : 240);
  const phaseFactor = isThreePhase ? Math.sqrt(3) : 2.0;
  const conductorsPerSet = isThreePhase ? 4 : (isDc ? 2 : 3); // 3-phase+N or 2-wire DC or 2-hot+N

  const currentA = isThreePhase
    ? (powerKw * 1000) / (Math.sqrt(3) * voltageV)
    : (powerKw * 1000) / voltageV;
  const requiredAmpacity = currentA * 1.25; // CEC continuous solar duty factor

  const maxDropV = (maxVoltageDropPct / 100) * voltageV;
  const reqAreaMm2 = (phaseFactor * rho * distanceM * currentA) / Math.max(0.1, maxDropV);

  for (let parallelSets = 1; parallelSets <= 4; parallelSets++) {
    for (const c of CONDUCTOR_TABLE) {
      const amp = (isCopper ? c.ampCu : c.ampAl) * parallelSets;
      const totalArea = c.areaMm2 * parallelSets;
      if (amp >= requiredAmpacity && totalArea >= reqAreaMm2) {
        const actualDropV = (phaseFactor * rho * distanceM * currentA) / totalArea;
        const actualDropPct = (actualDropV / voltageV) * 100;
        const unitCost = isCopper ? c.costCu : c.costAl;
        // Include conduit + pull boxes + ground wire (~20% adder)
        const wireCostTotal = distanceM * conductorsPerSet * parallelSets * unitCost * 1.20;
        const matTag = isCopper ? 'Cu' : 'Al';
        const gaugeLabel = parallelSets > 1
          ? `${parallelSets}× ${c.label} ${matTag}`
          : `${c.label} ${matTag}`;
        return {
          gaugeLabel,
          voltageV,
          currentA: Number(currentA.toFixed(1)),
          parallelSets,
          actualDropPct: Number(actualDropPct.toFixed(2)),
          wireCostTotal: Math.round(wireCostTotal)
        };
      }
    }
  }

  // Fallback for very large runs
  const largest = CONDUCTOR_TABLE[CONDUCTOR_TABLE.length - 1];
  const parallelSets = Math.ceil(Math.max(reqAreaMm2 / largest.areaMm2, requiredAmpacity / (isCopper ? largest.ampCu : largest.ampAl)));
  const totalArea = largest.areaMm2 * parallelSets;
  const actualDropPct = ((phaseFactor * rho * distanceM * currentA) / totalArea / voltageV) * 100;
  const unitCost = isCopper ? largest.costCu : largest.costAl;
  const matTag = isCopper ? 'Cu' : 'Al';
  return {
    gaugeLabel: `${parallelSets}× ${largest.label} ${matTag}`,
    voltageV,
    currentA: Number(currentA.toFixed(1)),
    parallelSets,
    actualDropPct: Number(actualDropPct.toFixed(2)),
    wireCostTotal: Math.round(distanceM * conductorsPerSet * parallelSets * unitCost * 1.20)
  };
}

/**
 * Compute full Quebec solar installation cost estimate and Hydro-Québec ROI.
 */
export function estimateSystemCost({
  panelCount = 0,
  installedDcKw = 0,
  acCapacityKw = 0,
  deploymentMode = 'ground_mount',
  panelPolygons = [],
  homePoint = null,
  shadeOverrides = [],
  siteConstraints = null,
  dailyEnergyKwh = 0,
  config = {}
}) {
  const cfg = { ...DEFAULT_COST_CONFIG, ...(config || {}) };
  const dcWatts = Math.max(0, Number(installedDcKw) || 0) * 1000;
  const acKw = Math.max(0, Number(acCapacityKw) || (installedDcKw / 1.25));
  const panels = Math.max(0, Math.round(Number(panelCount) || 0));
  const isGround = deploymentMode !== 'rooftop';

  // Resolve site geology, ecoforestry, terrain slopes & snow load
  const geo = siteConstraints?.geology_estimate || null;
  const eco = siteConstraints?.ecoforestry || null;
  const terrain = siteConstraints?.terrain || null;
  const demTrench = siteConstraints?.trench || null;

  const snowLoadKpa = Number(geo?.snow_load_kpa) || 3.2;
  // Snow-load structural factor: baseline 2.8 kPa -> +8% per extra kPa on ground-mount racking
  const snowFactor = isGround ? Math.max(1.0, 1.0 + Math.max(0, snowLoadKpa - 2.8) * 0.08) : 1.0;

  // Terrain slope factor from 1m HRDEM LiDAR (> 8 deg increases ground-mount racking & foundation cost)
  const arrayAvgSlopeDeg = Number(terrain?.array_avg_slope_deg) || 0;
  const slopeFactor = isGround && arrayAvgSlopeDeg > 8
    ? Math.min(1.45, 1.0 + (arrayAvgSlopeDeg - 8) * 0.025)
    : 1.0;

  const resolvedFoundation = cfg.foundationType === 'auto'
    ? (geo?.recommended_foundation || 'helical_piles')
    : cfg.foundationType;

  // 1. Hardware Costs
  const modulesCost = Math.round(dcWatts * cfg.moduleCostPerWatt);
  const invertersCost = Math.round(acKw * 1000 * cfg.inverterCostPerWattAc);
  const rackingUnit = isGround ? cfg.groundRackingPerPanel * snowFactor * slopeFactor : cfg.rooftopRackingPerPanel;
  const rackingCost = Math.round(panels * rackingUnit);
  const foundationCost = isGround
    ? Math.round(panels * (FOUNDATION_COST_PER_PANEL[resolvedFoundation] || FOUNDATION_COST_PER_PANEL.helical_piles) * slopeFactor)
    : 0;
  const batteryCost = cfg.systemType === 'off_grid'
    ? Math.round(Math.max(0, Number(cfg.batteryKwh) || 0) * cfg.batteryCostPerKwh)
    : 0;

  // 2. Site Prep & Tree Clearing (scaled by CHM canopy height when LiDAR is available)
  const clearingAreaM2 = computeClearingAreaM2(shadeOverrides);
  const clearingAvgHeightM = Number(terrain?.clearing_avg_height_m) || 0;
  const clearingHeightFactor = clearingAvgHeightM > 0
    ? Math.min(1.55, Math.max(0.70, 0.65 + clearingAvgHeightM * 0.04))
    : 1.0;
  const treeClearingCost = Math.round(clearingAreaM2 * cfg.clearingPerM2 * clearingHeightFactor);

  // 3. Trenching & Electrical Feeder Run (prefer 3D LiDAR DEM length when available)
  const trenchRoutes = computeTrenchRoutes(homePoint, panelPolygons, cfg.trenchTopology);
  const demTrench3d = cfg.trenchTopology === 'shared'
    ? Number(demTrench?.shared_trunk_length_3d_m) || 0
    : Number(demTrench?.total_length_3d_m) || 0;
  const trenchMeters = demTrench3d > 0 ? demTrench3d : trenchRoutes.totalMeters;
  const trenchElevationDeltaM = Number(demTrench?.max_elevation_delta_m) || 0;
  const trenchMaxSlopeDeg = Number(demTrench?.max_slope_deg) || 0;
  const trenchSlopeFactor = trenchMaxSlopeDeg > 12
    ? Math.min(1.40, 1.0 + (trenchMaxSlopeDeg - 12) * 0.018)
    : 1.0;

  const rockFraction = resolvedFoundation === 'rock_anchors'
    ? 0.65
    : (geo?.bedrock_risk === 'moderate' ? 0.30 : 0.05);
  const blendedTrenchRate = (cfg.trenchSoilPerMeter * (1 - rockFraction) + cfg.trenchRockPerMeter * rockFraction) * trenchSlopeFactor;
  const trenchingCost = Math.round(trenchMeters * blendedTrenchRate);

  const feederSizing = sizeFeederConductor({
    powerKw: cfg.feederType === 'dc' ? installedDcKw : acKw,
    distanceM: trenchMeters,
    feederType: cfg.feederType,
    material: cfg.conductorMaterial,
    maxVoltageDropPct: cfg.maxVoltageDropPct
  });
  const combinerCost = (cfg.trenchTopology === 'shared' && panelPolygons.length > 1 && trenchMeters > 0) ? 950 : 0;
  const feederCost = feederSizing.wireCostTotal + combinerCost;

  // 4. Service Entrance Upgrade (auto-flagged when grid-tied AC > 19.2 kW residential 200A limit)
  const resolvedServiceUpgrade = cfg.serviceUpgrade === 'auto'
    ? (cfg.systemType === 'grid_tied' && acKw > 19.2 ? '400a' : 'none')
    : cfg.serviceUpgrade;
  const serviceUpgradeCost = SERVICE_UPGRADE_COST[resolvedServiceUpgrade] || 0;

  // 5. Soft Costs (CMEQ electrician, RBQ installation labour, structural engineering stamp, permits)
  const hardCostEligible = modulesCost + invertersCost + rackingCost + foundationCost + treeClearingCost + trenchingCost + feederCost;
  const softCost = Math.round(hardCostEligible * (cfg.softCostPct / 100));

  const eligiblePreTax = hardCostEligible + softCost;
  const subtotalPreTax = eligiblePreTax + batteryCost + serviceUpgradeCost;

  // 6. Hydro-Québec LogisVert Grant (grid-tied/residential solar, excludes taxes, batteries & panel upgrades)
  const logisVertGrant = cfg.applyLogisVert && installedDcKw > 0
    ? Math.round(Math.min(installedDcKw * LOGISVERT_PER_KW, eligiblePreTax * LOGISVERT_MAX_PCT))
    : 0;

  // 7. Taxes (GST 5% + QST 9.975% applied to full pre-tax subtotal in Quebec)
  const taxesCost = cfg.includeTaxes ? Math.round(subtotalPreTax * QUEBEC_TAX_RATE) : 0;
  const grossTotal = subtotalPreTax + taxesCost;
  const netCost = Math.max(0, grossTotal - logisVertGrant);
  const costPerWattDc = dcWatts > 0 ? Number((netCost / dcWatts).toFixed(2)) : 0;

  // 8. Annual Production & Hydro-Québec Rate D Savings Estimate
  // Typical Quebec south-facing specific yield ~1,150 kWh/kWp/yr (adjusted slightly for latitude/snow)
  const specificYield = Math.max(980, 1180 - Math.max(0, snowLoadKpa - 2.6) * 30);
  const estimatedAnnualKwh = installedDcKw > 0
    ? Math.round(installedDcKw * specificYield)
    : (dailyEnergyKwh > 0 ? Math.round(dailyEnergyKwh * 365 * 0.65) : 0);

  const usageKwh = Math.max(0, Number(cfg.annualUsageKwh) || 0);
  // Hydro-Québec net metering credits offset up to annual household consumption (no cash-out)
  const offsetKwh = cfg.systemType === 'grid_tied' ? Math.min(estimatedAnnualKwh, usageKwh) : estimatedAnnualKwh;
  const tier2Usage = Math.max(0, usageKwh - HQ_RATE_D_TIER1_KWH_YR);
  const offsetTier2 = Math.min(offsetKwh, tier2Usage);
  const offsetTier1 = Math.max(0, offsetKwh - offsetTier2);
  const annualSavingsCad = Math.round(offsetTier2 * cfg.rateDTier2 + offsetTier1 * cfg.rateDTier1);
  const paybackYears = annualSavingsCad > 0 ? Number((netCost / annualSavingsCad).toFixed(1)) : null;

  // 9. Site & Regulatory Alerts
  const alerts = [];
  if (cfg.systemType === 'grid_tied' && acKw > 19.2) {
    alerts.push({
      level: 'warning',
      title: 'Service Entrance Upgrade Likely',
      detail: `${acKw.toFixed(1)} kW AC exceeds a standard 200A residential panel (~19.2 kW limit). A 400A / 3-phase Hydro-Québec service upgrade is typically required.`
    });
  }
  if (cfg.systemType === 'grid_tied' && usageKwh > 0 && estimatedAnnualKwh > usageKwh * 1.1) {
    alerts.push({
      level: 'info',
      title: 'Hydro-Québec Proportional Sizing',
      detail: `Estimated output (~${estimatedAnnualKwh.toLocaleString()} kWh/yr) exceeds your ${usageKwh.toLocaleString()} kWh/yr usage. Net metering credits expire after 24 months with no cash-out.`
    });
  }
  if (siteConstraints?.wetlands?.detected) {
    const cls = siteConstraints.wetlands.classes?.length
      ? ` (${siteConstraints.wetlands.classes.join(', ')})`
      : '';
    alerts.push({
      level: 'warning',
      title: 'MELCCFP Potential Wetland Detected',
      detail: `${siteConstraints.wetlands.count} potential wetland zone(s) intersect this area${cls}. Municipal/provincial permits and elevated mounts may be required.`
    });
  }
  if (siteConstraints?.hydrography?.stream_detected) {
    alerts.push({
      level: 'warning',
      title: 'GRHQ Watercourse / Riparian Setback',
      detail: `${siteConstraints.hydrography.count} watercourse segment(s) detected nearby. Check Quebec 10–15 m bande riveraine setbacks before trenching.`
    });
  }
  if (geo?.bedrock_risk === 'high') {
    alerts.push({
      level: 'info',
      title: `${geo.zone} — High Bedrock Risk${eco?.deposit_code ? ` (MRNF ${eco.deposit_code})` : ''}`,
      detail: geo.note
    });
  } else if (eco?.available && eco?.deposit_code) {
    alerts.push({
      level: 'info',
      title: `MRNF Surficial Deposit: ${eco.deposit_code}`,
      detail: geo?.note || eco.deposit_description || 'Official Quebec surficial geology deposit detected.'
    });
  }
  if (isGround && arrayAvgSlopeDeg >= 12) {
    alerts.push({
      level: 'warning',
      title: `Steep Array Terrain (${arrayAvgSlopeDeg.toFixed(1)}° avg slope)`,
      detail: `LiDAR DTM shows sloped ground under the panels (+${Math.round((slopeFactor - 1) * 100)}% racking/foundation grading adder applied).`
    });
  }

  return {
    resolvedFoundation,
    resolvedServiceUpgrade,
    snowLoadKpa,
    arrayAvgSlopeDeg,
    slopeFactor: Number(slopeFactor.toFixed(2)),
    clearingAvgHeightM,
    clearingHeightFactor: Number(clearingHeightFactor.toFixed(2)),
    trenchMeters: Number(trenchMeters.toFixed(1)),
    trenchElevationDeltaM,
    trenchMaxSlopeDeg,
    trenchRoutes,
    clearingAreaM2: Number(clearingAreaM2.toFixed(1)),
    feederSizing,
    breakdown: {
      modules: modulesCost,
      inverters: invertersCost,
      racking: rackingCost,
      foundations: foundationCost,
      battery: batteryCost,
      treeClearing: treeClearingCost,
      trenching: trenchingCost,
      feederWire: feederCost,
      serviceUpgrade: serviceUpgradeCost,
      softCosts: softCost
    },
    subtotalPreTax,
    taxesCost,
    grossTotal,
    logisVertGrant,
    netCost,
    costPerWattDc,
    estimatedAnnualKwh,
    annualSavingsCad,
    paybackYears,
    alerts
  };
}
