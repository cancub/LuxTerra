import test from 'node:test';
import assert from 'node:assert/strict';

import {
  polygonsOverlap,
  unionPolygonRings,
  findOverlappingOverrideGroup,
  findOverlappingPanelGroup,
  joinOverridesAtIndices,
  joinPanelPolygonsAtIndices,
  mergeOverlappingOverrides,
  mergeOverlappingPanelPolygons
} from '../src/utils/polygonMerge.js';
import { computePolygonDimensions } from '../src/utils/geometry.js';
import { migrateSavedViewsOverlaps } from '../src/components/ShapeToolbar.js';
import { APP_STATE_STORAGE_KEY, loadAppState } from '../src/utils/stateStorage.js';

function makeRect(minLon, minLat, maxLon, maxLat) {
  return [
    [minLon, minLat],
    [maxLon, minLat],
    [maxLon, maxLat],
    [minLon, maxLat],
    [minLon, minLat]
  ];
}

// ~100m x 100m squares near Gore, QC
const SQ_A = makeRect(-74.2400, 45.7500, -74.2390, 45.7510);
const SQ_B_OVERLAP = makeRect(-74.2395, 45.7500, -74.2385, 45.7510); // overlaps right half of A
const SQ_C_CHAIN = makeRect(-74.2388, 45.7500, -74.2378, 45.7510);   // overlaps B, disjoint from A
const SQ_D_DISJOINT = makeRect(-74.2360, 45.7500, -74.2350, 45.7510);
const SQ_TOUCHING = makeRect(-74.2390, 45.7500, -74.2380, 45.7510);  // shares exact edge with A, 0 overlap area
const SQ_INNER = makeRect(-74.2398, 45.7502, -74.2392, 45.7508);     // completely inside A

test('polygonsOverlap distinguishes overlap, containment, disjoint, and edge-touching', () => {
  assert.equal(polygonsOverlap(SQ_A, SQ_B_OVERLAP), true);
  assert.equal(polygonsOverlap(SQ_A, SQ_INNER), true);
  assert.equal(polygonsOverlap(SQ_A, SQ_D_DISJOINT), false);
  assert.equal(polygonsOverlap(SQ_A, SQ_TOUCHING), false);
});

test('unionPolygonRings merges two overlapping rectangles into a single combined shape', () => {
  const areaA = computePolygonDimensions(SQ_A).areaM2;
  const merged = unionPolygonRings([SQ_A, SQ_B_OVERLAP]);
  assert.ok(Array.isArray(merged) && merged.length >= 5);
  const mergedArea = computePolygonDimensions(merged).areaM2;
  // A + B overlap by 50%, so union should be ~1.5 * areaA
  assert.ok(
    Math.abs(mergedArea - areaA * 1.5) / areaA < 0.02,
    `Expected union area ~${(areaA * 1.5).toFixed(1)} m², got ${mergedArea.toFixed(1)} m²`
  );
});

test('findOverlappingOverrideGroup only matches same-type overrides and follows transitive chains', () => {
  const overrides = [
    { id: 'ov1', type: 'remove_canopy', label: 'Removed', polygon: SQ_A },
    { id: 'ov2', type: 'already_cleared', label: 'Already Cleared', polygon: SQ_B_OVERLAP },
    { id: 'ov3', type: 'remove_canopy', label: 'Removed', polygon: SQ_D_DISJOINT },
    { id: 'ov4', type: 'remove_canopy', label: 'Removed', polygon: SQ_B_OVERLAP },
    { id: 'ov5', type: 'remove_canopy', label: 'Removed', polygon: SQ_C_CHAIN }
  ];

  // ov2 is already_cleared; even though it overlaps ov1/ov4 geometrically, it is a different type
  assert.equal(findOverlappingOverrideGroup(overrides, 1), null);
  // ov3 is disjoint
  assert.equal(findOverlappingOverrideGroup(overrides, 2), null);
  // ov5 overlaps ov4 which overlaps ov1 -> connected component [0, 3, 4]
  const group = findOverlappingOverrideGroup(overrides, 4);
  assert.ok(group);
  assert.equal(group.type, 'remove_canopy');
  assert.deepEqual(group.indices, [0, 3, 4]);
});

test('joinOverridesAtIndices merges specified overrides while preserving metadata and other entries', () => {
  const overrides = [
    { id: 'ov1', type: 'remove_canopy', label: 'Removed', polygon: SQ_A },
    { id: 'ov2', type: 'to_geology', label: 'Geology', polygon: SQ_B_OVERLAP },
    { id: 'ov3', type: 'remove_canopy', label: 'Removed', polygon: SQ_B_OVERLAP }
  ];
  const { overrides: joined, mergedOverride } = joinOverridesAtIndices(overrides, [0, 2]);
  assert.equal(joined.length, 2);
  assert.equal(joined[0].id, 'ov1');
  assert.equal(joined[0].type, 'remove_canopy');
  assert.equal(joined[1].id, 'ov2');
  assert.ok(Array.isArray(mergedOverride.bbox) && mergedOverride.bbox.length === 4);
});

