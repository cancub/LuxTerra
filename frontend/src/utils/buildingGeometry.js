/**
 * buildingGeometry.js
 * Analytical 3D roof height evaluation, watertight 3D triangle mesh generation,
 * and 80 ft × 80 ft camera framing for parametric simulated buildings.
 * Matches backend/app/services/simulator.py:compute_building_roof_heights().
 */

import {
  METERS_PER_DEG_LAT,
  metersPerDegLon,
  openPolygonRing,
  computePolygonDimensions
} from './geometry.js';
import { unionPolygonRings } from './polygonMerge.js';

export const FEET_PER_METER = 3.28084;

export const BUILDING_STOREY_PRESETS = [
  { storeys: 1, label: '1', eaveHeightM: 3.0 },
  { storeys: 1.5, label: '1.5', eaveHeightM: 4.5 },
  { storeys: 2, label: '2', eaveHeightM: 6.0 },
  { storeys: 2.5, label: '2.5', eaveHeightM: 7.5 },
  { storeys: 3, label: '3', eaveHeightM: 9.0 }
];

export const ROOF_TYPE_PRESETS = [
  { id: 'flat', label: 'Flat', defaultPitch: 0 },
  { id: 'shed', label: 'Shed', defaultPitch: 18 },
  { id: 'gable', label: 'Gable', defaultPitch: 30 },
  { id: 'hip', label: 'Hip', defaultPitch: 28 },
  { id: 'gambrel', label: 'Gambrel', defaultPitch: 32 },
  { id: 'a_frame', label: 'A-Frame', defaultPitch: 52 }
];

export function createDefaultBuildingSpec(overrides = {}) {
  return {
    mode: 'simulated',
    storeys: 2,
    eave_height_m: 6.0,
    roof_type: 'gable',
    roof_pitch_deg: 30,
    ridge_azimuth_deg: 0,
    ...overrides
  };
}

export function formatBuildingSummary(spec) {
  if (!spec || spec.mode === 'from_canopy') {
    return spec?.use_denoised_roof ? 'From LiDAR Canopy (Denoised)' : 'From LiDAR Canopy';
  }
  if (spec.mode === 'custom_mesh') {
    const label = spec.name || 'Custom 3D Roof';
    const scalePct = Math.round((Number(spec.scale) || 1) * 100);
    const rotDeg = Math.round(((Number(spec.rotation_deg) || 0) % 360 + 360) % 360);
    return `${label} · ${scalePct}% · ${rotDeg}°`;
  }
  const roofLabel = ROOF_TYPE_PRESETS.find((r) => r.id === spec.roof_type)?.label || 'Gable';
  const storeysStr = `${spec.storeys ?? 2}-storey`;
  return `${storeysStr} ${roofLabel}`;
}

export function transformCustomRoofVertices(spec) {
  const verts = Array.isArray(spec?.mesh_vertices) ? spec.mesh_vertices : [];
  if (verts.length < 3) return [];
  const scaleXY = Math.max(0.1, Math.min(10.0, Number(spec.scale) || 1.0));
  const scaleZ = spec.scale_z === false ? 1.0 : scaleXY;
  const rad = ((Number(spec.rotation_deg) || 0) * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const zOff = Number(spec.eave_offset_m) || 0;

  return verts.map((v) => {
    const x = (Number(v[0]) || 0) * scaleXY;
    const y = (Number(v[1]) || 0) * scaleXY;
    const rx = x * cosA + y * sinA;
    const ry = -x * sinA + y * cosA;
    const rz = Math.max(0, (Number(v[2]) || 0) * scaleZ + zOff);
    return [rx, ry, rz];
  });
}

export function computeCustomRoofFootprint(spec) {
  const anchor = Array.isArray(spec?.anchor_lng_lat) && spec.anchor_lng_lat.length >= 2
    ? [Number(spec.anchor_lng_lat[0]), Number(spec.anchor_lng_lat[1])]
    : null;
  if (!anchor) return null;
  const transformed = transformCustomRoofVertices(spec);
  if (transformed.length < 3) return null;

  const hullIdx = Array.isArray(spec.mesh_hull_indices) && spec.mesh_hull_indices.length >= 3
    ? spec.mesh_hull_indices
    : transformed.map((_, i) => i);
  const mPerLon = metersPerDegLon(anchor[1]);

  const ring = [];
  for (const idx of hullIdx) {
    const pt = transformed[idx];
    if (!pt) continue;
    ring.push([
      Number((anchor[0] + pt[0] / mPerLon).toFixed(7)),
      Number((anchor[1] + pt[1] / METERS_PER_DEG_LAT).toFixed(7))
    ]);
  }
  if (ring.length < 3) return null;
  if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  const dims = computePolygonDimensions(ring);
  return { polygon: ring, bbox: dims.bbox };
}

/**
 * Converts a WGS84 polygon ring to CCW local metric coordinates [xEast, yNorth]
 * centered at the polygon's centroid.
 */
export function polygonToLocalMetric(polygon) {
  const pts = openPolygonRing(polygon);
  if (pts.length < 3) return null;

  let sumLon = 0;
  let sumLat = 0;
  for (const [lon, lat] of pts) {
    sumLon += lon;
    sumLat += lat;
  }
  const cLon = sumLon / pts.length;
  const cLat = sumLat / pts.length;
  const mPerLon = metersPerDegLon(cLat);

  const local = pts.map(([lon, lat]) => [
    (lon - cLon) * mPerLon,
    (lat - cLat) * METERS_PER_DEG_LAT
  ]);

  // Ensure counter-clockwise winding (positive signed area)
  let signedArea = 0;
  for (let i = 0; i < local.length; i++) {
    const j = (i + 1) % local.length;
    signedArea += local[i][0] * local[j][1] - local[j][0] * local[i][1];
  }
  if (signedArea < 0) {
    local.reverse();
  }

  return { center: [cLon, cLat], points: local, mPerLon };
}

/**
 * Estimates a natural ridge azimuth (0..180 deg clockwise from North) along the
 * longest edge of the building footprint.
 */
export function estimateFootprintRidgeAzimuth(polygon) {
  const metric = polygonToLocalMetric(polygon);
  if (!metric || metric.points.length < 3) return 0;

  let bestLenSq = -1;
  let bestAz = 0;
  const pts = metric.points;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      let az = (Math.atan2(dx, dy) * 180) / Math.PI;
      az = ((az % 180) + 180) % 180;
      bestAz = Math.round(az);
    }
  }
  return bestAz;
}

