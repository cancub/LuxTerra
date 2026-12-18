import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QUEBEC_TAX_RATE,
  QUEBEC_MONTHLY_LOAD_SHARES,
  computeTrenchRoutes,
  checkRoadBufferOverlap,
  computeClearingAreaM2,
  sizeFeederConductor,
  buildMonthlyNetMeteringProfile,
  compute25YearProjection,
  computeFrontBufferZone,
  computePermitReadiness,
  estimateSystemCost
} from '../src/utils/costEstimator.js';

test('computeTrenchRoutes computes shorter shared trunk than separate runs for 2 arrays', () => {
  const home = [-74.2680, 45.7780];
  const array1 = [
    [-74.2684, 45.7768],
    [-74.2681, 45.7768],
    [-74.2681, 45.7770],
    [-74.2684, 45.7770]
  ];
  const array2 = [
    [-74.2690, 45.7768],
    [-74.2687, 45.7768],
    [-74.2687, 45.7770],
    [-74.2690, 45.7770]
  ];

  const shared = computeTrenchRoutes(home, [array1, array2], 'shared');
  const separate = computeTrenchRoutes(home, [array1, array2], 'separate');

  assert.equal(shared.segments.length, 2);
  assert.equal(separate.segments.length, 2);
  assert.ok(shared.totalMeters > 100);
  assert.ok(shared.totalMeters < separate.totalMeters);
});

test('computeClearingAreaM2 sums only remove_canopy overrides', () => {
  const poly = [
    [-74.268, 45.777],
    [-74.267, 45.777],
    [-74.267, 45.778],
    [-74.268, 45.778],
    [-74.268, 45.777]
  ];
  const disjointCleared = [
    [-74.270, 45.777],
    [-74.269, 45.777],
    [-74.269, 45.778],
    [-74.270, 45.778],
    [-74.270, 45.777]
  ];
  const area = computeClearingAreaM2([
    { type: 'to_geology', polygon: poly },
    { type: 'already_cleared', polygon: disjointCleared },
    { type: 'remove_canopy', polygon: poly },
    { type: 'remove_canopy', center: [-74.265, 45.777], radius_m: 10 }
  ]);
  assert.ok(area > 5300 && area < 15400);
  assert.equal(computeClearingAreaM2([{ type: 'already_cleared', polygon: poly }]), 0);
});

test('computeClearingAreaM2 subtracts overlapping already_cleared areas and deduplicates remove_canopy', () => {
  const full = [
    [-74.268, 45.777],
    [-74.266, 45.777],
    [-74.266, 45.779],
    [-74.268, 45.779],
    [-74.268, 45.777]
  ];
  const leftHalf = [
    [-74.268, 45.777],
    [-74.267, 45.777],
    [-74.267, 45.779],
    [-74.268, 45.779],
    [-74.268, 45.777]
  ];
  const centerHole = [
    [-74.2675, 45.7775],
    [-74.2665, 45.7775],
    [-74.2665, 45.7785],
    [-74.2675, 45.7785],
    [-74.2675, 45.7775]
  ];

  const baseArea = computeClearingAreaM2([{ type: 'remove_canopy', polygon: full }]);
  assert.ok(baseArea > 30000);

  // Full overlap -> 0
  assert.equal(
    computeClearingAreaM2([
      { type: 'remove_canopy', polygon: full },
      { type: 'already_cleared', polygon: full }
    ]),
    0
  );

  // Partial overlap (50%) -> ~half
  const halfArea = computeClearingAreaM2([
    { type: 'remove_canopy', polygon: full },
    { type: 'already_cleared', polygon: leftHalf }
  ]);
  assert.ok(Math.abs(halfArea - baseArea / 2) / baseArea < 0.01);

  // Nested hole (25% of area) -> ~75%
  const holeArea = computeClearingAreaM2([
    { type: 'remove_canopy', polygon: full },
    { type: 'already_cleared', polygon: centerHole }
  ]);
  assert.ok(Math.abs(holeArea - baseArea * 0.75) / baseArea < 0.01);

  // Overlapping remove_canopy polygons are not double-counted
  const dedupArea = computeClearingAreaM2([
    { type: 'remove_canopy', polygon: full },
    { type: 'remove_canopy', polygon: leftHalf }
  ]);
  assert.ok(Math.abs(dedupArea - baseArea) / baseArea < 0.001);
});

