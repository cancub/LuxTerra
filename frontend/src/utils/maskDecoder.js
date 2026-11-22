/**
 * High-performance bitmask decoder for LuxTerra shadow masks.
 * Unpacks 1-bit-per-pixel Base64 buffers into typed arrays and ImageData.
 */

import { METERS_PER_DEG_LAT, metersPerDegLon as getMetersPerDegLon } from './geometry.js';

// RGBA: (15, 23, 42, 0.70) => Little-endian 32-bit unsigned word: (178 << 24) | (42 << 16) | (23 << 8) | 15
export const TERRAIN_SHADOW_WORD = (((178 << 24) | (42 << 16) | (23 << 8) | 15) >>> 0); // 0xB22a170f
export const SHADOW_PIXEL_WORD = TERRAIN_SHADOW_WORD; // Backwards compatibility

// RGBA: (22, 60, 45, 0.45) => Little-endian 32-bit unsigned word: (115 << 24) | (45 << 16) | (60 << 8) | 22
export const CANOPY_SHADOW_WORD = (((115 << 24) | (45 << 16) | (60 << 8) | 22) >>> 0);  // 0x732d3c16

// Stepped green-to-dark-shadow canopy gradient (levels 1..6); level 7+ saturates to TERRAIN_SHADOW_WORD
const rgbaWord = (r, g, b, a) => (((a << 24) | (b << 16) | (g << 8) | r) >>> 0);
export const CANOPY_SHADE_WORDS = [
  CANOPY_SHADOW_WORD,             // Level 1: light tree canopy (baseline tau)
  rgbaWord(20, 54, 43, 126),      // Level 2
  rgbaWord(19, 48, 42, 137),      // Level 3
  rgbaWord(17, 42, 40, 148),      // Level 4
  rgbaWord(16, 36, 39, 159),      // Level 5
  rgbaWord(15, 30, 38, 170),      // Level 6: dense stacked canopy
];

export const SUN_PIXEL_WORD = 0x00000000; // 100% transparent

const RAINBOW_POTENTIAL_STOPS = [
  { p: 0, r: 30, g: 64, b: 175, a: 200 },   // Deep Blue (#1e40af)
  { p: 25, r: 6, g: 182, b: 212, a: 200 },  // Cyan (#06b6d4)
  { p: 50, r: 34, g: 197, b: 94, a: 200 },  // Green (#22c55e)
  { p: 75, r: 250, g: 204, b: 21, a: 202 }, // Yellow/Amber (#facc15)
  { p: 100, r: 239, g: 68, b: 68, a: 208 }, // Bright Red (#ef4444)
];

// ColorBrewer RdBu (reversed): Blue -> Pale Neutral -> Red (deuteranopia/protanopia/tritanopia safe)
const COLORBLIND_POTENTIAL_STOPS = [
  { p: 0, r: 30, g: 58, b: 138, a: 208 },    // Deep Blue (#1e3a8a)
  { p: 25, r: 59, g: 130, b: 246, a: 202 },  // Medium Blue (#3b82f6)
  { p: 50, r: 226, g: 232, b: 240, a: 145 }, // Pale Neutral (#e2e8f0)
  { p: 75, r: 248, g: 113, b: 113, a: 202 }, // Coral / Light Red (#f87171)
  { p: 100, r: 220, g: 38, b: 38, a: 210 },  // Deep Red (#dc2626)
];

function buildPotentialLut(stops) {
  const lut = new Uint32Array(256);
  for (let v = 0; v <= 100; v++) {
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (v >= stops[k].p && v <= stops[k + 1].p) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1, s1.p - s0.p);
    const t = (v - s0.p) / span;
    const r = Math.round(s0.r + (s1.r - s0.r) * t);
    const g = Math.round(s0.g + (s1.g - s0.g) * t);
    const b = Math.round(s0.b + (s1.b - s0.b) * t);
    const a = Math.round(s0.a + (s1.a - s0.a) * t);
    lut[v] = rgbaWord(r, g, b, a);
  }
  for (let v = 101; v < 255; v++) {
    lut[v] = lut[100];
  }
  lut[255] = SUN_PIXEL_WORD; // Outside context_polygon sentinel -> transparent
  return lut;
}

export const SOLAR_POTENTIAL_LUT = buildPotentialLut(RAINBOW_POTENTIAL_STOPS);
export const SOLAR_POTENTIAL_COLORBLIND_LUT = buildPotentialLut(COLORBLIND_POTENTIAL_STOPS);

