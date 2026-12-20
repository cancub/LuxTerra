/**
 * costEstimator.js
 * Pure Quebec solar system cost estimation, CEC voltage-drop feeder sizing,
 * site-prep / tree-clearing costing, Hydro-Québec LogisVert grant, and Rate D ROI model.
 */

import polygonClipping from 'polygon-clipping';
import { computeDistanceMeters, computePolygonDimensions } from './geometry.js';
import { getOverridePolygonRing, polygonsOverlap } from './polygonMerge.js';

export const QUEBEC_TAX_RATE = 0.14975; // 5% GST + 9.975% QST
export const LOGISVERT_PER_KW = 1000;   // $1,000 / kW installed DC
export const LOGISVERT_MAX_PCT = 0.40;  // Capped at 40% of eligible pre-tax cost
export const HQ_RATE_D_TIER1_KWH_YR = 40 * 365; // 14,600 kWh/yr (40 kWh/day)
export const SQ_FT_PER_M2 = 10.7639104;
export const MRC_FORESTRY_ENGINEER_THRESHOLD_M2 = 10000; // 1 hectare (MRC By-Law 56-06)
export const FRONT_WOODED_BUFFER_M = 15; // Bande boisée avant (15 m typical rural road buffer)

// Typical Quebec residential electric-heating monthly demand shares (sum = 1.000)
export const QUEBEC_MONTHLY_LOAD_SHARES = Object.freeze([
  0.148, // Jan
  0.128, // Feb
  0.108, // Mar
  0.078, // Apr
  0.054, // May
  0.044, // Jun
  0.044, // Jul
  0.046, // Aug
  0.052, // Sep
  0.072, // Oct
  0.098, // Nov
  0.128  // Dec
]);