test('estimateSystemCost supports multiple custom roadEdges for front buffer conflict', () => {
  const lot = [
    [-74.270, 45.776],
    [-74.268, 45.776],
    [-74.268, 45.778],
    [-74.270, 45.778],
    [-74.270, 45.776]
  ];
  const southRoad = {
    id: 'road_1',
    name: 'Chemin Test',
    source: 'manual',
    coords: [[-74.270, 45.776], [-74.268, 45.776]]
  };
  const nearSouthClearing = [
    [-74.2692, 45.77602],
    [-74.2688, 45.77602],
    [-74.2688, 45.77610],
    [-74.2692, 45.77610],
    [-74.2692, 45.77602]
  ];
  const est = estimateSystemCost({
    panelCount: 20,
    installedDcKw: 11,
    acCapacityKw: 10,
    contextPolygon: lot,
    roadEdges: [southRoad],
    shadeOverrides: [{ type: 'remove_canopy', polygon: nearSouthClearing }]
  });
  assert.equal(est.permitReadiness.roadEdgeCount, 1);
  assert.equal(est.permitReadiness.frontBufferZones.length, 1);
  assert.equal(est.permitReadiness.frontBufferConflict, true);

  const overlapRes = checkRoadBufferOverlap(nearSouthClearing, lot, { roadEdges: [southRoad] });
  assert.deepEqual(overlapRes, { overlaps: true, roadName: 'Chemin Test' });

  const farClearing = [
    [-74.2692, 45.7775],
    [-74.2688, 45.7775],
    [-74.2688, 45.7777],
    [-74.2692, 45.7777],
    [-74.2692, 45.7775]
  ];
  const disjointRes = checkRoadBufferOverlap(farClearing, lot, { roadEdges: [southRoad] });
  assert.deepEqual(disjointRes, { overlaps: false, roadName: null });
});

test('sizeFeederConductor respects 3% max voltage drop and scales with distance & power', () => {
  const shortRun = sizeFeederConductor({ powerKw: 10, distanceM: 30, feederType: 'ac', material: 'aluminum', maxVoltageDropPct: 3.0 });
  const longHeavyRun = sizeFeederConductor({ powerKw: 40, distanceM: 140, feederType: 'ac', material: 'aluminum', maxVoltageDropPct: 3.0 });
  const dcRun = sizeFeederConductor({ powerKw: 40, distanceM: 140, feederType: 'dc', material: 'aluminum', maxVoltageDropPct: 3.0 });

  assert.ok(shortRun.actualDropPct <= 3.0);
  assert.ok(longHeavyRun.actualDropPct <= 3.0);
  assert.equal(longHeavyRun.voltageV, 480);
  assert.equal(dcRun.voltageV, 600);
  assert.ok(longHeavyRun.wireCostTotal > shortRun.wireCostTotal);
});

test('estimateSystemCost models Gore-like 69.3 kWp ground-mount with LogisVert, taxes, and Quebec site alerts', () => {
  const home = [-74.2680, 45.7780];
  const array1 = [
    [-74.2684, 45.7768],
    [-74.2681, 45.7768],
    [-74.2681, 45.7770],
    [-74.2684, 45.7770]
  ];
  const array2 = [
    [-74.2690, 45.7768],
    [-74.2687, 45.7768],
    [-74.2687, 45.7770],
    [-74.2690, 45.7770]
  ];

  const est = estimateSystemCost({
    panelCount: 126,
    installedDcKw: 69.3,
    acCapacityKw: 39.8,
    deploymentMode: 'ground_mount',
    panelPolygons: [array1, array2],
    homePoint: home,
    shadeOverrides: [{ type: 'remove_canopy', polygon: array1 }],
    siteConstraints: {
      geology_estimate: {
        zone: 'Canadian Shield / Laurentians',
        bedrock_risk: 'high',
        recommended_foundation: 'rock_anchors',
        snow_load_kpa: 3.8,
        note: 'Shallow Shield bedrock'
      },
      wetlands: { detected: true, count: 1, classes: ['Marécage'], available: true },
      hydrography: { stream_detected: true, count: 2, perennial: true, available: true }
    },
    config: {
      systemType: 'grid_tied',
      applyLogisVert: true,
      includeTaxes: true,
      annualUsageKwh: 25000
    }
  });

  assert.equal(est.resolvedFoundation, 'rock_anchors');
  assert.equal(est.resolvedServiceUpgrade, '400a');
  assert.ok(est.breakdown.modules > 30000);
  assert.ok(est.breakdown.trenching > 10000);
  assert.ok(est.breakdown.treeClearing > 0);
  assert.equal(est.taxesCost, Math.round(est.subtotalPreTax * QUEBEC_TAX_RATE));
  assert.ok(est.logisVertGrant > 0 && est.logisVertGrant <= 69300);
  assert.equal(est.netCost, est.grossTotal - est.logisVertGrant);
  assert.ok(est.alerts.some((a) => a.title.includes('Service Entrance')));
  assert.ok(est.alerts.some((a) => a.title.includes('Wetland')));
  assert.ok(est.alerts.some((a) => a.title.includes('Watercourse')));
  assert.ok(est.alerts.some((a) => a.title.includes('Bedrock')));
});