export const GEOLOGY_LUT = (() => {
  const lut = new Uint32Array(256);
  for (let v = 0; v < 255; v++) {
    const t = v / 254.0;
    const r = Math.round(78 + t * 142);  // #4e -> #dc (warm stone/ochre)
    const g = Math.round(68 + t * 118);  // #44 -> #ba
    const b = Math.round(62 + t * 84);   // #3e -> #92
    const a = 192;
    lut[v] = rgbaWord(r, g, b, a);
  }
  lut[255] = SUN_PIXEL_WORD; // Outside Shadow Box sentinel -> transparent
  return lut;
})();

export const CANOPY_HEIGHT_LUT = (() => {
  const lut = new Uint32Array(256);
  lut[0] = SUN_PIXEL_WORD;
  for (let val = 1; val < 256; val++) {
    const t = Math.min(1, val / 30); // 0..15m+
    const r = Math.round(16 + 18 * (1 - t));
    const g = Math.round(185 + 50 * t);
    const b = Math.round(80 + 40 * (1 - t));
    const a = Math.round(135 + 85 * t);
    lut[val] = rgbaWord(r, g, b, a);
  }
  return lut;
})();

/**
 * Alpha-blends srcWord (little-endian RGBA) over dstWord, optionally scaling src alpha by srcAlphaScale (0..1).
 */
export function blendWordOver(dstWord, srcWord, srcAlphaScale = 1.0) {
  const saRaw = (srcWord >>> 24) & 0xFF;
  if (saRaw === 0 || srcAlphaScale <= 0) return dstWord;
  const sa = Math.min(255, Math.round(saRaw * srcAlphaScale));
  if (sa === 0) return dstWord;
  if (dstWord === 0) {
    return ((sa << 24) | (srcWord & 0x00FFFFFF)) >>> 0;
  }
  const da = (dstWord >>> 24) & 0xFF;
  const sr = srcWord & 0xFF;
  const sg = (srcWord >>> 8) & 0xFF;
  const sb = (srcWord >>> 16) & 0xFF;
  const dr = dstWord & 0xFF;
  const dg = (dstWord >>> 8) & 0xFF;
  const db = (dstWord >>> 16) & 0xFF;

  const aSrc = sa / 255.0;
  const aDst = da / 255.0;
  const aOut = aSrc + aDst * (1.0 - aSrc);
  if (aOut <= 1e-6) return 0;
  const or = Math.round((sr * aSrc + dr * aDst * (1.0 - aSrc)) / aOut);
  const og = Math.round((sg * aSrc + dg * aDst * (1.0 - aSrc)) / aOut);
  const ob = Math.round((sb * aSrc + db * aDst * (1.0 - aSrc)) / aOut);
  const oa = Math.round(aOut * 255.0);
  return rgbaWord(or, og, ob, oa);
}

/**
 * Decodes a 1-byte-per-pixel solar potential grid (0..100, 255=outside) into ImageData
 * using either the colorblind-safe Blue-Neutral-Red scale or classic rainbow scale.
 */
export function decodeSolarPotentialToImageData(potentialBytes, rows, cols, ctx = null, scratchImageData = null, scale = 'colorblind') {
  const totalPixels = rows * cols;
  let imgData;
  if (scratchImageData && scratchImageData.width === cols && scratchImageData.height === rows) {
    imgData = scratchImageData;
  } else if (ctx && typeof ctx.createImageData === 'function') {
    imgData = ctx.createImageData(cols, rows);
  } else if (typeof ImageData !== 'undefined') {
    imgData = new ImageData(cols, rows);
  } else {
    imgData = {
      width: cols,
      height: rows,
      data: new Uint8ClampedArray(totalPixels * 4)
    };
  }

  const lut = scale === 'rainbow' ? SOLAR_POTENTIAL_LUT : SOLAR_POTENTIAL_COLORBLIND_LUT;
  const bytes = typeof potentialBytes === 'string' ? base64ToBytes(potentialBytes) : potentialBytes;
  const data32 = new Uint32Array(imgData.data.buffer);
  const len = Math.min(totalPixels, bytes ? bytes.length : 0);
  for (let i = 0; i < len; i++) {
    data32[i] = lut[bytes[i]];
  }
  for (let i = len; i < totalPixels; i++) {
    data32[i] = SUN_PIXEL_WORD;
  }
  return imgData;
}

/**
 * Decodes a Base64 string into a Uint8Array byte buffer.
 * Compatible with both Browser (atob) and Node (Buffer).
 */