function getRidgeFrame(ridgeAzimuthDeg) {
  const azRad = ((Number(ridgeAzimuthDeg) || 0) * Math.PI) / 180;
  const ux = Math.sin(azRad);
  const uy = Math.cos(azRad);
  const vx = uy;
  const vy = -ux;
  return { ux, uy, vx, vy };
}

function computeUVBounds(points, frame) {
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const [x, y] of points) {
    const u = x * frame.ux + y * frame.uy;
    const v = x * frame.vx + y * frame.vy;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return {
    uMin,
    uMax,
    vMin,
    vMax,
    uMid: 0.5 * (uMin + uMax),
    vMid: 0.5 * (vMin + vMax),
    halfL: Math.max(0.5, 0.5 * (uMax - uMin)),
    halfW: Math.max(0.5, 0.5 * (vMax - vMin))
  };
}

/**
 * Evaluates exact roof height above ground (meters) at rotated footprint coordinates (u, v).
 * Mirrors backend/app/services/simulator.py:compute_building_roof_heights().
 */
export function evaluateRoofHeightUV(u, v, bounds, spec) {
  const eaveH = Number(spec?.eave_height_m) || 6.0;
  const roofType = spec?.roof_type || 'gable';
  const pitchDeg = Math.min(65, Math.max(0, Number(spec?.roof_pitch_deg) || 0));

  if (roofType === 'flat' || pitchDeg <= 0.1) {
    return eaveH;
  }

  const tanP = Math.tan((pitchDeg * Math.PI) / 180);

  if (roofType === 'shed') {
    const rise = Math.max(0, v - bounds.vMin) * tanP;
    return eaveH + Math.min(rise, 25);
  }
  if (roofType === 'gable') {
    const d = Math.max(0, bounds.halfW - Math.abs(v - bounds.vMid));
    return eaveH + Math.min(d * tanP, 25);
  }
  if (roofType === 'hip') {
    const dv = Math.max(0, bounds.halfW - Math.abs(v - bounds.vMid));
    const du = Math.max(0, bounds.halfL - Math.abs(u - bounds.uMid));
    return eaveH + Math.min(Math.min(dv, du) * tanP, 25);
  }
  if (roofType === 'gambrel') {
    const lowerTan = Math.tan((Math.min(68, pitchDeg + 24) * Math.PI) / 180);
    const upperTan = Math.tan((Math.max(8, pitchDeg - 10) * Math.PI) / 180);
    const d = Math.max(0, bounds.halfW - Math.abs(v - bounds.vMid));
    const breakD = 0.45 * bounds.halfW;
    const lowerRise = Math.min(d, breakD) * lowerTan;
    const upperRise = Math.max(0, d - breakD) * upperTan;
    return eaveH + Math.min(lowerRise + upperRise, 25);
  }
  if (roofType === 'a_frame') {
    const kneeH = Math.min(eaveH, 1.2);
    const aTan = Math.tan((Math.max(45, Math.min(68, pitchDeg + 15)) * Math.PI) / 180);
    const d = Math.max(0, bounds.halfW - Math.abs(v - bounds.vMid));
    return kneeH + Math.min(d * aTan, 25);
  }
  return eaveH;
}

/**
 * Computes summary dimensions for UI display (eave height, peak height, footprint area).
 */
export function computeBuildingMetrics(polygon, spec) {
  const dims = computePolygonDimensions(polygon);
  const metric = polygonToLocalMetric(polygon);
  const eaveHeightM = Number(spec?.eave_height_m) || 6.0;
  if (!metric) {
    return {
      areaM2: dims?.areaM2 || 0,
      eaveHeightM,
      peakHeightM: eaveHeightM
    };
  }
  const frame = getRidgeFrame(spec?.ridge_azimuth_deg || 0);
  const bounds = computeUVBounds(metric.points, frame);

  let peakHeightM = eaveHeightM;
  if (spec?.roof_type === 'shed') {
    peakHeightM = evaluateRoofHeightUV(bounds.uMid, bounds.vMax, bounds, spec);
  } else {
    peakHeightM = evaluateRoofHeightUV(bounds.uMid, bounds.vMid, bounds, spec);
  }

  return {
    areaM2: dims?.areaM2 || 0,
    eaveHeightM,
    peakHeightM: Math.max(eaveHeightM, peakHeightM)
  };
}

/**
 * Clips a 2D polygon (array of [u, v] points) against a half-plane: a*u + b*v + c >= 0.
 */
function clipPolygonHalfPlane(poly, a, b, c) {
  if (!poly || poly.length < 3) return [];
  const out = [];
  const eps = 1e-7;
  const evalFn = (p) => a * p[0] + b * p[1] + c;

  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i];
    const next = poly[(i + 1) % poly.length];
    const dc = evalFn(curr);
    const dn = evalFn(next);
    const currIn = dc >= -eps;
    const nextIn = dn >= -eps;

    if (currIn) {
      out.push(curr);
    }
    if (currIn !== nextIn) {
      const denom = dc - dn;
      if (Math.abs(denom) > 1e-12) {
        const t = dc / denom;
        out.push([curr[0] + t * (next[0] - curr[0]), curr[1] + t * (next[1] - curr[1])]);
      }
    }
  }

  // Deduplicate consecutive near-identical vertices
  const cleaned = [];
  for (let i = 0; i < out.length; i++) {
    const p = out[i];
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-4) {
      cleaned.push(p);
    }
  }
  if (
    cleaned.length > 1 &&
    Math.hypot(cleaned[0][0] - cleaned[cleaned.length - 1][0], cleaned[0][1] - cleaned[cleaned.length - 1][1]) <= 1e-4
  ) {
    cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : [];
}