export const DEFAULT_COST_CONFIG = Object.freeze({
  systemType: 'grid_tied',         // 'grid_tied' | 'off_grid'
  feederType: 'ac',                // 'ac' | 'dc'
  conductorMaterial: 'aluminum',   // 'aluminum' | 'copper'
  trenchTopology: 'shared',        // 'shared' | 'separate'
  foundationType: 'auto',          // 'auto' | 'helical_piles' | 'concrete_piers' | 'rock_anchors'
  serviceUpgrade: 'auto',          // 'auto' | 'none' | '200a' | '400a'
  tiltStrategy: 'fixed_annual',    // 'fixed_annual' | 'seasonal_monthly'
  snowLossMode: 'natural',         // 'natural' | 'cleared'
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
  rateDTier2: 0.107,
  rateEscalationPct: 3.0,
  panelDegradationPct: 0.5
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
 * Compute trench route lengths from solar array polygons to the Home tie-in point,
 * supporting user-routable intermediate waypoints and MST chaining for 3+ arrays.
 * @param {[number, number] | null} homePoint
 * @param {Array<Array<[number, number]>>} panelPolygons
 * @param {'shared' | 'separate'} topology
 * @param {Array<[number, number]>} waypoints
 */
export function computeTrenchRoutes(homePoint, panelPolygons, topology = 'shared', waypoints = []) {
  if (!Array.isArray(homePoint) || homePoint.length < 2 || !Array.isArray(panelPolygons) || panelPolygons.length === 0) {
    return { totalMeters: 0, segments: [], combinerPoint: null };
  }

  const cleanWaypoints = Array.isArray(waypoints)
    ? waypoints.filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
    : [];

  const centroids = panelPolygons
    .map((poly, idx) => ({ idx, pt: computePolygonCentroid(poly) }))
    .filter((entry) => entry.pt !== null);

  if (centroids.length === 0) {
    return { totalMeters: 0, segments: [], combinerPoint: null };
  }

  const pushChain = (segments, chain, kind) => {
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      const b = chain[i + 1];
      const meters = computeDistanceMeters(a[0], a[1], b[0], b[1]);
      segments.push({ from: a, to: b, meters, kind });
    }
  };

  if (topology === 'separate' || centroids.length === 1) {
    const segments = [];
    for (const c of centroids) {
      pushChain(segments, [c.pt, ...cleanWaypoints, homePoint], 'trunk');
    }
    const totalMeters = segments.reduce((acc, s) => acc + s.meters, 0);
    return { totalMeters, segments, combinerPoint: null };
  }

  // Shared trunk: anchor combiner at centroid closest to first trunk target (first waypoint or Home),
  // then connect remaining arrays using Prim's MST so 3+ arrays chain instead of starring.
  const trunkAnchor = cleanWaypoints.length > 0 ? cleanWaypoints[0] : homePoint;
  let nearest = centroids[0];
  let minDist = computeDistanceMeters(nearest.pt[0], nearest.pt[1], trunkAnchor[0], trunkAnchor[1]);
  for (let i = 1; i < centroids.length; i++) {
    const d = computeDistanceMeters(centroids[i].pt[0], centroids[i].pt[1], trunkAnchor[0], trunkAnchor[1]);
    if (d < minDist) {
      minDist = d;
      nearest = centroids[i];
    }
  }

  const segments = [];
  pushChain(segments, [nearest.pt, ...cleanWaypoints, homePoint], 'trunk');

  const connected = [nearest.pt];
  const remaining = centroids.filter((c) => c.idx !== nearest.idx).map((c) => c.pt);
  while (remaining.length > 0) {
    let bestDist = Infinity;
    let bestRemIdx = 0;
    let bestConn = connected[0];
    for (let r = 0; r < remaining.length; r++) {
      for (const cPt of connected) {
        const d = computeDistanceMeters(remaining[r][0], remaining[r][1], cPt[0], cPt[1]);
        if (d < bestDist) {
          bestDist = d;
          bestRemIdx = r;
          bestConn = cPt;
        }
      }
    }
    const chosen = remaining.splice(bestRemIdx, 1)[0];
    segments.push({ from: chosen, to: bestConn, meters: bestDist, kind: 'branch' });
    connected.push(chosen);
  }

  const totalMeters = segments.reduce((acc, s) => acc + s.meters, 0);
  return { totalMeters, segments, combinerPoint: nearest.pt };
}

/**
 * Compute net area (m²) of all 'remove_canopy' overrides for tree-clearing cost estimation,
 * deduplicating overlaps between 'remove_canopy' shapes and subtracting any overlapping
 * 'already_cleared' areas (including nested holes).
 * @param {Array} shadeOverrides
 * @returns {number}
 */
export function computeClearingAreaM2(shadeOverrides) {
  if (!Array.isArray(shadeOverrides) || shadeOverrides.length === 0) return 0;

  const removePolys = [];
  const clearedPolys = [];
  for (const ov of shadeOverrides) {
    if (ov?.type !== 'remove_canopy' && ov?.type !== 'already_cleared') continue;
    const ring = getOverridePolygonRing(ov);
    if (!ring) continue;
    if (ov.type === 'remove_canopy') {
      removePolys.push([ring]);
    } else {
      clearedPolys.push([ring]);
    }
  }
  if (removePolys.length === 0) return 0;

  try {
    let netGeom = removePolys.length === 1
      ? polygonClipping.union(removePolys[0])
      : polygonClipping.union(removePolys[0], ...removePolys.slice(1));
    if (clearedPolys.length > 0 && Array.isArray(netGeom) && netGeom.length > 0) {
      netGeom = polygonClipping.difference(netGeom, ...clearedPolys);
    }
    if (!Array.isArray(netGeom) || netGeom.length === 0) return 0;

    let total = 0;
    for (let i = 0; i < netGeom.length; i++) {
      const poly = netGeom[i];
      if (!Array.isArray(poly) || !Array.isArray(poly[0]) || poly[0].length < 4) continue;
      const outerDims = computePolygonDimensions(poly[0]);
      if (!outerDims || !Number.isFinite(outerDims.areaM2)) continue;
      let polyArea = outerDims.areaM2;
      for (let h = 1; h < poly.length; h++) {
        if (!Array.isArray(poly[h]) || poly[h].length < 4) continue;
        const holeDims = computePolygonDimensions(poly[h]);
        if (holeDims && Number.isFinite(holeDims.areaM2)) {
          polyArea -= holeDims.areaM2;
        }
      }
      if (polyArea > 0) total += polyArea;
    }
    return total > 0 ? total : 0;
  } catch (err) {
    console.warn('computeClearingAreaM2 polygon boolean failed, falling back to sum:', err);
    let total = 0;
    for (const [ring] of removePolys) {
      const dims = computePolygonDimensions(ring);
      if (dims && Number.isFinite(dims.areaM2)) total += dims.areaM2;
    }
    return total;
  }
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

  // DC home-run mode models realistic 600V PV string bundles (~8 kW per MPPT string @ ~13.3 A)
  // rather than pushing an entire commercial array over one oversized 2-wire cable.
  if (isDc) {
    const voltageV = 600;
    const stringCount = Math.max(1, Math.ceil(powerKw / 8.0));
    const stringPowerKw = powerKw / stringCount;
    const stringCurrentA = (stringPowerKw * 1000) / voltageV;
    // CEC Rule 64-060: PV source circuits sized at 1.25 * 1.25 (156%) of Isc
    const requiredStringAmp = stringCurrentA * 1.56;
    const maxDropV = (maxVoltageDropPct / 100) * voltageV;
    const reqAreaMm2 = (2.0 * rho * distanceM * stringCurrentA) / Math.max(0.1, maxDropV);

    const chosen = CONDUCTOR_TABLE.find((c) => (isCopper ? c.ampCu : c.ampAl) >= requiredStringAmp && c.areaMm2 >= reqAreaMm2)
      || CONDUCTOR_TABLE[CONDUCTOR_TABLE.length - 1];
    const actualDropV = (2.0 * rho * distanceM * stringCurrentA) / chosen.areaMm2;
    const actualDropPct = (actualDropV / voltageV) * 100;
    const unitCost = isCopper ? chosen.costCu : chosen.costAl;
    // 2 conductors per string + 25% adder for shared PVC conduit, EGC ground & DC isolator
    const wireCostTotal = distanceM * 2 * stringCount * unitCost * 1.25;
    const matTag = isCopper ? 'Cu' : 'Al';
    const gaugeLabel = stringCount > 1
      ? `${stringCount} str × ${chosen.label} ${matTag}`
      : `${chosen.label} ${matTag}`;
    return {
      gaugeLabel,
      voltageV,
      currentA: Number((stringCurrentA * stringCount).toFixed(1)),
      parallelSets: stringCount,
      actualDropPct: Number(actualDropPct.toFixed(2)),
      wireCostTotal: Math.round(wireCostTotal)
    };
  }

  const isThreePhase = powerKw > 24.0;
  const voltageV = isThreePhase ? 480 : 240;
  const phaseFactor = isThreePhase ? Math.sqrt(3) : 2.0;
  const conductorsPerSet = isThreePhase ? 4 : 3; // 3-phase+N or 2-hot+N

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
 * Build a 12-month solar vs Quebec residential electric-heating demand profile.
 */
export function buildMonthlyNetMeteringProfile(monthlyEntries, annualUsageKwh) {
  if (!Array.isArray(monthlyEntries) || monthlyEntries.length === 0) {
    return [];
  }
  const usage = Math.max(0, Number(annualUsageKwh) || 0);
  return monthlyEntries.map((entry, idx) => {
    const share = QUEBEC_MONTHLY_LOAD_SHARES[idx] ?? (1 / 12);
    const solarKwh = Math.round(Number(entry.energy_kwh) || 0);
    const loadKwh = Math.round(usage * share);
    return {
      month: entry.month ?? (idx + 1),
      label: entry.label || '',
      solarKwh,
      loadKwh,
      netKwh: solarKwh - loadKwh,
      shadeLossPct: Number(entry.shade_loss_pct) || 0,
      cloudCover: Number(entry.cloud_cover) || 0,
      snowLossPct: Number(entry.snow_loss_pct) || 0,
      tiltDeg: Number(entry.tilt_deg) || 0
    };
  });
}

/**
 * Compute 25-year Hydro-Québec Rate D cumulative savings, escalated payback, and net profit
 * accounting for annual utility tariff escalation and panel degradation.
 */
export function compute25YearProjection({
  netCost = 0,
  annualEnergyKwh = 0,
  annualUsageKwh = 25000,
  systemType = 'grid_tied',
  rateDTier1 = 0.069,
  rateDTier2 = 0.107,
  rateEscalationPct = 3.0,
  panelDegradationPct = 0.5,
  horizonYears = 25
}) {
  const usage = Math.max(0, Number(annualUsageKwh) || 0);
  const baseProd = Math.max(0, Number(annualEnergyKwh) || 0);
  const cost = Math.max(0, Number(netCost) || 0);
  const escRate = Math.max(0, Number(rateEscalationPct) || 0) / 100;
  const degRate = Math.min(0.05, Math.max(0, Number(panelDegradationPct) || 0) / 100);
  const tier2Usage = Math.max(0, usage - HQ_RATE_D_TIER1_KWH_YR);

  let cumulativeSavings = 0;
  let lifetimeKwh = 0;
  let year1Savings = 0;
  let escalatedPaybackYears = null;

  for (let y = 1; y <= horizonYears; y++) {
    const prod = baseProd * Math.pow(1 - degRate, y - 1);
    lifetimeKwh += prod;
    const offset = systemType === 'grid_tied' ? Math.min(prod, usage) : prod;
    const offsetT2 = Math.min(offset, tier2Usage);
    const offsetT1 = Math.max(0, offset - offsetT2);
    const esc = Math.pow(1 + escRate, y - 1);
    const yearSav = (offsetT2 * rateDTier2 + offsetT1 * rateDTier1) * esc;
    if (y === 1) year1Savings = yearSav;

    const prevCum = cumulativeSavings;
    cumulativeSavings += yearSav;
    if (escalatedPaybackYears === null && cost > 0 && cumulativeSavings >= cost && yearSav > 0) {
      const frac = (cost - prevCum) / yearSav;
      escalatedPaybackYears = Number(((y - 1) + frac).toFixed(1));
    }
  }

  const savings25YrCad = Math.round(cumulativeSavings);
  const netProfit25YrCad = Math.round(cumulativeSavings - cost);
  const roi25YrPct = cost > 0 ? Math.round(((cumulativeSavings - cost) / cost) * 100) : 0;

  return {
    years: horizonYears,
    year1SavingsCad: Math.round(year1Savings),
    savings25YrCad,
    netProfit25YrCad,
    roi25YrPct,
    escalatedPaybackYears,
    lifetimeKwh: Math.round(lifetimeKwh)
  };
}

function _computeSegmentInwardBuffer(p1, p2, centroid, bufferMeters) {
  const midLat = (p1[1] + p2[1]) / 2;
  const mPerLon = 111320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
  const mPerLat = 111132;

  const dx = (p2[0] - p1[0]) * mPerLon;
  const dy = (p2[1] - p1[1]) * mPerLat;
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;

  let nx = -dy / len;
  let ny = dx / len;
  if (centroid) {
    const toCx = (centroid[0] - p1[0]) * mPerLon;
    const toCy = (centroid[1] - p1[1]) * mPerLat;
    if (nx * toCx + ny * toCy < 0) {
      nx = -nx;
      ny = -ny;
    }
  }

  const dLon = (nx * bufferMeters) / mPerLon;
  const dLat = (ny * bufferMeters) / mPerLat;
  const q2 = [p2[0] + dLon, p2[1] + dLat];
  const q1 = [p1[0] + dLon, p1[1] + dLat];

  return {
    edge: [p1, p2],
    polygon: [p1, p2, q2, q1, p1],
    bufferMeters
  };
}

/**
 * Compute inward rectangular buffer polygon(s) along one or more road edges
 * (bande boisée avant), supporting both explicit road-edge polylines (`roadEdges`)
 * and legacy `frontEdgeIndex` on `lotRing`.
 */
export function computeFrontBufferZones(
  lotRing,
  { frontEdgeIndex = null, roadEdges = [] } = {},
  bufferMeters = FRONT_WOODED_BUFFER_M
) {
  const hasLot = Array.isArray(lotRing) && lotRing.length >= 3;
  const last = hasLot ? lotRing[lotRing.length - 1] : null;
  const pts = hasLot && lotRing.length > 1 && lotRing[0][0] === last[0] && lotRing[0][1] === last[1]
    ? lotRing.slice(0, -1)
    : (hasLot ? lotRing : []);
  const centroid = pts.length >= 3 ? computePolygonCentroid(pts) : null;

  const zones = [];
  if (Array.isArray(roadEdges) && roadEdges.length > 0) {
    for (const re of roadEdges) {
      const coords = Array.isArray(re?.coords) ? re.coords : null;
      if (!coords || coords.length < 2) continue;
      for (let i = 0; i < coords.length - 1; i++) {
        const z = _computeSegmentInwardBuffer(coords[i], coords[i + 1], centroid, bufferMeters);
        if (z) {
          zones.push({
            ...z,
            id: re.id || null,
            name: re.name || 'Road Edge',
            source: re.source || 'manual'
          });
        }
      }
    }
    if (zones.length > 0) return zones;
  }

  const legacy = computeFrontBufferZone(lotRing, frontEdgeIndex, bufferMeters);
  if (legacy) {
    zones.push({ ...legacy, id: 'legacy-front-edge', name: 'Road Edge', source: 'manual' });
  }
  return zones;
}

/**
 * Returns whether a candidate clearing polygon ring overlaps any 15 m road edge
 * front wooded buffer zone (using exact polygon intersection).
 * @param {Array<[number, number]>} polygonRing
 * @param {Array<[number, number]> | null} lotRing
 * @param {{ frontEdgeIndex?: number | null, roadEdges?: Array }} roadConfig
 * @param {number} bufferMeters
 * @returns {{ overlaps: boolean, roadName: string | null }}
 */
export function checkRoadBufferOverlap(
  polygonRing,
  lotRing,
  { frontEdgeIndex = null, roadEdges = [] } = {},
  bufferMeters = FRONT_WOODED_BUFFER_M
) {
  if (!Array.isArray(polygonRing) || polygonRing.length < 3) {
    return { overlaps: false, roadName: null };
  }
  const zones = computeFrontBufferZones(lotRing, { frontEdgeIndex, roadEdges }, bufferMeters);
  for (const zone of zones) {
    if (polygonsOverlap(polygonRing, zone.polygon)) {
      return { overlaps: true, roadName: zone.name || null };
    }
  }
  return { overlaps: false, roadName: null };
}

/**
 * Compute an inward rectangular buffer polygon along a selected lot edge (bande boisée avant)
 * and test whether any clearing polygon vertex/centroid intrudes into it.
 * @param {Array<[number, number]>} lotRing
 * @param {number | null} edgeIndex
 * @param {number} bufferMeters
 */
export function computeFrontBufferZone(lotRing, edgeIndex, bufferMeters = FRONT_WOODED_BUFFER_M) {
  if (!Array.isArray(lotRing) || lotRing.length < 3 || !Number.isInteger(edgeIndex) || edgeIndex < 0) {
    return null;
  }
  const last = lotRing[lotRing.length - 1];
  const pts = lotRing.length > 1 && lotRing[0][0] === last[0] && lotRing[0][1] === last[1]
    ? lotRing.slice(0, -1)
    : lotRing;
  if (pts.length < 3 || edgeIndex >= pts.length) return null;

  const p1 = pts[edgeIndex];
  const p2 = pts[(edgeIndex + 1) % pts.length];
  const centroid = computePolygonCentroid(pts);
  if (!centroid) return null;

  const midLat = (p1[1] + p2[1]) / 2;
  const mPerLon = 111320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
  const mPerLat = 111132;

  const dx = (p2[0] - p1[0]) * mPerLon;
  const dy = (p2[1] - p1[1]) * mPerLat;
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;

  // Candidate inward normal: pick the perpendicular pointing toward the lot centroid
  let nx = -dy / len;
  let ny = dx / len;
  const toCx = (centroid[0] - p1[0]) * mPerLon;
  const toCy = (centroid[1] - p1[1]) * mPerLat;
  if (nx * toCx + ny * toCy < 0) {
    nx = -nx;
    ny = -ny;
  }

  const dLon = (nx * bufferMeters) / mPerLon;
  const dLat = (ny * bufferMeters) / mPerLat;
  const q2 = [p2[0] + dLon, p2[1] + dLat];
  const q1 = [p1[0] + dLon, p1[1] + dLat];

  return {
    edge: [p1, p2],
    polygon: [p1, p2, q2, q1, p1],
    bufferMeters
  };
}

function pointInRing(pt, ring) {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Evaluate Quebec municipal & regional tree-cutting permit readiness assuming the
 * Shadow Box is the property lot and Remove Canopy polygons are solar-corridor clearing.
 */
export function computePermitReadiness({
  contextPolygon = null,
  shadeOverrides = [],
  siteConstraints = null,
  annualSimulation = null,
  frontEdgeIndex = null,
  roadEdges = [],
  frontBufferMeters = FRONT_WOODED_BUFFER_M,
  rateDTier2 = 0.107
} = {}) {
  const backendPermit = siteConstraints?.permit_profile || null;
  const terrain = siteConstraints?.terrain || null;
  const wetlands = siteConstraints?.wetlands || null;
  const hydro = siteConstraints?.hydrography || null;

  const clearingAreaM2 = backendPermit && Number(backendPermit.clearing_area_m2) > 0
    ? Number(backendPermit.clearing_area_m2)
    : computeClearingAreaM2(shadeOverrides);

  let lotAreaM2 = backendPermit && Number(backendPermit.lot_area_m2) > 0
    ? Number(backendPermit.lot_area_m2)
    : 0;
  if (lotAreaM2 <= 0 && Array.isArray(contextPolygon) && contextPolygon.length >= 3) {
    const dims = computePolygonDimensions(contextPolygon);
    if (dims && Number.isFinite(dims.areaM2)) {
      lotAreaM2 = dims.areaM2;
    }
  }
  const lotNumber = backendPermit?.lot_number || siteConstraints?.cadastre?.lot_number || null;
  const lotSource = backendPermit?.lot_source || (siteConstraints?.cadastre?.detected ? 'cadastre' : 'shadow_box');

  const clearingPctOfLot = lotAreaM2 > 1
    ? Number(((clearingAreaM2 / lotAreaM2) * 100).toFixed(2))
    : 0;
  const exceeds1HaThreshold = clearingAreaM2 > MRC_FORESTRY_ENGINEER_THRESHOLD_M2;

  const clearingWetlandConflict = Boolean(
    backendPermit?.clearing_wetland_conflict ??
    (wetlands?.conflict_targets || []).includes('clearing')
  );
  const clearingStreamConflict = Boolean(
    backendPermit?.clearing_stream_conflict ??
    (hydro?.conflict_targets || []).includes('clearing')
  );
  const riparianClear = !clearingWetlandConflict && !clearingStreamConflict;
  const clearingRiparianOverlapM2 = Number(backendPermit?.clearing_buffer_overlap_m2) || 0;
  const clearingWetlandOverlapM2 = Number(backendPermit?.clearing_wetland_overlap_m2) || 0;
  const clearingStreamOverlapM2 = Number(backendPermit?.clearing_stream_overlap_m2) || 0;
  const panelRiparianOverlapM2 = Number(backendPermit?.panel_buffer_overlap_m2) || 0;
  const riparianConflictGeoJSON = backendPermit?.riparian_conflict_geojson || null;

  const maxSlopePct = Number(backendPermit?.clearing_max_slope_pct ?? terrain?.clearing_max_slope_pct ?? 0);
  const steepAreaPct = Number(backendPermit?.clearing_steep_area_pct ?? terrain?.clearing_steep_area_pct ?? 0);
  const hasSteepSlopeRisk = steepAreaPct >= 10.0 || maxSlopePct > 30.0;

  const minPanelSetbackM = backendPermit?.min_panel_setback_m ?? null;
  const minClearingSetbackM = backendPermit?.min_clearing_setback_m ?? null;
  const likelyMatureDbh = Boolean(
    backendPermit?.likely_mature_dbh ?? ((Number(terrain?.clearing_avg_height_m) || 0) >= 5.0)
  );

  const frontBufferZones = computeFrontBufferZones(contextPolygon, { frontEdgeIndex, roadEdges }, frontBufferMeters);
  const frontBufferZone = frontBufferZones[0] || null;
  const roadEdgeCount = Array.isArray(roadEdges) && roadEdges.length > 0
    ? roadEdges.length
    : (frontEdgeIndex !== null ? 1 : 0);
  let frontBufferConflict = false;
  if (frontBufferZones.length > 0 && Array.isArray(shadeOverrides)) {
    for (const ov of shadeOverrides) {
      if (ov?.type !== 'remove_canopy') continue;
      const ovCentroid = Array.isArray(ov.polygon) && ov.polygon.length >= 3
        ? computePolygonCentroid(ov.polygon)
        : (Array.isArray(ov.center) ? ov.center : null);
      for (const zone of frontBufferZones) {
        if (
          (ovCentroid && pointInRing(ovCentroid, zone.polygon)) ||
          (Array.isArray(ov.polygon) && ov.polygon.some((pt) => pointInRing(pt, zone.polygon)))
        ) {
          frontBufferConflict = true;
          break;
        }
      }
      if (frontBufferConflict) break;
    }
  }

  const annualCanopyLossKwh = Math.round(Number(annualSimulation?.annual_canopy_loss_kwh) || 0);
  const remainingShadeValueCad = Math.round(annualCanopyLossKwh * rateDTier2);

  let readinessStatus = 'straightforward';
  if (clearingAreaM2 <= 0) {
    readinessStatus = 'no_clearing';
  } else if (!riparianClear || exceeds1HaThreshold || frontBufferConflict) {
    readinessStatus = 'permit_blocker';
  } else if (hasSteepSlopeRisk || (minClearingSetbackM !== null && minClearingSetbackM < 3.0)) {
    readinessStatus = 'review_needed';
  }

  return {
    lotAreaM2: Math.round(lotAreaM2),
    lotAreaFt2: Math.round(lotAreaM2 * SQ_FT_PER_M2),
    lotNumber,
    lotSource,
    clearingAreaM2: Math.round(clearingAreaM2),
    clearingAreaFt2: Math.round(clearingAreaM2 * SQ_FT_PER_M2),
    clearingPctOfLot,
    exceeds1HaThreshold,
    clearingWetlandConflict,
    clearingStreamConflict,
    riparianClear,
    clearingRiparianOverlapM2,
    clearingWetlandOverlapM2,
    clearingStreamOverlapM2,
    panelRiparianOverlapM2,
    riparianConflictGeoJSON,
    maxSlopePct,
    steepAreaPct,
    hasSteepSlopeRisk,
    minPanelSetbackM,
    minClearingSetbackM,
    likelyMatureDbh,
    frontEdgeIndex,
    roadEdgeCount,
    frontBufferZone,
    frontBufferZones,
    frontBufferConflict,
    annualCanopyLossKwh,
    remainingShadeValueCad,
    readinessStatus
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
  contextPolygon = null,
  frontEdgeIndex = null,
  roadEdges = [],
  homePoint = null,
  trenchWaypoints = [],
  shadeOverrides = [],
  siteConstraints = null,
  annualSimulation = null,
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
  const trenchRoutes = computeTrenchRoutes(homePoint, panelPolygons, cfg.trenchTopology, trenchWaypoints);
  const demTrench3d = cfg.trenchTopology === 'shared'
    ? Number(demTrench?.shared_trunk_length_3d_m) || 0
    : Number(demTrench?.total_length_3d_m) || 0;
  const trenchMeters = demTrench3d > 0 ? demTrench3d : trenchRoutes.totalMeters;
  const trenchElevationDeltaM = cfg.trenchTopology === 'shared' && Number(demTrench?.shared_max_elevation_delta_m)
    ? Number(demTrench.shared_max_elevation_delta_m)
    : (Number(demTrench?.max_elevation_delta_m) || 0);
  const trenchMaxSlopeDeg = cfg.trenchTopology === 'shared' && Number(demTrench?.shared_max_slope_deg)
    ? Number(demTrench.shared_max_slope_deg)
    : (Number(demTrench?.max_slope_deg) || 0);
  const trenchSlopeFactor = trenchMaxSlopeDeg > 12
    ? Math.min(1.40, 1.0 + (trenchMaxSlopeDeg - 12) * 0.018)
    : 1.0;

  // Use multi-point trench bedrock risk when available from MRNF surficial deposit sampling
  const effectiveTrenchRockRisk = geo?.trench_bedrock_risk || geo?.bedrock_risk || (resolvedFoundation === 'rock_anchors' ? 'high' : 'low');
  const rockFraction = effectiveTrenchRockRisk === 'high' || resolvedFoundation === 'rock_anchors'
    ? 0.65
    : (effectiveTrenchRockRisk === 'moderate' ? 0.30 : 0.05);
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

  // 8. Annual Production & Hydro-Québec Rate D Savings + 25-Year Projection
  const hasSimulatedAnnual = Boolean(
    annualSimulation &&
    Number(annualSimulation.annual_energy_kwh) > 0 &&
    Array.isArray(annualSimulation.monthly) &&
    annualSimulation.monthly.length === 12
  );
  const heuristicYield = Math.max(980, 1180 - Math.max(0, snowLoadKpa - 2.6) * 30);
  const yieldSource = hasSimulatedAnnual ? 'simulated_12mo' : 'estimated';
  const estimatedAnnualKwh = hasSimulatedAnnual
    ? Math.round(Number(annualSimulation.annual_energy_kwh))
    : (installedDcKw > 0
      ? Math.round(installedDcKw * heuristicYield)
      : (dailyEnergyKwh > 0 ? Math.round(dailyEnergyKwh * 365 * 0.65) : 0));
  const specificYield = hasSimulatedAnnual
    ? Math.round(Number(annualSimulation.specific_yield_kwh_per_kwp) || (installedDcKw > 0 ? estimatedAnnualKwh / installedDcKw : 0))
    : Math.round(heuristicYield);
  const annualShadeLossPct = hasSimulatedAnnual ? Number(annualSimulation.annual_shade_loss_pct) || 0 : null;
  const unshadedAnnualKwh = hasSimulatedAnnual ? Math.round(Number(annualSimulation.unshaded_annual_kwh) || 0) : 0;
  const annualCanopyLossKwh = hasSimulatedAnnual ? Math.round(Number(annualSimulation.annual_canopy_loss_kwh) || 0) : 0;
  const annualTerrainLossKwh = hasSimulatedAnnual ? Math.round(Number(annualSimulation.annual_terrain_loss_kwh) || 0) : 0;
  const annualSelfShadingLossKwh = hasSimulatedAnnual ? Math.round(Number(annualSimulation.annual_self_shading_loss_kwh) || 0) : 0;
  const annualSnowLossKwh = hasSimulatedAnnual ? Math.round(Number(annualSimulation.annual_snow_loss_kwh) || 0) : 0;
  const annualDiffuseSvfLossKwh = hasSimulatedAnnual && unshadedAnnualKwh > 0
    ? Math.max(0, Math.round(unshadedAnnualKwh - estimatedAnnualKwh - annualCanopyLossKwh - annualTerrainLossKwh - annualSelfShadingLossKwh - annualSnowLossKwh))
    : 0;

  const usageKwh = Math.max(0, Number(cfg.annualUsageKwh) || 0);
  const monthlyProfile = hasSimulatedAnnual
    ? buildMonthlyNetMeteringProfile(annualSimulation.monthly, usageKwh)
    : [];
  const surplusUncreditedKwh = cfg.systemType === 'grid_tied'
    ? Math.max(0, estimatedAnnualKwh - usageKwh)
    : 0;
  const selfSufficiencyPct = usageKwh > 0
    ? Math.min(100, Math.round((estimatedAnnualKwh / usageKwh) * 100))
    : 0;

  // Hydro-Québec net metering credits offset up to annual household consumption (no cash-out)
  const offsetKwh = cfg.systemType === 'grid_tied' ? Math.min(estimatedAnnualKwh, usageKwh) : estimatedAnnualKwh;
  const tier2Usage = Math.max(0, usageKwh - HQ_RATE_D_TIER1_KWH_YR);
  const offsetTier2 = Math.min(offsetKwh, tier2Usage);
  const offsetTier1 = Math.max(0, offsetKwh - offsetTier2);
  const annualSavingsCad = Math.round(offsetTier2 * cfg.rateDTier2 + offsetTier1 * cfg.rateDTier1);
  const paybackYears = annualSavingsCad > 0 ? Number((netCost / annualSavingsCad).toFixed(1)) : null;

  const projection25Yr = compute25YearProjection({
    netCost,
    annualEnergyKwh: estimatedAnnualKwh,
    annualUsageKwh: usageKwh,
    systemType: cfg.systemType,
    rateDTier1: cfg.rateDTier1,
    rateDTier2: cfg.rateDTier2,
    rateEscalationPct: cfg.rateEscalationPct,
    panelDegradationPct: cfg.panelDegradationPct
  });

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
  if (cfg.applyLogisVert && installedDcKw > 0 && (cfg.systemType === 'off_grid' || installedDcKw > 50)) {
    alerts.push({
      level: 'info',
      title: 'Verify Hydro-Québec LogisVert Eligibility',
      detail: cfg.systemType === 'off_grid'
        ? 'LogisVert solar incentives require an eligible Quebec residential building (≤19 units) and active Hydro-Québec criteria — confirm off-grid eligibility before relying on the grant.'
        : `Large residential systems (${installedDcKw.toFixed(1)} kWp) must stay proportional to historical household consumption and meet Hydro-Québec LogisVert residential program caps.`
    });
  }
  if (siteConstraints?.wetlands?.detected) {
    const cls = siteConstraints.wetlands.classes?.length
      ? ` (${siteConstraints.wetlands.classes.join(', ')})`
      : '';
    const isDirect = Boolean(siteConstraints.wetlands.direct_conflict);
    const targets = siteConstraints.wetlands.conflict_targets?.length
      ? siteConstraints.wetlands.conflict_targets.join(' & ')
      : 'site';
    alerts.push({
      level: isDirect ? 'warning' : 'info',
      title: isDirect ? `Direct Wetland Conflict (${targets})` : 'MELCCFP Potential Wetland Nearby',
      detail: isDirect
        ? `${siteConstraints.wetlands.count} potential wetland zone(s)${cls} directly intersect your ${targets}. Try adding a trench bend or shifting the array to avoid provincial permit blockers.`
        : `${siteConstraints.wetlands.count} potential wetland zone(s)${cls} appear in the surrounding Shadow Box, outside your panels and trench.`
    });
  }
  if (siteConstraints?.hydrography?.stream_detected) {
    const isDirect = Boolean(siteConstraints.hydrography.direct_conflict);
    const targets = siteConstraints.hydrography.conflict_targets?.length
      ? siteConstraints.hydrography.conflict_targets.join(' & ')
      : 'site';
    alerts.push({
      level: isDirect ? 'warning' : 'info',
      title: isDirect ? `GRHQ 15 m Riparian Conflict (${targets})` : 'GRHQ Watercourse Nearby',
      detail: isDirect
        ? `Your ${targets} crosses within 15 m of a mapped GRHQ watercourse (bande riveraine setback). Add a trench bend or relocate panels outside the riparian buffer.`
        : `${siteConstraints.hydrography.count} watercourse segment(s) detected in the wider area, clear of your panels and 15 m trench setback.`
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
  if (hasSimulatedAnnual && annualShadeLossPct >= 15) {
    const treeVal = Math.round(annualCanopyLossKwh * cfg.rateDTier2);
    const canopyNote = annualCanopyLossKwh > 500
      ? ` Tree canopy accounts for ${annualCanopyLossKwh.toLocaleString()} kWh/yr (~$${treeVal.toLocaleString()}/yr at Rate D Tier 2) — try Remove Canopy to compare clearing ROI.`
      : '';
    alerts.push({
      level: 'warning',
      title: `Significant Site Shade Loss (${annualShadeLossPct.toFixed(1)}%/yr)`,
      detail: `12-month 3D LiDAR simulation measures ${annualTerrainLossKwh.toLocaleString()} kWh/yr terrain shade and ${annualCanopyLossKwh.toLocaleString()} kWh/yr tree canopy shade.${canopyNote}`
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
    yieldSource,
    specificYield,
    annualShadeLossPct,
    unshadedAnnualKwh,
    annualCanopyLossKwh,
    annualTerrainLossKwh,
    annualSelfShadingLossKwh,
    annualDiffuseSvfLossKwh,
    annualSnowLossKwh,
    estimatedAnnualKwh,
    surplusUncreditedKwh,
    selfSufficiencyPct,
    monthlyProfile,
    annualSavingsCad,
    paybackYears,
    projection25Yr,
    permitReadiness: computePermitReadiness({
      contextPolygon,
      shadeOverrides,
      siteConstraints,
      annualSimulation,
      frontEdgeIndex,
      roadEdges,
      rateDTier2: cfg.rateDTier2
    }),
    alerts
  };
}