test('findOverlappingPanelGroup and joinPanelPolygonsAtIndices merge overlapping panel areas', () => {
  const polys = [SQ_A, SQ_D_DISJOINT, SQ_B_OVERLAP];
  const group = findOverlappingPanelGroup(polys, 2);
  assert.ok(group);
  assert.deepEqual(group.indices, [0, 2]);

  const { polygons: joined, mergedPolygon } = joinPanelPolygonsAtIndices(polys, group.indices);
  assert.equal(joined.length, 2);
  assert.ok(mergedPolygon);
  assert.deepEqual(joined[1], SQ_D_DISJOINT);
});

test('mergeOverlappingOverrides & mergeOverlappingPanelPolygons auto-merge all same-type overlaps', () => {
  const ovRes = mergeOverlappingOverrides([
    { id: 'r1', type: 'remove_canopy', label: 'Removed', polygon: SQ_A },
    { id: 'r2', type: 'remove_canopy', label: 'Removed', polygon: SQ_B_OVERLAP },
    { id: 'g1', type: 'to_geology', label: 'Geology', polygon: SQ_A },
    { id: 'g2', type: 'to_geology', label: 'Geology', polygon: SQ_D_DISJOINT }
  ]);
  assert.equal(ovRes.changed, true);
  assert.equal(ovRes.mergedCount, 1);
  assert.equal(ovRes.overrides.length, 3);
  assert.equal(ovRes.overrides[0].id, 'r1');

  const panelRes = mergeOverlappingPanelPolygons([SQ_A, SQ_B_OVERLAP, SQ_D_DISJOINT]);
  assert.equal(panelRes.changed, true);
  assert.equal(panelRes.mergedCount, 1);
  assert.equal(panelRes.polygons.length, 2);
});

test('overlapping building overrides are never auto-merged or flagged for merging', () => {
  const buildings = [
    { id: 'b1', type: 'building', label: '1-storey Shed', polygon: SQ_A, building: { mode: 'simulated', roofType: 'shed' } },
    { id: 'b2', type: 'building', label: 'Main House + Greenhouse', polygon: SQ_B_OVERLAP, building: { mode: 'custom_mesh', vertices: [] } }
  ];
  assert.equal(findOverlappingOverrideGroup(buildings, 0), null);
  assert.equal(findOverlappingOverrideGroup(buildings, 1), null);
  const res = mergeOverlappingOverrides(buildings);
  assert.equal(res.changed, false);
  assert.equal(res.mergedCount, 0);
  assert.equal(res.overrides.length, 2);
  assert.equal(res.overrides[0].id, 'b1');
  assert.equal(res.overrides[1].id, 'b2');
});

test('migrateSavedViewsOverlaps automatically merges overlaps in existing profiles', () => {
  const views = [
    {
      id: 'gore',
      name: 'Gore',
      polygons: [SQ_A, SQ_B_OVERLAP],
      polygon: SQ_A,
      bbox: [-74.24, 45.75, -74.2385, 45.751],
      shadeOverrides: [
        { id: 'c1', type: 'remove_canopy', label: 'Removed', polygon: SQ_A },
        { id: 'c2', type: 'remove_canopy', label: 'Removed', polygon: SQ_B_OVERLAP },
        { id: 'a1', type: 'already_cleared', label: 'Already Cleared', polygon: SQ_A }
      ]
    },
    {
      id: 'clean',
      name: 'Clean Profile',
      polygons: [SQ_A, SQ_D_DISJOINT],
      polygon: SQ_A,
      shadeOverrides: []
    }
  ];

  const { views: migrated, changed } = migrateSavedViewsOverlaps(views);
  assert.equal(changed, true);
  assert.equal(migrated[0].polygons.length, 1);
  assert.equal(migrated[0].shadeOverrides.length, 2);
  assert.equal(migrated[0].shadeOverrides[0].type, 'remove_canopy');
  assert.equal(migrated[0].shadeOverrides[1].type, 'already_cleared');
  // Unchanged profile stays identical
  assert.equal(migrated[1], views[1]);
});

test('loadAppState automatically merges overlapping same-type selections and persists migration', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k)
  };

  mockStorage.setItem(
    APP_STATE_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      map: { center: [-74.239, 45.7505], zoom: 17, pitch: 0, bearing: 0 },
      layer: 'esri',
      selection: {
        bbox: [-74.24, 45.75, -74.2385, 45.751],
        polygon: SQ_A,
        polygons: [SQ_A, SQ_B_OVERLAP],
        shapeType: 'polygon'
      },
      shadeOverrides: [
        { id: 'ov1', type: 'remove_canopy', label: 'Removed', polygon: SQ_A },
        { id: 'ov2', type: 'remove_canopy', label: 'Removed', polygon: SQ_B_OVERLAP }
      ],
      date: '2026-06-21',
      cloudCover: 0
    })
  );

  const loaded = loadAppState(mockStorage);
  assert.equal(loaded.selection.polygons.length, 1);
  assert.equal(loaded.shadeOverrides.length, 1);

  // Verify migrated state was persisted back to storage
  const persisted = JSON.parse(mockStorage.getItem(APP_STATE_STORAGE_KEY));
  assert.equal(persisted.selection.polygons.length, 1);
  assert.equal(persisted.shadeOverrides.length, 1);
});