export function base64ToBytes(base64Str) {
  if (!base64Str) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const binary = atob(base64Str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } else if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64Str, 'base64'));
  }
  throw new Error('No base64 decoding implementation available');
}

/**
 * Decodes a bit-packed Base64 string into a flat Uint8Array (1 = unshaded, 0 = shaded).
 */
export function decodeBitmask(base64Str, rows, cols) {
  const totalPixels = rows * cols;
  const result = new Uint8Array(totalPixels);
  if (totalPixels === 0 || !base64Str) return result;

  const packed = base64ToBytes(base64Str);
  let pixelIdx = 0;

  for (let i = 0; i < packed.length && pixelIdx < totalPixels; i++) {
    const byte = packed[i];
    for (let b = 7; b >= 0 && pixelIdx < totalPixels; b--) {
      result[pixelIdx++] = (byte >> b) & 1;
    }
  }

  return result;
}

/**
 * Decodes nibble-packed (or 1-byte-per-pixel) Base64 canopy shade levels (0..15) into a flat Uint8Array.
 */
export function decodeCanopyShadeLevels(base64Str, totalPixels) {
  const result = new Uint8Array(totalPixels);
  if (totalPixels === 0 || !base64Str) return result;
  const bytes = typeof base64Str === 'string' ? base64ToBytes(base64Str) : base64Str;
  const isNibblePacked = bytes.length < totalPixels && bytes.length === ((totalPixels + 1) >> 1);
  for (let i = 0; i < totalPixels; i++) {
    if (isNibblePacked) {
      result[i] = (i & 1) === 0 ? (bytes[i >> 1] >> 4) & 0x0F : bytes[i >> 1] & 0x0F;
    } else if (i < bytes.length) {
      result[i] = bytes[i];
    }
  }
  return result;
}

/**
 * Decodes a bit-packed Base64 string directly into an HTML5 Canvas ImageData.
 * Directly writes 32-bit pixel words for maximum rendering throughput.
 * If panelShadowBytes is provided, panel shadows are merged as TERRAIN_SHADOW_WORD
 * without double-darkening on intersection.
 */
export function decodeBitmaskToImageData(base64Str, rows, cols, ctx, panelShadowBytes = null, outTerrain = null, outImageData = null) {
  const totalPixels = rows * cols;
  const imgData = (outImageData && outImageData.width === cols && outImageData.height === rows)
    ? outImageData
    : (ctx ? ctx.createImageData(cols, rows) : { width: cols, height: rows, data: new Uint8ClampedArray(totalPixels * 4) });
  const data32 = new Uint32Array(imgData.data.buffer);
  
  if (totalPixels === 0 || !base64Str) return imgData;

  const packed = base64ToBytes(base64Str);
  let pixelIdx = 0;

  for (let i = 0; i < packed.length && pixelIdx < totalPixels; i++) {
    const byte = packed[i];
    for (let b = 7; b >= 0 && pixelIdx < totalPixels; b--) {
      const isTerrainSun = (byte >> b) & 1;
      if (outTerrain) outTerrain[pixelIdx] = isTerrainSun;
      const inPanelShadow = panelShadowBytes ? (panelShadowBytes[pixelIdx] !== 0) : false;
      data32[pixelIdx++] = (isTerrainSun && !inPanelShadow) ? SUN_PIXEL_WORD : TERRAIN_SHADOW_WORD;
    }
  }

  return imgData;
}

/**
 * Decodes dual-channel bit-packed Base64 strings (terrain + canopy) into an HTML5 Canvas ImageData.
 * Directly writes:
 *   - TERRAIN_SHADOW_WORD if terrain is occluded (bit == 0) OR if in panel shadow on sunlit ground
 *   - CANOPY_SHADOW_WORD if canopy is occluded (bit == 0 and terrain bit == 1)
 *   - SUN_PIXEL_WORD if unshaded (both bits == 1 and not in panel shadow)
 *
 * Ensures strictly binary shadow coloring and physical occlusion precedence:
 *   - Tree canopy blocks direct sunbeams; panel ground shadows cannot penetrate or override tree canopy shade
 *   - Panel ground shadows only project onto direct sunlit ground (terrain bit == 1 && canopy bit == 1)
 *   - geological shadow = TERRAIN_SHADOW_WORD
 *   - panel shadow = TERRAIN_SHADOW_WORD
 *   - geological + panel shadow = TERRAIN_SHADOW_WORD (no darkening)
 */