/**
 * Ear-clipping triangulation for a simple CCW 2D polygon.
 * Returns array of triangles [[p0, p1, p2], ...].
 */
function triangulatePolygon2D(pts) {
  if (!pts || pts.length < 3) return [];
  if (pts.length === 3) return [[pts[0], pts[1], pts[2]]];

  const verts = pts.map((p) => [p[0], p[1]]);
  // Ensure CCW
  let area = 0;
  for (let i = 0; i < verts.length; i++) {
    const j = (i + 1) % verts.length;
    area += verts[i][0] * verts[j][1] - verts[j][0] * verts[i][1];
  }
  if (area < 0) verts.reverse();

  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const ptInTri = (p, a, b, c) => {
    const d1 = cross(a, b, p);
    const d2 = cross(b, c, p);
    const d3 = cross(c, a, p);
    return d1 >= -1e-7 && d2 >= -1e-7 && d3 >= -1e-7;
  };

  const tris = [];
  let guard = verts.length * verts.length + 10;
  while (verts.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < verts.length; i++) {
      const prev = verts[(i - 1 + verts.length) % verts.length];
      const curr = verts[i];
      const next = verts[(i + 1) % verts.length];
      if (cross(prev, curr, next) <= 1e-7) continue;

      let containsOther = false;
      for (let j = 0; j < verts.length; j++) {
        if (j === i || j === (i - 1 + verts.length) % verts.length || j === (i + 1) % verts.length) continue;
        if (ptInTri(verts[j], prev, curr, next)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push([prev, curr, next]);
        verts.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) {
      // Fallback fan from first vertex if polygon is slightly degenerate
      for (let i = 1; i < verts.length - 1; i++) {
        tris.push([verts[0], verts[i], verts[i + 1]]);
      }
      break;
    }
  }
  if (verts.length === 3) {
    tris.push([verts[0], verts[1], verts[2]]);
  }
  return tris;
}

function shadeColor(baseRgba, nx, ny, nz) {
  // Sun from SSW at ~45 deg elevation for crisp architectural shading
  const lx = -0.35;
  const ly = -0.58;
  const lz = 0.74;
  const len = Math.hypot(nx, ny, nz) || 1;
  const dot = Math.max(0, (nx * lx + ny * ly + nz * lz) / len);
  const factor = 0.62 + 0.38 * dot;
  return [
    Math.min(1, baseRgba[0] * factor),
    Math.min(1, baseRgba[1] * factor),
    Math.min(1, baseRgba[2] * factor),
    baseRgba[3]
  ];
}

function computeTriNormal(p0, p1, p2) {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const az = p1[2] - p0[2];
  const bx = p2[0] - p0[0];
  const by = p2[1] - p0[1];
  const bz = p2[2] - p0[2];
  return [
    ay * bz - az * by,
    az * bx - ax * bz,
    ax * by - ay * bx
  ];
}

/**
 * Generates watertight 3D wall + roof triangles and crisp edge lines in local metric
 * coordinates [xEast, yNorth, zUp] relative to the footprint centroid.
 */
export function buildBuilding3DMesh(polygon, spec, options = {}) {
  if (spec?.mode === 'custom_mesh' && Array.isArray(spec.mesh_vertices) && spec.mesh_vertices.length >= 3) {
    const isPreview = Boolean(options.isPreview);
    const transformed = transformCustomRoofVertices(spec);
    const metricFallback = polygonToLocalMetric(polygon);
    const center = Array.isArray(spec.anchor_lng_lat) && spec.anchor_lng_lat.length >= 2
      ? [Number(spec.anchor_lng_lat[0]), Number(spec.anchor_lng_lat[1])]
      : (metricFallback?.center || [0, 0]);
    const mPerLon = metersPerDegLon(center[1]);

    const wallBaseColor = isPreview ? [0.95, 0.91, 0.84, 0.96] : [0.89, 0.91, 0.94, 0.96];
    const roofBaseColor = isPreview ? [0.86, 0.36, 0.14, 0.98] : [0.36, 0.42, 0.50, 0.98];
    const edgeColor = isPreview ? [0.98, 0.78, 0.32, 0.95] : [0.18, 0.22, 0.28, 0.85];

    const triangles = [];
    const edges = [];

    const faces = Array.isArray(spec.mesh_faces) ? spec.mesh_faces : [];
    // Count undirected edge usage across all roof triangles so we only extrude
    // walls and draw perimeter outlines on true boundary edges (count === 1),
    // never on internal triangle diagonals or convex-hull shortcuts.
    const edgeCounts = new Map();
    const edgePairs = new Map();
    const countEdge = (u, v) => {
      const a = Math.min(u, v);
      const b = Math.max(u, v);
      const key = `${a}:${b}`;
      edgeCounts.set(key, (edgeCounts.get(key) || 0) + 1);
      if (!edgePairs.has(key)) edgePairs.set(key, [u, v]);
    };

    for (const tri of faces) {
      if (!Array.isArray(tri) || tri.length < 3) continue;
      const [i0, i1, i2] = tri;
      const p0 = transformed[i0];
      const p1 = transformed[i1];
      const p2 = transformed[i2];
      if (!p0 || !p1 || !p2) continue;
      countEdge(i0, i1);
      countEdge(i1, i2);
      countEdge(i2, i0);
      let [nx, ny, nz] = computeTriNormal(p0, p1, p2);
      if (nz < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      triangles.push({ p0, p1, p2, color: shadeColor(roofBaseColor, nx, ny, nz), isRoof: nz > 0.05 });
    }

    // Extrude vertical walls straight down to z = 0 along every true boundary edge
    const extrudedVerts = new Set();
    for (const [key, count] of edgeCounts.entries()) {
      if (count !== 1) continue;
      const [u, v] = edgePairs.get(key);
      const a = transformed[u];
      const b = transformed[v];
      if (!a || !b) continue;

      // Top roof perimeter edge
      edges.push({ p0: [a[0], a[1], a[2] + 0.03], p1: [b[0], b[1], b[2] + 0.03], color: edgeColor });

      // Vertical wall quad straight down from edge (a -> b) to ground (z = 0)
      if (a[2] > 0.01 || b[2] > 0.01) {
        const g0 = [a[0], a[1], 0];
        const g1 = [b[0], b[1], 0];
        const edx = b[0] - a[0];
        const edy = b[1] - a[1];
        const wCol = shadeColor(wallBaseColor, edy, -edx, 0);
        triangles.push({ p0: g0, p1: g1, p2: b, color: wCol, isRoof: false });
        triangles.push({ p0: g0, p1: b, p2: a, color: wCol, isRoof: false });

        if (!extrudedVerts.has(u) && a[2] > 0.05) {
          extrudedVerts.add(u);
          edges.push({ p0: g0, p1: a, color: edgeColor });
        }
        if (!extrudedVerts.has(v) && b[2] > 0.05) {
          extrudedVerts.add(v);
          edges.push({ p0: g1, p1: b, color: edgeColor });
        }
      }
    }

    return { center, mPerLon, triangles, edges };
  }

  const metric = polygonToLocalMetric(polygon);
  if (!metric) return null;

  const isPreview = Boolean(options.isPreview);
  const frame = getRidgeFrame(spec?.ridge_azimuth_deg || 0);
  const bounds = computeUVBounds(metric.points, frame);
  const roofType = spec?.roof_type || 'gable';

  const uvToXY = (u, v) => [
    u * frame.ux + v * frame.vx,
    u * frame.uy + v * frame.vy
  ];
  const uvPts = metric.points.map(([x, y]) => [
    x * frame.ux + y * frame.uy,
    x * frame.vx + y * frame.vy
  ]);

  // Partition footprint into planar roof facets
  let roofFacetsUV = [uvPts];
  const vSplits = [];

  if (roofType === 'gable' || roofType === 'a_frame') {
    vSplits.push(bounds.vMid);
    roofFacetsUV = [
      clipPolygonHalfPlane(uvPts, 0, -1, bounds.vMid),
      clipPolygonHalfPlane(uvPts, 0, 1, -bounds.vMid)
    ].filter((p) => p.length >= 3);
  } else if (roofType === 'gambrel') {
    const v1 = bounds.vMid - 0.55 * bounds.halfW;
    const v2 = bounds.vMid;
    const v3 = bounds.vMid + 0.55 * bounds.halfW;
    vSplits.push(v1, v2, v3);
    const leftOuter = clipPolygonHalfPlane(uvPts, 0, -1, v1);
    const leftInner = clipPolygonHalfPlane(clipPolygonHalfPlane(uvPts, 0, 1, -v1), 0, -1, v2);
    const rightInner = clipPolygonHalfPlane(clipPolygonHalfPlane(uvPts, 0, 1, -v2), 0, -1, v3);
    const rightOuter = clipPolygonHalfPlane(uvPts, 0, 1, -v3);
    roofFacetsUV = [leftOuter, leftInner, rightInner, rightOuter].filter((p) => p.length >= 3);
  } else if (roofType === 'hip') {
    // 4 hip facets divided by dv <= du and u/v midlines
    const ridgeHalf = Math.max(0, bounds.halfL - bounds.halfW);
    const uA = bounds.uMid - ridgeHalf;
    const uB = bounds.uMid + ridgeHalf;
    const vm = bounds.vMid;
    vSplits.push(vm);

    // Side 1 (v <= vm, bounded by diagonals from uA and uB)
    let f1 = clipPolygonHalfPlane(uvPts, 0, -1, vm);
    f1 = clipPolygonHalfPlane(f1, 1, 1, -(uA + vm));
    f1 = clipPolygonHalfPlane(f1, -1, 1, uB - vm);

    // Side 2 (v >= vm, bounded by diagonals from uA and uB)
    let f2 = clipPolygonHalfPlane(uvPts, 0, 1, -vm);
    f2 = clipPolygonHalfPlane(f2, 1, -1, -(uA - vm));
    f2 = clipPolygonHalfPlane(f2, -1, -1, uB + vm);

    // End 1 (u <= uA side)
    let f3 = clipPolygonHalfPlane(uvPts, -1, -1, uA + vm);
    f3 = clipPolygonHalfPlane(f3, -1, 1, uA - vm);

    // End 2 (u >= uB side)
    let f4 = clipPolygonHalfPlane(uvPts, 1, -1, -(uB - vm));
    f4 = clipPolygonHalfPlane(f4, 1, 1, -(uB + vm));

    roofFacetsUV = [f1, f2, f3, f4].filter((p) => p.length >= 3);
  }

  const wallBaseColor = isPreview ? [0.95, 0.91, 0.84, 0.96] : [0.89, 0.91, 0.94, 0.96];
  const roofBaseColor = isPreview ? [0.86, 0.36, 0.14, 0.98] : [0.36, 0.42, 0.50, 0.98];
  const edgeColor = isPreview ? [0.98, 0.78, 0.32, 0.95] : [0.18, 0.22, 0.28, 0.85];

  const triangles = [];
  const edges = [];

  // 1. Emit roof triangles & facet outline edges
  for (const facet of roofFacetsUV) {
    const tris2D = triangulatePolygon2D(facet);
    for (const [a, b, c] of tris2D) {
      const xyA = uvToXY(a[0], a[1]);
      const xyB = uvToXY(b[0], b[1]);
      const xyC = uvToXY(c[0], c[1]);
      const p0 = [xyA[0], xyA[1], evaluateRoofHeightUV(a[0], a[1], bounds, spec)];
      const p1 = [xyB[0], xyB[1], evaluateRoofHeightUV(b[0], b[1], bounds, spec)];
      const p2 = [xyC[0], xyC[1], evaluateRoofHeightUV(c[0], c[1], bounds, spec)];
      let [nx, ny, nz] = computeTriNormal(p0, p1, p2);
      if (nz < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      triangles.push({ p0, p1, p2, color: shadeColor(roofBaseColor, nx, ny, nz), isRoof: nz > 0.05 });
    }

    for (let i = 0; i < facet.length; i++) {
      const a = facet[i];
      const b = facet[(i + 1) % facet.length];
      const xyA = uvToXY(a[0], a[1]);
      const xyB = uvToXY(b[0], b[1]);
      const p0 = [xyA[0], xyA[1], evaluateRoofHeightUV(a[0], a[1], bounds, spec) + 0.03];
      const p1 = [xyB[0], xyB[1], evaluateRoofHeightUV(b[0], b[1], bounds, spec) + 0.03];
      edges.push({ p0, p1, color: edgeColor });
    }
  }

  // 2. Emit exterior walls (subdivided at any vSplits so gable/gambrel ends are watertight)
  for (let i = 0; i < uvPts.length; i++) {
    const a = uvPts[i];
    const b = uvPts[(i + 1) % uvPts.length];

    const ts = [0, 1];
    const dv = b[1] - a[1];
    if (Math.abs(dv) > 1e-6) {
      for (const vs of vSplits) {
        const t = (vs - a[1]) / dv;
        if (t > 1e-4 && t < 1 - 1e-4) ts.push(t);
      }
    }
    ts.sort((x, y) => x - y);

    for (let s = 0; s < ts.length - 1; s++) {
      const t0 = ts[s];
      const t1 = ts[s + 1];
      const u0 = a[0] + t0 * (b[0] - a[0]);
      const v0 = a[1] + t0 * (b[1] - a[1]);
      const u1 = a[0] + t1 * (b[0] - a[0]);
      const v1 = a[1] + t1 * (b[1] - a[1]);

      const xy0 = uvToXY(u0, v0);
      const xy1 = uvToXY(u1, v1);
      const z0 = evaluateRoofHeightUV(u0, v0, bounds, spec);
      const z1 = evaluateRoofHeightUV(u1, v1, bounds, spec);

      const g0 = [xy0[0], xy0[1], 0];
      const g1 = [xy1[0], xy1[1], 0];
      const r0 = [xy0[0], xy0[1], z0];
      const r1 = [xy1[0], xy1[1], z1];

      // Outward wall normal for CCW footprint edge (xy0 -> xy1) is (dy, -dx, 0)
      const edx = xy1[0] - xy0[0];
      const edy = xy1[1] - xy0[1];
      const wCol = shadeColor(wallBaseColor, edy, -edx, 0);

      triangles.push({ p0: g0, p1: g1, p2: r1, color: wCol, isRoof: false });
      triangles.push({ p0: g0, p1: r1, p2: r0, color: wCol, isRoof: false });
    }

    // Vertical corner edge
    const xyA = uvToXY(a[0], a[1]);
    const zA = evaluateRoofHeightUV(a[0], a[1], bounds, spec);
    edges.push({
      p0: [xyA[0], xyA[1], 0],
      p1: [xyA[0], xyA[1], zA],
      color: edgeColor
    });
  }

  return {
    center: metric.center,
    mPerLon: metric.mPerLon,
    triangles,
    edges
  };
}

/**
 * Computes MapLibre camera options placing the viewpoint ~80 ft (~24.4 m) above
 * and ~80 ft (~24.4 m) off to the side of the building footprint.
 */
export function computeBuildingBuilderCamera(polygon, ridgeAzimuthDeg = 0) {
  const metric = polygonToLocalMetric(polygon);
  if (!metric) return null;

  const [cLon, cLat] = metric.center;
  // 80 ft = 24.384 m up & 24.384 m horizontally -> ~45-50 deg pitch, ~34.5 m slant distance
  // At zoom z, MapLibre meters/pixel = 78271.51696 * cos(lat) / 2^z (512px tile scale).
  // Target ~0.075 m/px so a ~35-55m ground swath fits cleanly in a ~600-800px viewport.
  const cosLat = Math.max(0.2, Math.cos((cLat * Math.PI) / 180));
  const targetMetersPerPx = 0.085;
  const rawZoom = Math.log2((78271.51696 * cosLat) / targetMetersPerPx);
  const zoom = Math.min(20.2, Math.max(18.2, Number(rawZoom.toFixed(2))));

  return {
    center: [cLon, cLat],
    zoom,
    pitch: 50,
    bearing: ((Number(ridgeAzimuthDeg) || 0) + 35) % 360
  };
}

function compassDirectionFromAzimuth(azDeg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round((((azDeg % 360) + 360) % 360) / 45) % 8;
  return dirs[idx];
}

/**
 * Ray-casting point-in-polygon test for a WGS84 [lon, lat] point and ring.
 */
export function isPointInPolygonRing(pt, ring) {
  if (!Array.isArray(pt) || pt.length < 2 || !Array.isArray(ring) || ring.length < 3) return false;
  const x = pt[0];
  const y = pt[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = ((yi > y) !== (yj > y)) &&
      (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-18) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Clamps a WGS84 [lon, lat] point to stay inside `ring`.
 * If already inside, returns `[lon, lat]` unchanged; otherwise projects onto the nearest edge of `ring`.
 */
export function clampPointToPolygon(pt, ring) {
  if (!Array.isArray(pt) || pt.length < 2 || !Array.isArray(ring) || ring.length < 3) return pt;
  if (isPointInPolygonRing(pt, ring)) return [pt[0], pt[1]];

  const open = openPolygonRing(ring);
  const n = open.length;
  if (n < 3) return [pt[0], pt[1]];

  const px = pt[0];
  const py = pt[1];
  let bestDistSq = Infinity;
  let bestPt = [px, py];

  for (let i = 0; i < n; i++) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-18 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / lenSq)) : 0;
    const qx = a[0] + t * dx;
    const qy = a[1] + t * dy;
    const dSq = (px - qx) * (px - qx) + (py - qy) * (py - qy);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestPt = [qx, qy];
    }
  }
  return bestPt;
}

/**
 * Extracts selectable rooftop drawing surfaces from `shadeOverrides`:
 *  - For 3D buildings (`simulated` or `custom_mesh`), groups coplanar upward-facing
 *    roof triangles (`nz > 0.05`) into individual selectable 2D WGS84 roof face polygons.
 *  - For designated geology / scanned building spaces (`to_geology` or `building` from_canopy),
 *    returns the designated footprint polygon.
 */
export function extractBuildingRoofFaces(overrides) {
  if (!Array.isArray(overrides) || overrides.length === 0) return [];
  const faces = [];

  for (const ov of overrides) {
    if (!ov) continue;
    const is3DBuilding =
      ov.type === 'building' &&
      Array.isArray(ov.polygon) &&
      ov.polygon.length >= 3 &&
      ov.building &&
      (ov.building.mode === 'simulated' || ov.building.mode === 'custom_mesh');

    if (is3DBuilding) {
      const mesh = buildBuilding3DMesh(ov.polygon, ov.building);
      if (!mesh || !Array.isArray(mesh.triangles)) continue;
      const roofTris = mesh.triangles.filter((t) => t && t.isRoof);
      if (roofTris.length === 0) continue;

      // Group coplanar roof triangles by unit upward normal and plane offset
      const groups = [];
      for (const tri of roofTris) {
        let [nx, ny, nz] = computeTriNormal(tri.p0, tri.p1, tri.p2);
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen < 1e-9) continue;
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
        if (nz < 0) {
          nx = -nx;
          ny = -ny;
          nz = -nz;
        }
        if (nz <= 0.05) continue;
        const d = nx * tri.p0[0] + ny * tri.p0[1] + nz * tri.p0[2];
        let matched = null;
        for (const g of groups) {
          const dot = nx * g.normal[0] + ny * g.normal[1] + nz * g.normal[2];
          if (dot > 0.996 && Math.abs(d - g.d) < 0.25) {
            matched = g;
            break;
          }
        }
        if (matched) {
          matched.tris.push(tri);
        } else {
          groups.push({ normal: [nx, ny, nz], d, tris: [tri] });
        }
      }

      const [cLon, cLat] = mesh.center;
      const mPerLon = mesh.mPerLon;

      groups.forEach((g, faceIndex) => {
        // Compute area-weighted plane normal & offset so tiny rounding noise in a narrow
        // notch triangle cannot tilt the plane and cause depth-clipping across the roof.
        let sumNx = 0;
        let sumNy = 0;
        let sumNz = 0;
        let sumCx = 0;
        let sumCy = 0;
        let sumCz = 0;
        let totalWeight = 0;
        const origVerts = [];
        const triRingsWgs84 = [];

        for (const tri of g.tris) {
          const area2 =
            (tri.p1[0] - tri.p0[0]) * (tri.p2[1] - tri.p0[1]) -
            (tri.p1[1] - tri.p0[1]) * (tri.p2[0] - tri.p0[0]);
          const w = Math.abs(area2);
          if (w < 1e-4) continue;
          let [tnx, tny, tnz] = computeTriNormal(tri.p0, tri.p1, tri.p2);
          if (tnz < 0) {
            tnx = -tnx;
            tny = -tny;
            tnz = -tnz;
          }
          sumNx += tnx;
          sumNy += tny;
          sumNz += tnz;
          sumCx += w * ((tri.p0[0] + tri.p1[0] + tri.p2[0]) / 3);
          sumCy += w * ((tri.p0[1] + tri.p1[1] + tri.p2[1]) / 3);
          sumCz += w * ((tri.p0[2] + tri.p1[2] + tri.p2[2]) / 3);
          totalWeight += w;
          origVerts.push(tri.p0, tri.p1, tri.p2);

          const pts3 = area2 >= 0 ? [tri.p0, tri.p1, tri.p2] : [tri.p0, tri.p2, tri.p1];
          const r = pts3.map((p) => [
            Number((cLon + p[0] / mPerLon).toFixed(7)),
            Number((cLat + p[1] / METERS_PER_DEG_LAT).toFixed(7))
          ]);
          r.push([r[0][0], r[0][1]]);
          triRingsWgs84.push(r);
        }
        if (triRingsWgs84.length === 0 || totalWeight <= 0) return;

        const nLen = Math.hypot(sumNx, sumNy, sumNz) || 1;
        const nx = sumNx / nLen;
        const ny = sumNy / nLen;
        const nz = sumNz / nLen;
        const planeD =
          (nx * sumCx + ny * sumCy + nz * sumCz) / totalWeight;

        const ring = triRingsWgs84.length === 1
          ? triRingsWgs84[0]
          : unionPolygonRings(triRingsWgs84);
        if (!ring || ring.length < 4) return;

        const dims = computePolygonDimensions(ring);
        const areaM2 = dims.areaM2 || 0;
        if (areaM2 < 0.5) return;

        // Evaluate exact 3D height at each outer boundary vertex (snapping to original roof
        // vertices when within 5 cm, otherwise evaluating the area-weighted roof plane)
        const evalRoofZ = (x, y) => {
          let bestZ = null;
          let bestD2 = 0.05 * 0.05;
          for (const v of origVerts) {
            const dx = v[0] - x;
            const dy = v[1] - y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
              bestD2 = d2;
              bestZ = v[2];
            }
          }
          if (bestZ !== null) return bestZ;
          return Math.max(0, (planeD - nx * x - ny * y) / nz);
        };

        const openRing = openPolygonRing(ring);
        const perimeterLocal3D = openRing.map(([lon, lat]) => {
          const x = (lon - cLon) * mPerLon;
          const y = (lat - cLat) * METERS_PER_DEG_LAT;
          return [x, y, evalRoofZ(x, y)];
        });
        const perimeterEdges3D = [];
        for (let i = 0; i < perimeterLocal3D.length; i++) {
          perimeterEdges3D.push({
            p0: perimeterLocal3D[i],
            p1: perimeterLocal3D[(i + 1) % perimeterLocal3D.length]
          });
        }

        // Triangulate the clean outer boundary in 2D and lift each vertex to its exact roof z
        const local2D = perimeterLocal3D.map(([x, y]) => [x, y]);
        let signedA = 0;
        for (let i = 0; i < local2D.length; i++) {
          const j = (i + 1) % local2D.length;
          signedA += local2D[i][0] * local2D[j][1] - local2D[j][0] * local2D[i][1];
        }
        if (signedA < 0) local2D.reverse();
        const fillTris2D = triangulatePolygon2D(local2D);
        const lift3D = ([x, y]) => [x, y, evalRoofZ(x, y)];
        const tris3D = fillTris2D.length > 0
          ? fillTris2D.map(([a, b, c]) => ({ p0: lift3D(a), p1: lift3D(b), p2: lift3D(c) }))
          : g.tris.map((t) => ({ p0: t.p0, p1: t.p1, p2: t.p2 }));

        const tiltDeg = (Math.acos(Math.max(-1, Math.min(1, nz))) * 180) / Math.PI;
        const azimuthDeg = ((Math.atan2(nx, ny) * 180) / Math.PI + 360) % 360;
        const faceLabel =
          tiltDeg < 2.0
            ? 'Flat Roof'
            : `Roof Face · ${Math.round(tiltDeg)}° ${compassDirectionFromAzimuth(azimuthDeg)}`;

        faces.push({
          kind: '3d_roof_face',
          buildingId: ov.id,
          faceIndex,
          polygon: ring,
          bbox: dims.bbox,
          areaM2,
          tiltDeg: Number(tiltDeg.toFixed(1)),
          azimuthDeg: Number(azimuthDeg.toFixed(1)),
          normal: [nx, ny, nz],
          planeD,
          evalRoofZ,
          center: [cLon, cLat],
          mPerLon,
          tris3D,
          perimeterEdges3D,
          label: faceLabel
        });
      });
      continue;
    }

    const isGeologyOrScannedBuilding =
      (ov.type === 'to_geology' || ov.type === 'building') &&
      Array.isArray(ov.polygon) &&
      ov.polygon.length >= 3;

    if (isGeologyOrScannedBuilding) {
      const ring = ov.polygon.map((p) => [p[0], p[1]]);
      if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
        ring.push([ring[0][0], ring[0][1]]);
      }
      const dims = computePolygonDimensions(ring);
      faces.push({
        kind: 'geology_building',
        buildingId: ov.id,
        faceIndex: 0,
        polygon: ring,
        bbox: dims.bbox,
        areaM2: dims.areaM2 || 0,
        tiltDeg: null,
        azimuthDeg: null,
        normal: [0, 0, 1],
        label: ov.label || (ov.type === 'to_geology' ? 'Geology Building' : 'Scanned Building')
      });
    }
  }

  return faces;
}