test('estimateSystemCost applies Stage 2 LiDAR slope, 3D trench, and CHM canopy height multipliers', () => {
  const poly = [
    [-74.2684, 45.7768],
    [-74.2681, 45.7768],
    [-74.2681, 45.7770],
    [-74.2684, 45.7770]
  ];
  const base = estimateSystemCost({
    panelCount: 50,
    installedDcKw: 27.5,
    acCapacityKw: 22.0,
    deploymentMode: 'ground_mount',
    panelPolygons: [poly],
    homePoint: [-74.2680, 45.7780],
    shadeOverrides: [{ type: 'remove_canopy', polygon: poly }]
  });
  const steepTall = estimateSystemCost({
    panelCount: 50,
    installedDcKw: 27.5,
    acCapacityKw: 22.0,
    deploymentMode: 'ground_mount',
    panelPolygons: [poly],
    homePoint: [-74.2680, 45.7780],
    shadeOverrides: [{ type: 'remove_canopy', polygon: poly }],
    siteConstraints: {
      terrain: {
        dem_available: true,
        array_avg_slope_deg: 16.5,
        clearing_avg_height_m: 19.0
      },
      trench: {
        shared_trunk_length_3d_m: 155.0,
        max_elevation_delta_m: 22.5,
        max_slope_deg: 18.0
      }
    }
  });

  assert.ok(steepTall.slopeFactor > 1.15);
  assert.ok(steepTall.clearingHeightFactor > 1.3);
  assert.ok(steepTall.breakdown.racking > base.breakdown.racking);
  assert.ok(steepTall.breakdown.treeClearing > base.breakdown.treeClearing);
  assert.equal(steepTall.trenchMeters, 155.0);
  assert.equal(steepTall.trenchElevationDeltaM, 22.5);
  assert.ok(steepTall.alerts.some((a) => a.title.includes('Steep Array Terrain')));
});

test('Stage 3: QUEBEC_MONTHLY_LOAD_SHARES sums to 1.0 and peaks in winter', () => {
  const sum = QUEBEC_MONTHLY_LOAD_SHARES.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1.0) < 1e-6);
  assert.ok(QUEBEC_MONTHLY_LOAD_SHARES[0] > QUEBEC_MONTHLY_LOAD_SHARES[6] * 2.5);
});

test('Stage 3: compute25YearProjection computes escalated payback faster than simple payback when rates rise', () => {
  const proj = compute25YearProjection({
    netCost: 35000,
    annualEnergyKwh: 22000,
    annualUsageKwh: 25000,
    systemType: 'grid_tied',
    rateDTier1: 0.069,
    rateDTier2: 0.107,
    rateEscalationPct: 3.0,
    panelDegradationPct: 0.5
  });

  assert.equal(proj.years, 25);
  assert.ok(proj.year1SavingsCad > 1800 && proj.year1SavingsCad < 2200);
  const simplePayback = 35000 / proj.year1SavingsCad;
  assert.ok(proj.escalatedPaybackYears !== null && proj.escalatedPaybackYears < simplePayback);
  assert.ok(proj.savings25YrCad > 35000);
  assert.equal(proj.netProfit25YrCad, proj.savings25YrCad - 35000);
});