export function decodeDualBitmasksToImageData(terrainB64, canopyB64, rows, cols, ctx, panelShadowBytes = null, canopyShadeB64 = null, outMasks = null, outImageData = null) {
  const totalPixels = rows * cols;
  const packedCanopy = canopyB64 ? base64ToBytes(canopyB64) : null;
  if (!packedCanopy) {
    return decodeBitmaskToImageData(terrainB64, rows, cols, ctx, panelShadowBytes, outMasks ? outMasks.terrain : null, outImageData);
  }

  const imgData = (outImageData && outImageData.width === cols && outImageData.height === rows)
    ? outImageData
    : (ctx ? ctx.createImageData(cols, rows) : { width: cols, height: rows, data: new Uint8ClampedArray(totalPixels * 4) });
  const data32 = new Uint32Array(imgData.data.buffer);

  if (totalPixels === 0 || (!terrainB64 && !canopyB64)) return imgData;

  const packedTerrain = terrainB64 ? base64ToBytes(terrainB64) : null;
  const outTerrain = outMasks ? outMasks.terrain : null;
  const outCanopy = outMasks ? outMasks.canopy : null;
  const outCanopyShade = outMasks ? outMasks.canopyShade : null;
  const canopyShadeBytes = canopyShadeB64
    ? (typeof canopyShadeB64 === 'string' ? base64ToBytes(canopyShadeB64) : canopyShadeB64)
    : null;
  const isNibblePacked = Boolean(
    canopyShadeBytes &&
    canopyShadeBytes.length < totalPixels &&
    canopyShadeBytes.length === ((totalPixels + 1) >> 1)
  );

  let pixelIdx = 0;
  const byteCount = Math.max(
    packedTerrain ? packedTerrain.length : 0,
    packedCanopy.length
  );

  for (let i = 0; i < byteCount && pixelIdx < totalPixels; i++) {
    const tByte = packedTerrain && i < packedTerrain.length ? packedTerrain[i] : 0xFF;
    const cByte = i < packedCanopy.length ? packedCanopy[i] : 0xFF;

    for (let b = 7; b >= 0 && pixelIdx < totalPixels; b--) {
      const isTerrainSun = (tByte >> b) & 1;
      const isCanopySun = (cByte >> b) & 1;
      if (outTerrain) outTerrain[pixelIdx] = isTerrainSun;
      if (outCanopy) outCanopy[pixelIdx] = isCanopySun;
      const shadeLevel = (canopyShadeBytes && (isNibblePacked || pixelIdx < canopyShadeBytes.length))
        ? (isNibblePacked
          ? (((pixelIdx & 1) === 0)
            ? (canopyShadeBytes[pixelIdx >> 1] >> 4) & 0x0F
            : canopyShadeBytes[pixelIdx >> 1] & 0x0F)
          : canopyShadeBytes[pixelIdx])
        : 0;
      if (outCanopyShade) outCanopyShade[pixelIdx] = shadeLevel;
      const inPanelShadow = panelShadowBytes ? (panelShadowBytes[pixelIdx] !== 0) : false;

      if (!isTerrainSun || inPanelShadow) {
        // Geological terrain shadow and panel ground shadow take precedence over tree canopy shade
        data32[pixelIdx++] = TERRAIN_SHADOW_WORD;
      } else if (shadeLevel >= 7) {
        data32[pixelIdx++] = TERRAIN_SHADOW_WORD;
      } else if (shadeLevel >= 1) {
        data32[pixelIdx++] = CANOPY_SHADE_WORDS[shadeLevel - 1];
      } else if (!isCanopySun) {
        // Legacy binary tree canopy shadow
        data32[pixelIdx++] = CANOPY_SHADOW_WORD;
      } else {
        // Direct sunlight
        data32[pixelIdx++] = SUN_PIXEL_WORD;
      }
    }
  }

  return imgData;
}

/**
 * Fast scanline quad rasterization into a binary mask array.
 * If chmBytes is provided, skips marking pixels underneath dense tree canopy (>= 2m).
 */
