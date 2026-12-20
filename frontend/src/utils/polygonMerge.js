/**
 * polygonMerge.js
 * Exact 2D polygon overlap detection and geometric union for same-type areas
 * (panel areas and shade overrides: to_geology, already_cleared, remove_canopy).
 */

import polygonClipping from 'polygon-clipping';
import {
  circleToPolygonAndBbox,
  computePolygonDimensions
} from './geometry.js';

const MIN_OVERLAP_AREA_M2 = 0.05;

/**
 * Normalizes a polygon ring: filters invalid points, removes consecutive duplicates,
 * and ensures the ring is closed (last vertex equals first vertex).
 * Returns null if fewer than 3 distinct vertices remain.
 * @param {Array<[number, number]>} ring
 * @returns {Array<[number, number]> | null}
 */
export function ensureClosedRing(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const cleaned = [];
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1];
      if (prev[0] === x && prev[1] === y) continue;
    }
    cleaned.push([x, y]);
  }
  // Drop trailing duplicate of first point before checking vertex count
  if (
    cleaned.length > 1 &&
    cleaned[0][0] === cleaned[cleaned.length - 1][0] &&
    cleaned[0][1] === cleaned[cleaned.length - 1][1]
  ) {
    cleaned.pop();
  }
  if (cleaned.length < 3) return null;
  cleaned.push([cleaned[0][0], cleaned[0][1]]);
  return cleaned;
}

/**
 * Extracts a closed polygon ring from a shade override object (polygon or legacy circle).
 * @param {object} ov
 * @returns {Array<[number, number]> | null}
 */
export function getOverridePolygonRing(ov) {
  if (!ov || typeof ov !== 'object') return null;
  if (Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
    return ensureClosedRing(ov.polygon);
  }
  if (
    Array.isArray(ov.center) &&
    ov.center.length === 2 &&
    Number.isFinite(Number(ov.center[0])) &&
    Number.isFinite(Number(ov.center[1])) &&
    Number.isFinite(Number(ov.radius_m)) &&
    Number(ov.radius_m) > 0
  ) {
    const { polygon } = circleToPolygonAndBbox(
      [Number(ov.center[0]), Number(ov.center[1])],
      Number(ov.radius_m),
      36
    );
    return ensureClosedRing(polygon);
  }
  return null;
}

function computeRingBbox(ring) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function bboxesOverlap(a, b) {
  return !(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]);
}

/**
 * Returns true if two polygon rings share a positive-area overlap (> 0.05 m²).
 * Mere edge/vertex grazing without interior overlap returns false.
 * @param {Array<[number, number]>} ringA
 * @param {Array<[number, number]>} ringB
 * @returns {boolean}
 */
export function polygonsOverlap(ringA, ringB) {
  const a = ensureClosedRing(ringA);
  const b = ensureClosedRing(ringB);
  if (!a || !b) return false;

  const bboxA = computeRingBbox(a);
  const bboxB = computeRingBbox(b);
  if (!bboxesOverlap(bboxA, bboxB)) return false;

  try {
    const inter = polygonClipping.intersection([a], [b]);
    if (!Array.isArray(inter) || inter.length === 0) return false;
    let totalAreaM2 = 0;
    for (let i = 0; i < inter.length; i++) {
      const poly = inter[i];
      if (!Array.isArray(poly) || !Array.isArray(poly[0]) || poly[0].length < 4) continue;
      totalAreaM2 += computePolygonDimensions(poly[0]).areaM2;
      if (totalAreaM2 >= MIN_OVERLAP_AREA_M2) return true;
    }
    return totalAreaM2 >= MIN_OVERLAP_AREA_M2;
  } catch (err) {
    console.warn('polygonsOverlap check failed:', err);
    return false;
  }
}

/**
 * Computes the geometric union of an array of overlapping polygon rings and returns
 * a single clean closed outer ring (choosing the largest outer ring if slivers exist).
 * @param {Array<Array<[number, number]>>} rings
 * @returns {Array<[number, number]> | null}
 */
export function unionPolygonRings(rings) {
  if (!Array.isArray(rings) || rings.length === 0) return null;
  const valid = rings.map(ensureClosedRing).filter(Boolean);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  try {
    const [first, ...rest] = valid.map((r) => [r]);
    const result = polygonClipping.union(first, ...rest);
    if (!Array.isArray(result) || result.length === 0) return valid[0];

    let bestRing = null;
    let bestArea = -1;
    for (let i = 0; i < result.length; i++) {
      const outer = result[i]?.[0];
      if (!Array.isArray(outer) || outer.length < 4) continue;
      const closed = ensureClosedRing(outer);
      if (!closed) continue;
      const area = computePolygonDimensions(closed).areaM2;
      if (area > bestArea) {
        bestArea = area;
        bestRing = closed;
      }
    }
    return bestRing || valid[0];
  } catch (err) {
    console.warn('unionPolygonRings failed:', err);
    return valid[0];
  }
}