test('Stage 3: estimateSystemCost uses 12-month simulated yield, builds monthly profile, and flags high shade loss', () => {
  const labels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthlyKwh = [450, 720, 1250, 1600, 2050, 2250, 2350, 2100, 1550, 1050, 520, 360];
  const annualTotal = monthlyKwh.reduce((a, b) => a + b, 0);
  const mockAnnual = {
    year: 2026,
    tilt_strategy: 'fixed_annual',
    snow_loss_mode: 'natural',
    fixed_tilt_deg: 39.8,
    climate_zone: 'Laurentians / Outaouais',
    annual_energy_kwh: annualTotal,
    specific_yield_kwh_per_kwp: 903,
    annual_shade_loss_pct: 21.4,
    annual_terrain_loss_kwh: 1100,
    annual_canopy_loss_kwh: 3250,
    annual_snow_loss_kwh: 780,
    monthly: labels.map((label, i) => ({
      month: i + 1,
      label,
      energy_kwh: monthlyKwh[i],
      shade_loss_pct: 21.4,
      cloud_cover: 0.55,
      snow_loss_pct: i <= 2 || i === 11 ? 15 : 0,
      tilt_deg: 39.8
    }))
  };

  const profile = buildMonthlyNetMeteringProfile(mockAnnual.monthly, 25000);
  assert.equal(profile.length, 12);
  assert.ok(profile[6].netKwh > 0, 'July should export surplus solar');
  assert.ok(profile[0].netKwh < 0, 'January should draw from grid/bank');

  const est = estimateSystemCost({
    panelCount: 36,
    installedDcKw: 18.0,
    acCapacityKw: 15.0,
    deploymentMode: 'ground_mount',
    annualSimulation: mockAnnual,
    config: { annualUsageKwh: 25000 }
  });

  assert.equal(est.yieldSource, 'simulated_12mo');
  assert.equal(est.estimatedAnnualKwh, annualTotal);
  assert.equal(est.specificYield, 903);
  assert.equal(est.monthlyProfile.length, 12);
  assert.equal(est.annualCanopyLossKwh, 3250);
  assert.equal(est.annualSnowLossKwh, 780);
  assert.ok(est.alerts.some((a) => a.title.includes('Significant Site Shade Loss')));
});

test('Audit fixes: waypoint trench routing, 3-array MST chaining, DC multi-string sizing, and direct vs nearby conflicts', () => {
  const home = [-74.2680, 45.7780];
  const a1 = [[-74.2684, 45.7768], [-74.2681, 45.7768], [-74.2681, 45.7770], [-74.2684, 45.7770]];
  const a2 = [[-74.2690, 45.7768], [-74.2687, 45.7768], [-74.2687, 45.7770], [-74.2690, 45.7770]];
  const a3 = [[-74.2696, 45.7768], [-74.2693, 45.7768], [-74.2693, 45.7770], [-74.2696, 45.7770]];

  // 3-array MST chaining connects a3 -> a2 -> a1 -> home (shorter than starring a3 -> a1)
  const mst = computeTrenchRoutes(home, [a1, a2, a3], 'shared');
  assert.equal(mst.segments.length, 3);

  // Adding a detour waypoint increases route length and segments
  const withBend = computeTrenchRoutes(home, [a1], 'shared', [[-74.2670, 45.7774]]);
  const straight = computeTrenchRoutes(home, [a1], 'shared');
  assert.equal(withBend.segments.length, 2);
  assert.ok(withBend.totalMeters > straight.totalMeters + 30);

  // DC 600V models multiple parallel PV strings rather than one giant conductor
  const dcRun = sizeFeederConductor({ powerKw: 40, distanceM: 120, feederType: 'dc', material: 'copper' });
  assert.equal(dcRun.voltageV, 600);
  assert.ok(dcRun.parallelSets >= 4);
  assert.ok(dcRun.gaugeLabel.includes('str ×'));

  // Trench bedrock risk raises trench cost even when array sits on deep till ('low'),
  // and direct_conflict distinguishes warning vs nearby info
  const est = estimateSystemCost({
    panelCount: 100,
    installedDcKw: 55.0,
    acCapacityKw: 44.0,
    deploymentMode: 'ground_mount',
    panelPolygons: [a1],
    homePoint: home,
    siteConstraints: {
      geology_estimate: {
        zone: 'Canadian Shield / Laurentians',
        bedrock_risk: 'low',
        trench_bedrock_risk: 'high',
        recommended_foundation: 'helical_piles',
        snow_load_kpa: 3.8,
        note: 'Deep till at array, rock ridge along trench'
      },
      wetlands: { detected: true, direct_conflict: true, conflict_targets: ['trench'], count: 1, classes: ['Marécage'], available: true },
      hydrography: { stream_detected: true, direct_conflict: false, conflict_targets: [], count: 1, perennial: true, available: true }
    },
    config: { systemType: 'off_grid', applyLogisVert: true }
  });

  const wetlandAlert = est.alerts.find((a) => a.title.includes('Wetland'));
  const streamAlert = est.alerts.find((a) => a.title.includes('GRHQ'));
  assert.equal(wetlandAlert?.level, 'warning');
  assert.equal(streamAlert?.level, 'info');
  assert.ok(est.alerts.some((a) => a.title.includes('LogisVert Eligibility')));
});