function rasterizeQuad(p0, p1, p2, p3, mask, cols, rows, chmBytes = null, outsideMaskBytes = null) {
  const minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y, p2.y, p3.y)));
  const maxY = Math.min(rows - 1, Math.ceil(Math.max(p0.y, p1.y, p2.y, p3.y)));
  const poly = [p0, p1, p2, p3];

  for (let y = minY; y <= maxY; y++) {
    const cy = y + 0.5;
    let xMin = Infinity;
    let xMax = -Infinity;
    let hits = 0;

    for (let i = 0, j = 3; i < 4; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      if ((yi > cy) !== (yj > cy)) {
        const xInt = ((xj - xi) * (cy - yi)) / (yj - yi) + xi;
        if (xInt < xMin) xMin = xInt;
        if (xInt > xMax) xMax = xInt;
        hits++;
      }
    }

    if (hits < 2) continue;
    const startX = Math.max(0, Math.ceil(xMin - 0.5));
    const endX = Math.min(cols - 1, Math.floor(xMax - 0.5));
    const rowOffset = y * cols;

    for (let x = startX; x <= endX; x++) {
      if (outsideMaskBytes && outsideMaskBytes[rowOffset + x] !== 0) {
        continue; // Outside active polygon/rectangle boundary
      }
      if (chmBytes && (chmBytes[rowOffset + x] * 0.5) >= 2.0) {
        continue; // Underneath dense tree canopy
      }
      mask[rowOffset + x] = 1;
    }
  }
}

/**
 * Marches a shadow ray from (originX, originY) at height `hMeters` along direction (deltaX, deltaY).
 * Truncates the ray as soon as ray height drops below the local canopy height (Option B).
 */
function marchShadowRay(originX, originY, hMeters, deltaX, deltaY, cols, rows, chmBytes = null) {
  if (!chmBytes || hMeters <= 0) {
    return { x: originX + deltaX, y: originY + deltaY };
  }

  const steps = Math.max(1, Math.ceil(Math.hypot(deltaX, deltaY)));
  let currX = originX + deltaX;
  let currY = originY + deltaY;

  for (let s = 1; s <= steps; s++) {
    const u = s / steps;
    const x = Math.round(originX + u * deltaX);
    const y = Math.round(originY + u * deltaY);

    if (x < 0 || x >= cols || y < 0 || y >= rows) {
      break;
    }

    const rayHeight = hMeters * (1.0 - u);
    const treeHeight = chmBytes[y * cols + x] * 0.5;

    if (treeHeight >= rayHeight && treeHeight >= 1.5) {
      // Ray struck tree canopy taller than the shadow! Truncate ray here
      const uHit = Math.max(0, (s - 1) / steps);
      currX = originX + uHit * deltaX;
      currY = originY + uHit * deltaY;
      break;
    }
  }

  return { x: currX, y: currY };
}

/**
 * Synthesizes a binary ground shadow mask for all 3D solar panel racks in the layout.
 * Returns a Uint8Array of size rows * cols (1 = panel shadow, 0 = no panel shadow),
 * or null if unshaded / nighttime.
 * If chmBytes is provided, performs Option B ray-marching truncation against tree canopy heights.
 */