/**
 * Given a list of polygons and a target index, returns the connected component of
 * indices that overlap with targetIndex (including targetIndex itself), or null
 * if no other polygon overlaps it.
 * @param {Array<Array<[number, number]> | null>} rings
 * @param {number} targetIndex
 * @param {Array<boolean>} [eligibleMask]
 * @returns {{ indices: number[], rings: Array<Array<[number, number]>> } | null}
 */
function findConnectedOverlapComponent(rings, targetIndex, eligibleMask = null) {
  if (!Array.isArray(rings) || targetIndex < 0 || targetIndex >= rings.length) return null;
  if (eligibleMask && !eligibleMask[targetIndex]) return null;
  const targetRing = rings[targetIndex];
  if (!targetRing) return null;

  const visited = new Set([targetIndex]);
  const queue = [targetIndex];

  while (queue.length > 0) {
    const cur = queue.shift();
    const curRing = rings[cur];
    if (!curRing) continue;
    for (let i = 0; i < rings.length; i++) {
      if (visited.has(i)) continue;
      if (eligibleMask && !eligibleMask[i]) continue;
      const otherRing = rings[i];
      if (!otherRing) continue;
      if (polygonsOverlap(curRing, otherRing)) {
        visited.add(i);
        queue.push(i);
      }
    }
  }

  if (visited.size <= 1) return null;
  const indices = Array.from(visited).sort((a, b) => a - b);
  return {
    indices,
    rings: indices.map((idx) => rings[idx])
  };
}

/**
 * Finds all shade overrides of the same type that overlap with overrides[targetIndex].
 * Returns null if no overlap exists.
 * @param {Array<object>} overrides
 * @param {number} targetIndex
 */
export function findOverlappingOverrideGroup(overrides, targetIndex) {
  if (!Array.isArray(overrides) || targetIndex < 0 || targetIndex >= overrides.length) return null;
  const target = overrides[targetIndex];
  // Never merge distinct building overrides (each building has independent 3D geometry / roof mesh)
  if (!target || !target.type || target.type === 'building') return null;

  const rings = overrides.map((ov) => (ov && ov.type === target.type ? getOverridePolygonRing(ov) : null));
  const eligible = overrides.map((ov) => Boolean(ov && ov.type === target.type));
  const comp = findConnectedOverlapComponent(rings, targetIndex, eligible);
  if (!comp) return null;
  return {
    type: target.type,
    indices: comp.indices,
    rings: comp.rings
  };
}

/**
 * Finds all panel area polygons that overlap with polygons[targetIndex].
 * Returns null if no overlap exists.
 * @param {Array<Array<[number, number]>>} polygons
 * @param {number} targetIndex
 */
export function findOverlappingPanelGroup(polygons, targetIndex) {
  if (!Array.isArray(polygons) || targetIndex < 0 || targetIndex >= polygons.length) return null;
  const rings = polygons.map(ensureClosedRing);
  return findConnectedOverlapComponent(rings, targetIndex);
}

/**
 * Joins the overrides at the specified indices into a single merged override,
 * preserving the first item's metadata (id, type, label) and position.
 * @param {Array<object>} overrides
 * @param {number[]} indices
 * @returns {{ overrides: Array<object>, mergedOverride: object | null }}
 */
export function joinOverridesAtIndices(overrides, indices) {
  if (!Array.isArray(overrides) || !Array.isArray(indices) || indices.length < 2) {
    return { overrides: Array.isArray(overrides) ? [...overrides] : [], mergedOverride: null };
  }
  const uniqueSorted = Array.from(new Set(indices))
    .filter((idx) => idx >= 0 && idx < overrides.length)
    .sort((a, b) => a - b);
  if (uniqueSorted.length < 2) {
    return { overrides: [...overrides], mergedOverride: null };
  }

  const rings = uniqueSorted.map((idx) => getOverridePolygonRing(overrides[idx])).filter(Boolean);
  const mergedRing = unionPolygonRings(rings);
  if (!mergedRing) {
    return { overrides: [...overrides], mergedOverride: null };
  }

  const dims = computePolygonDimensions(mergedRing);
  const primary = overrides[uniqueSorted[0]];
  const mergedOverride = {
    id: primary.id,
    type: primary.type,
    label: primary.label || '',
    polygon: mergedRing,
    bbox: dims.bbox,
    thumbnail: null,
    ...(primary.building ? { building: { ...primary.building } } : {})
  };

  const dropSet = new Set(uniqueSorted.slice(1));
  const result = [];
  for (let i = 0; i < overrides.length; i++) {
    if (i === uniqueSorted[0]) {
      result.push(mergedOverride);
    } else if (!dropSet.has(i)) {
      result.push(overrides[i]);
    }
  }
  return { overrides: result, mergedOverride };
}