test('Permit Readiness: computes Gore lot ratio, 1ha threshold, front buffer intrusion, and riparian/slope checks', () => {
  // ~41,800 m2 (200m x 209m) lot polygon
  const lot = [
    [-74.2700, 45.7760],
    [-74.2674, 45.7760],
    [-74.2674, 45.7779],
    [-74.2700, 45.7779],
    [-74.2700, 45.7760]
  ];
  // ~1,000 m2 clearing near center (well behind south edge 0)
  const clearing = [
    [-74.2690, 45.7768],
    [-74.2686, 45.7768],
    [-74.2686, 45.7771],
    [-74.2690, 45.7771],
    [-74.2690, 45.7768]
  ];
  // Clearing right on south road edge 0 (inside 15m bande boisée avant)
  const frontClearing = [
    [-74.2690, 45.77602],
    [-74.2686, 45.77602],
    [-74.2686, 45.77612],
    [-74.2690, 45.77612],
    [-74.2690, 45.77602]
  ];

  const zone = computeFrontBufferZone(lot, 0, 15);
  assert.ok(zone && zone.polygon.length === 5);

  const okPermit = computePermitReadiness({
    contextPolygon: lot,
    shadeOverrides: [{ type: 'remove_canopy', polygon: clearing }],
    frontEdgeIndex: 0,
    siteConstraints: {
      terrain: { clearing_avg_height_m: 14.0, clearing_max_slope_pct: 12.0, clearing_steep_area_pct: 0.0 },
      cadastre: { detected: true, available: true, lot_number: '5 080 051', area_m2: 41806 },
      permit_profile: {
        lot_area_m2: 41806,
        lot_number: '5 080 051',
        lot_source: 'cadastre',
        clearing_area_m2: 1000,
        clearing_wetland_conflict: false,
        clearing_stream_conflict: false,
        clearing_max_slope_pct: 12.0,
        clearing_steep_area_pct: 0.0,
        min_panel_setback_m: 45.0,
        min_clearing_setback_m: 38.0,
        likely_mature_dbh: true
      }
    }
  });

  assert.equal(okPermit.readinessStatus, 'straightforward');
  assert.equal(okPermit.lotNumber, '5 080 051');
  assert.equal(okPermit.lotSource, 'cadastre');
  assert.equal(okPermit.clearingPctOfLot, 2.39);
  assert.equal(okPermit.exceeds1HaThreshold, false);
  assert.equal(okPermit.riparianClear, true);
  assert.equal(okPermit.frontBufferConflict, false);
  assert.equal(okPermit.likelyMatureDbh, true);

  const frontBlocked = computePermitReadiness({
    contextPolygon: lot,
    shadeOverrides: [{ type: 'remove_canopy', polygon: frontClearing }],
    frontEdgeIndex: 0
  });
  assert.equal(frontBlocked.frontBufferConflict, true);
  assert.equal(frontBlocked.readinessStatus, 'permit_blocker');

  const riparianBlocked = computePermitReadiness({
    contextPolygon: lot,
    shadeOverrides: [{ type: 'remove_canopy', polygon: clearing }],
    siteConstraints: {
      permit_profile: {
        lot_area_m2: 41806,
        clearing_area_m2: 1000,
        clearing_wetland_conflict: true,
        clearing_stream_conflict: false,
        clearing_buffer_overlap_m2: 142.4,
        clearing_wetland_overlap_m2: 142.4,
        clearing_stream_overlap_m2: 0,
        panel_buffer_overlap_m2: 18.2,
        riparian_conflict_geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { target: 'clearing', area_m2: 142.4 } }] }
      }
    }
  });
  assert.equal(riparianBlocked.riparianClear, false);
  assert.equal(riparianBlocked.clearingRiparianOverlapM2, 142.4);
  assert.equal(riparianBlocked.panelRiparianOverlapM2, 18.2);
  assert.equal(riparianBlocked.riparianConflictGeoJSON.features.length, 1);
  assert.equal(riparianBlocked.readinessStatus, 'permit_blocker');
});

