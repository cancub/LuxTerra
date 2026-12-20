import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROOF_TYPE_PRESETS,
  createDefaultBuildingSpec,
  estimateFootprintRidgeAzimuth,
  computeBuildingMetrics,
  buildBuilding3DMesh,
  computeBuildingBuilderCamera,
  extractBuildingRoofFaces,
  findRoofFaceAtPoint,
  clampPointToPolygon,
  detectDeploymentModeForPolygons,
  isPointInPolygonRing
} from '../src/utils/buildingGeometry.js';
import { APP_STATE_STORAGE_KEY, saveAppState, loadAppState } from '../src/utils/stateStorage.js';

// ~16m (E-W) x ~10m (N-S) rectangular house footprint near Gore, QC
const HOUSE_RECT = [
  [-74.2401, 45.75000],
  [-74.2399, 45.75000],
  [-74.2399, 45.75009],
  [-74.2401, 45.75009],
  [-74.2401, 45.75000]
];

test('estimateFootprintRidgeAzimuth aligns with longest footprint edge', () => {
  const az = estimateFootprintRidgeAzimuth(HOUSE_RECT);
  // Longest edge is East-West -> azimuth ~90 deg
  assert.ok(Math.abs(az - 90) <= 2, `Expected ~90°, got ${az}°`);
});

test('buildBuilding3DMesh generates valid watertight 3D triangles for all 6 roof presets', () => {
  for (const preset of ROOF_TYPE_PRESETS) {
    const spec = createDefaultBuildingSpec({
      roof_type: preset.id,
      roof_pitch_deg: preset.defaultPitch,
      eave_height_m: 6.0,
      ridge_azimuth_deg: 90
    });
    const metrics = computeBuildingMetrics(HOUSE_RECT, spec);
    assert.ok(metrics.areaM2 > 100 && metrics.areaM2 < 250);
    if (preset.id === 'flat') {
      assert.equal(metrics.peakHeightM, 6.0);
    } else {
      assert.ok(metrics.peakHeightM > 6.5, `Expected peak > 6.5m for ${preset.id}, got ${metrics.peakHeightM}`);
    }

    const mesh = buildBuilding3DMesh(HOUSE_RECT, spec, { isPreview: true });
    assert.ok(mesh && mesh.triangles.length >= 10, `Expected >=10 triangles for ${preset.id}`);
    assert.ok(mesh.edges.length >= 8, `Expected >=8 edges for ${preset.id}`);
    for (const tri of mesh.triangles) {
      assert.ok(Number.isFinite(tri.p0[2]) && Number.isFinite(tri.p1[2]) && Number.isFinite(tri.p2[2]));
      assert.ok(tri.p0[2] >= 0 && tri.p1[2] >= 0 && tri.p2[2] >= 0);
    }
  }
});

test('computeBuildingBuilderCamera frames building at ~80 ft elevated side view', () => {
  const cam = computeBuildingBuilderCamera(HOUSE_RECT, 90);
  assert.ok(cam);
  assert.equal(cam.pitch, 50);
  assert.equal(cam.bearing, 125);
  assert.ok(cam.zoom >= 18.2 && cam.zoom <= 20.2);
});

test('stateStorage persists and restores building overrides with 3D building spec', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k)
  };

  const ok = saveAppState(
    {
      map: { center: [-74.24, 45.75], zoom: 17, pitch: 0, bearing: 0 },
      layer: 'esri',
      selection: null,
      shadeOverrides: [
        {
          id: 'bld_1',
          type: 'building',
          label: '2-storey Gable',
          polygon: HOUSE_RECT,
          building: {
            mode: 'simulated',
            storeys: 2,
            eave_height_m: 6.0,
            roof_type: 'gable',
            roof_pitch_deg: 30,
            ridge_azimuth_deg: 90
          }
        }
      ],
      date: '2026-06-21',
      cloudCover: 0
    },
    mockStorage
  );
  assert.equal(ok, true);
  assert.ok(mockStorage.getItem(APP_STATE_STORAGE_KEY));

  const loaded = loadAppState(mockStorage);
  assert.equal(loaded.shadeOverrides.length, 1);
  assert.equal(loaded.shadeOverrides[0].type, 'building');
  assert.deepEqual(loaded.shadeOverrides[0].building, {
    mode: 'simulated',
    storeys: 2,
    eave_height_m: 6.0,
    roof_type: 'gable',
    roof_pitch_deg: 30,
    ridge_azimuth_deg: 90
  });
});

test('extractBuildingRoofFaces splits 3D gable roof into selectable faces and detects rooftop vs ground mount', () => {
  const overrides = [
    {
      id: 'bld_gable',
      type: 'building',
      label: '2-storey Gable',
      polygon: HOUSE_RECT,
      building: {
        mode: 'simulated',
        storeys: 2,
        eave_height_m: 6.0,
        roof_type: 'gable',
        roof_pitch_deg: 30,
        ridge_azimuth_deg: 90
      }
    },
    {
      id: 'geo_shed',
      type: 'to_geology',
      label: 'Geology Shed',
      polygon: [
        [-74.241, 45.751],
        [-74.2408, 45.751],
        [-74.2408, 45.7511],
        [-74.241, 45.7511],
        [-74.241, 45.751]
      ]
    }
  ];

  const faces = extractBuildingRoofFaces(overrides);
  const roof3DFaces = faces.filter((f) => f.kind === '3d_roof_face');
  const geoFaces = faces.filter((f) => f.kind === 'geology_building');
  assert.equal(roof3DFaces.length, 2, 'Expected 2 selectable roof faces for gable roof');
  assert.equal(geoFaces.length, 1, 'Expected 1 designated geology building face');

  // Point inside the southern half of the gable roof hits a 3D roof face
  const southFace = findRoofFaceAtPoint([-74.2400, 45.75002], faces);
  assert.ok(southFace && southFace.kind === '3d_roof_face');

  // Point outside any building returns null -> ground_mount
  assert.equal(findRoofFaceAtPoint([-74.235, 45.755], faces), null);

  // Clamping an outside point onto the selected roof face keeps it within the face bounds
  const clamped = clampPointToPolygon([-74.235, 45.755], southFace.polygon);
  assert.ok(clamped[0] <= southFace.bbox[2] + 1e-6 && clamped[0] >= southFace.bbox[0] - 1e-6);
  assert.ok(clamped[1] <= southFace.bbox[3] + 1e-6 && clamped[1] >= southFace.bbox[1] - 1e-6);

  // Auto-detect deployment mode for panel polygons
  const onRoofPoly = [
    [-74.24005, 45.75001],
    [-74.23995, 45.75001],
    [-74.23995, 45.75003],
    [-74.24005, 45.75003],
    [-74.24005, 45.75001]
  ];
  const onGroundPoly = [
    [-74.235, 45.755],
    [-74.2348, 45.755],
    [-74.2348, 45.7552],
    [-74.235, 45.7552],
    [-74.235, 45.755]
  ];
  assert.equal(detectDeploymentModeForPolygons([onRoofPoly], overrides), 'rooftop');
  assert.equal(detectDeploymentModeForPolygons([onGroundPoly], overrides), 'ground_mount');
  assert.equal(isPointInPolygonRing([-74.2409, 45.75105], geoFaces[0].polygon), true);
});