/**
 * Returns the designated roof face / building polygon containing `[lon, lat]`, or null.
 * Prefers 3D roof faces over geology polygons if overlapping.
 */
export function findRoofFaceAtPoint(lngLat, roofFaces) {
  if (!Array.isArray(lngLat) || lngLat.length < 2 || !Array.isArray(roofFaces) || roofFaces.length === 0) {
    return null;
  }
  let fallback = null;
  for (const face of roofFaces) {
    if (!face?.polygon) continue;
    if (face.bbox) {
      const [w, s, e, n] = face.bbox;
      if (lngLat[0] < w || lngLat[0] > e || lngLat[1] < s || lngLat[1] > n) continue;
    }
    if (isPointInPolygonRing(lngLat, face.polygon)) {
      if (face.kind === '3d_roof_face') return face;
      if (!fallback) fallback = face;
    }
  }
  return fallback;
}

/**
 * Builds flush-mounted 3D rooftop panel geometry (solar-blue panel surface triangles,
 * module grid seam lines, and perimeter outline) lifted directly onto a 3D roof face plane.
 */
export function buildFlushRooftopPanels3D(polygon, face) {
  if (!Array.isArray(polygon) || polygon.length < 3 || !face || face.kind !== '3d_roof_face' || !Array.isArray(face.center)) {
    return null;
  }
  const [cLon, cLat] = face.center;
  const mPerLon = face.mPerLon || metersPerDegLon(cLat);
  const open = openPolygonRing(polygon);
  if (open.length < 3) return null;

  const local2D = open.map(([lon, lat]) => [
    (lon - cLon) * mPerLon,
    (lat - cLat) * METERS_PER_DEG_LAT
  ]);
  let signedA = 0;
  for (let i = 0; i < local2D.length; i++) {
    const j = (i + 1) % local2D.length;
    signedA += local2D[i][0] * local2D[j][1] - local2D[j][0] * local2D[i][1];
  }
  if (Math.abs(signedA) < 0.1) return null;
  if (signedA < 0) local2D.reverse();

  const evalZ = (x, y) => {
    if (typeof face.evalRoofZ === 'function') return face.evalRoofZ(x, y);
    const [nx, ny, nz] = face.normal || [0, 0, 1];
    return Math.max(0, ((face.planeD || 0) - nx * x - ny * y) / Math.max(0.05, nz));
  };

  const lift = ([x, y], dz) => [x, y, evalZ(x, y) + dz];

  const perimeterEdges = [];
  for (let i = 0; i < local2D.length; i++) {
    perimeterEdges.push({
      p0: lift(local2D[i], 0.15),
      p1: lift(local2D[(i + 1) % local2D.length], 0.15)
    });
  }

  // Align module grid with the longest edge of the drawn panel polygon
  let bestLenSq = 0;
  let uDir = [1, 0];
  for (let i = 0; i < local2D.length; i++) {
    const a = local2D[i];
    const b = local2D[(i + 1) % local2D.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    if (l2 > bestLenSq) {
      bestLenSq = l2;
      const l = Math.sqrt(l2);
      uDir = [dx / l, dy / l];
    }
  }
  const vDir = [-uDir[1], uDir[0]];

  const uvPts = local2D.map(([x, y]) => [x * uDir[0] + y * uDir[1], x * vDir[0] + y * vDir[1]]);
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const [u, v] of uvPts) {
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }

  const pointInUVPoly = (pu, pv) => {
    let inside = false;
    const n = uvPts.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ui = uvPts[i][0], vi = uvPts[i][1];
      const uj = uvPts[j][0], vj = uvPts[j][1];
      const intersect = ((vi > pv) !== (vj > pv)) &&
        (pu < ((uj - ui) * (pv - vi)) / ((vj - vi) || 1e-12) + ui);
      if (intersect) inside = !inside;
    }
    return inside;
  };

  // Pack only whole discrete solar modules (standard 550W: 1.134 m x 2.278 m, 0.03 m clamp gap)
  // Testing both portrait and landscape orientations and centering the grid in the drawn polygon.
  const MODULE_W = 1.134;
  const MODULE_L = 2.278;
  const GAP = 0.03;

  const packOrientation = (modU, modV) => {
    const stepU = modU + GAP;
    const stepV = modV + GAP;
    const spanU = uMax - uMin;
    const spanV = vMax - vMin;
    const cols = Math.floor((spanU + GAP) / stepU);
    const rows = Math.floor((spanV + GAP) / stepV);
    if (cols <= 0 || rows <= 0) return [];
    const totalU = cols * modU + (cols - 1) * GAP;
    const totalV = rows * modV + (rows - 1) * GAP;
    const startU = uMin + (spanU - totalU) * 0.5;
    const startV = vMin + (spanV - totalV) * 0.5;
    const rects = [];
    for (let r = 0; r < rows; r++) {
      const v0 = startV + r * stepV;
      const v1 = v0 + modV;
      for (let c = 0; c < cols; c++) {
        const u0 = startU + c * stepU;
        const u1 = u0 + modU;
        // Require all 4 corners + center strictly inside the drawn polygon -> zero partial panels
        if (
          pointInUVPoly(u0, v0) &&
          pointInUVPoly(u1, v0) &&
          pointInUVPoly(u1, v1) &&
          pointInUVPoly(u0, v1) &&
          pointInUVPoly(0.5 * (u0 + u1), 0.5 * (v0 + v1))
        ) {
          rects.push([u0, v0, u1, v1]);
        }
      }
    }
    return rects;
  };

  const portraitRects = packOrientation(MODULE_W, MODULE_L);
  const landscapeRects = packOrientation(MODULE_L, MODULE_W);
  const chosenRects = landscapeRects.length > portraitRects.length ? landscapeRects : portraitRects;

  const uvToXY = (u, v) => [u * uDir[0] + v * vDir[0], u * uDir[1] + v * vDir[1]];
  const triangles = [];
  const gridEdges = [];

  for (const [u0, v0, u1, v1] of chosenRects) {
    const c0 = lift(uvToXY(u0, v0), 0.13);
    const c1 = lift(uvToXY(u1, v0), 0.13);
    const c2 = lift(uvToXY(u1, v1), 0.13);
    const c3 = lift(uvToXY(u0, v1), 0.13);
    triangles.push({ p0: c0, p1: c1, p2: c2 });
    triangles.push({ p0: c0, p1: c2, p2: c3 });

    const e0 = lift(uvToXY(u0, v0), 0.145);
    const e1 = lift(uvToXY(u1, v0), 0.145);
    const e2 = lift(uvToXY(u1, v1), 0.145);
    const e3 = lift(uvToXY(u0, v1), 0.145);
    gridEdges.push({ p0: e0, p1: e1 });
    gridEdges.push({ p0: e1, p1: e2 });
    gridEdges.push({ p0: e2, p1: e3 });
    gridEdges.push({ p0: e3, p1: e0 });
  }

  return {
    center: [cLon, cLat],
    mPerLon,
    panelCount: chosenRects.length,
    triangles,
    gridEdges,
    perimeterEdges
  };
}

/**
 * Auto-detects whether panel polygons sit on a designated building roof ('rooftop')
 * or on open ground ('ground_mount').
 */
export function detectDeploymentModeForPolygons(polygons, overrides) {
  if (!Array.isArray(polygons) || polygons.length === 0) return 'ground_mount';
  const roofFaces = extractBuildingRoofFaces(overrides);
  if (roofFaces.length === 0) return 'ground_mount';

  for (const poly of polygons) {
    const open = openPolygonRing(poly);
    if (open.length < 3) continue;
    let cx = 0;
    let cy = 0;
    for (const [lon, lat] of open) {
      cx += lon;
      cy += lat;
    }
    cx /= open.length;
    cy /= open.length;
    if (findRoofFaceAtPoint([cx, cy], roofFaces)) {
      return 'rooftop';
    }
  }
  return 'ground_mount';
}