/**
 * Joins the panel polygons at the specified indices into a single merged polygon,
 * preserving the position of the first index.
 * @param {Array<Array<[number, number]>>} polygons
 * @param {number[]} indices
 * @returns {{ polygons: Array<Array<[number, number]>>, mergedPolygon: Array<[number, number]> | null }}
 */
export function joinPanelPolygonsAtIndices(polygons, indices) {
  if (!Array.isArray(polygons) || !Array.isArray(indices) || indices.length < 2) {
    return { polygons: Array.isArray(polygons) ? [...polygons] : [], mergedPolygon: null };
  }
  const uniqueSorted = Array.from(new Set(indices))
    .filter((idx) => idx >= 0 && idx < polygons.length)
    .sort((a, b) => a - b);
  if (uniqueSorted.length < 2) {
    return { polygons: [...polygons], mergedPolygon: null };
  }

  const rings = uniqueSorted.map((idx) => ensureClosedRing(polygons[idx])).filter(Boolean);
  const mergedPolygon = unionPolygonRings(rings);
  if (!mergedPolygon) {
    return { polygons: [...polygons], mergedPolygon: null };
  }

  const dropSet = new Set(uniqueSorted.slice(1));
  const result = [];
  for (let i = 0; i < polygons.length; i++) {
    if (i === uniqueSorted[0]) {
      result.push(mergedPolygon);
    } else if (!dropSet.has(i)) {
      result.push(polygons[i]);
    }
  }
  return { polygons: result, mergedPolygon };
}

/**
 * Automatically merges all overlapping same-type shade overrides in a list.
 * Used for migrating existing saved profiles and persisted app state.
 * @param {Array<object>} overrides
 * @returns {{ overrides: Array<object>, mergedCount: number, changed: boolean }}
 */
export function mergeOverlappingOverrides(overrides) {
  if (!Array.isArray(overrides) || overrides.length < 2) {
    return {
      overrides: Array.isArray(overrides) ? overrides : [],
      mergedCount: 0,
      changed: false
    };
  }

  const rings = overrides.map(getOverridePolygonRing);
  const visited = new Set();
  const result = [];
  let mergedCount = 0;

  for (let i = 0; i < overrides.length; i++) {
    if (visited.has(i)) continue;
    const ov = overrides[i];
    if (!ov || !ov.type || ov.type === 'building' || !rings[i]) {
      visited.add(i);
      result.push(ov);
      continue;
    }

    const eligible = overrides.map((item, idx) => Boolean(!visited.has(idx) && item && item.type === ov.type && item.type !== 'building'));
    const comp = findConnectedOverlapComponent(rings, i, eligible);
    if (!comp) {
      visited.add(i);
      result.push(ov);
      continue;
    }

    comp.indices.forEach((idx) => visited.add(idx));
    const mergedRing = unionPolygonRings(comp.rings);
    if (mergedRing) {
      const dims = computePolygonDimensions(mergedRing);
      result.push({
        id: ov.id,
        type: ov.type,
        label: ov.label || '',
        polygon: mergedRing,
        bbox: dims.bbox,
        thumbnail: null,
        ...(ov.building ? { building: { ...ov.building } } : {})
      });
      mergedCount += comp.indices.length - 1;
    } else {
      comp.indices.forEach((idx) => result.push(overrides[idx]));
    }
  }

  return {
    overrides: result,
    mergedCount,
    changed: mergedCount > 0
  };
}

/**
 * Automatically merges all overlapping panel polygons in a list.
 * Used for migrating existing saved profiles and persisted app state.
 * @param {Array<Array<[number, number]>>} polygons
 * @returns {{ polygons: Array<Array<[number, number]>>, mergedCount: number, changed: boolean }}
 */
export function mergeOverlappingPanelPolygons(polygons) {
  if (!Array.isArray(polygons) || polygons.length < 2) {
    return {
      polygons: Array.isArray(polygons) ? polygons : [],
      mergedCount: 0,
      changed: false
    };
  }

  const rings = polygons.map(ensureClosedRing);
  const visited = new Set();
  const result = [];
  let mergedCount = 0;

  for (let i = 0; i < polygons.length; i++) {
    if (visited.has(i)) continue;
    if (!rings[i]) {
      visited.add(i);
      result.push(polygons[i]);
      continue;
    }

    const eligible = polygons.map((_, idx) => !visited.has(idx));
    const comp = findConnectedOverlapComponent(rings, i, eligible);
    if (!comp) {
      visited.add(i);
      result.push(polygons[i]);
      continue;
    }

    comp.indices.forEach((idx) => visited.add(idx));
    const mergedRing = unionPolygonRings(comp.rings);
    if (mergedRing) {
      result.push(mergedRing);
      mergedCount += comp.indices.length - 1;
    } else {
      comp.indices.forEach((idx) => result.push(polygons[idx]));
    }
  }

  return {
    polygons: result,
    mergedCount,
    changed: mergedCount > 0
  };
}