export function rasterizePanelShadowMask(layout, solarAzimuthDeg, solarElevationDeg, patchBounds, rows, cols, chmBytes = null, outsideMaskBytes = null, outMask = null) {
  if (!layout || !layout.tables || layout.tables.length === 0 || !patchBounds || rows <= 0 || cols <= 0 || solarElevationDeg <= 0) {
    return null;
  }

  const [minLon, minLat, maxLon, maxLat] = patchBounds;
  const lonSpan = maxLon - minLon;
  const latSpan = maxLat - minLat;
  if (lonSpan <= 0 || latSpan <= 0) return null;

  const centerLat = 0.5 * (minLat + maxLat);
  const metersPerDegLat = METERS_PER_DEG_LAT;
  const metersPerDegLon = getMetersPerDegLon(centerLat);

  const azRad = (solarAzimuthDeg * Math.PI) / 180.0;
  const elRad = (Math.max(1.5, solarElevationDeg) * Math.PI) / 180.0;
  const tanEl = Math.tan(elRad);

  const maxShadowMeters = 50.0;
  const shadowDistPerM = Math.min(maxShadowMeters, 1.0 / tanEl);
  const dX_m = -Math.sin(azRad) * shadowDistPerM;
  const dY_m = -Math.cos(azRad) * shadowDistPerM; // +y is North in meters

  const dX_grid_per_meter = (1.0 / (metersPerDegLon * lonSpan)) * cols;
  const dY_grid_per_meter = -(1.0 / (metersPerDegLat * latSpan)) * rows; // North is row 0

  const dX_grid_unit = dX_m * dX_grid_per_meter;
  const dY_grid_unit = dY_m * dY_grid_per_meter;

  const total = rows * cols;
  let mask;
  if (outMask && outMask.length === total) {
    mask = outMask;
    mask.fill(0);
  } else {
    mask = new Uint8Array(total);
  }

  for (let t = 0; t < layout.tables.length; t++) {
    const tbl = layout.tables[t];
    const corners = tbl.corners_wgs84;
    if (!corners || corners.length < 4) continue;

    const tiltRad = ((tbl.tilt_deg !== undefined ? tbl.tilt_deg : 30.0) * Math.PI) / 180.0;
    const hBottom = tbl.stand_height_m !== undefined ? tbl.stand_height_m : 1.0;
    const slantH = tbl.slant_height_m !== undefined ? tbl.slant_height_m : 4.56;
    const hTop = hBottom + slantH * Math.sin(tiltRad);

    const dX_bot = dX_grid_unit * hBottom;
    const dY_bot = dY_grid_unit * hBottom;
    const dX_top = dX_grid_unit * hTop;
    const dY_top = dY_grid_unit * hTop;

    // Grid coordinates of table ground post corners: SW, SE, NE, NW
    const p0 = {
      x: ((corners[0][0] - minLon) / lonSpan) * cols,
      y: ((maxLat - corners[0][1]) / latSpan) * rows
    };
    const p1 = {
      x: ((corners[1][0] - minLon) / lonSpan) * cols,
      y: ((maxLat - corners[1][1]) / latSpan) * rows
    };
    const p2 = {
      x: ((corners[2][0] - minLon) / lonSpan) * cols,
      y: ((maxLat - corners[2][1]) / latSpan) * rows
    };
    const p3 = {
      x: ((corners[3][0] - minLon) / lonSpan) * cols,
      y: ((maxLat - corners[3][1]) / latSpan) * rows
    };

    // Subdivide table along width to allow clean per-section CHM canopy shadow truncation
    const numSegs = chmBytes ? Math.max(1, Math.min(tbl.panel_count || 4, 8)) : 1;
    for (let seg = 0; seg < numSegs; seg++) {
      const u0 = seg / numSegs;
      const u1 = (seg + 1) / numSegs;

      const seg_p0 = { x: (1 - u0) * p0.x + u0 * p1.x, y: (1 - u0) * p0.y + u0 * p1.y };
      const seg_p1 = { x: (1 - u1) * p0.x + u1 * p1.x, y: (1 - u1) * p0.y + u1 * p1.y };
      const seg_p2 = { x: (1 - u1) * p3.x + u1 * p2.x, y: (1 - u1) * p3.y + u1 * p2.y };
      const seg_p3 = { x: (1 - u0) * p3.x + u0 * p2.x, y: (1 - u0) * p3.y + u0 * p2.y };

      const seg_p0_proj = marchShadowRay(seg_p0.x, seg_p0.y, hBottom, dX_bot, dY_bot, cols, rows, chmBytes);
      const seg_p1_proj = marchShadowRay(seg_p1.x, seg_p1.y, hBottom, dX_bot, dY_bot, cols, rows, chmBytes);
      const seg_p2_proj = marchShadowRay(seg_p2.x, seg_p2.y, hTop, dX_top, dY_top, cols, rows, chmBytes);
      const seg_p3_proj = marchShadowRay(seg_p3.x, seg_p3.y, hTop, dX_top, dY_top, cols, rows, chmBytes);

      // 1. Rack footprint quad
      rasterizeQuad(seg_p0, seg_p1, seg_p2, seg_p3, mask, cols, rows, chmBytes, outsideMaskBytes);

      // 2. Projected rack face quad
      rasterizeQuad(seg_p0_proj, seg_p1_proj, seg_p2_proj, seg_p3_proj, mask, cols, rows, chmBytes, outsideMaskBytes);

      // 3. Bridging quads (North, South, West, East sides)
      rasterizeQuad(seg_p3, seg_p2, seg_p2_proj, seg_p3_proj, mask, cols, rows, chmBytes, outsideMaskBytes);
      rasterizeQuad(seg_p0, seg_p1, seg_p1_proj, seg_p0_proj, mask, cols, rows, chmBytes, outsideMaskBytes);
      rasterizeQuad(seg_p0, seg_p3, seg_p3_proj, seg_p0_proj, mask, cols, rows, chmBytes, outsideMaskBytes);
      rasterizeQuad(seg_p1, seg_p2, seg_p2_proj, seg_p1_proj, mask, cols, rows, chmBytes, outsideMaskBytes);
    }
  }

  return mask;
}
