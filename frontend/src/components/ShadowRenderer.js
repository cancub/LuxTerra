/**
 * ShadowRenderer Component
 * Manages an offscreen canvas for decoding and rendering GPU shadow masks.
 */

import {
  decodeBitmaskToImageData,
  decodeDualBitmasksToImageData,
  decodeSolarPotentialToImageData,
  GEOLOGY_LUT,
  CANOPY_HEIGHT_LUT,
  blendWordOver,
  TERRAIN_SHADOW_WORD
} from '../utils/maskDecoder.js';

export class ShadowRenderer {
  constructor() {
    this.canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    this.ctx = this.canvas && this.canvas.getContext ? this.canvas.getContext('2d', { willReadFrequently: false }) : null;
    this.currentMaskBase64 = null;
    this.currentCanopyBase64 = null;
    this.rows = 0;
    this.cols = 0;
    this._decodedTerrain = null;
    this._decodedCanopy = null;
    this._scratchImgData = null;
    this.lastDecodedMasks = null;
  }

  _getScratchImageData(rows, cols) {
    if (!this.ctx) return null;
    if (!this._scratchImgData || this._scratchImgData.width !== cols || this._scratchImgData.height !== rows) {
      this._scratchImgData = this.ctx.createImageData(cols, rows);
    }
    return this._scratchImgData;
  }

  /**
   * Renders the Base64 bitmask(s) onto the offscreen canvas.
   * Supports single terrain bitmasks, dual terrain + canopy bitmasks, and unified panel ground shadows.
   * Returns the updated canvas element or ImageData.
   */
  renderMask(base64Str, rows, cols, canopyBase64Str = null, panelShadowBytes = null, canopyShadeBase64Str = null) {
    if (!base64Str || rows <= 0 || cols <= 0) {
      this.clear();
      return this.canvas;
    }

    if (this.canvas) {
      if (this.canvas.width !== cols || this.canvas.height !== rows) {
        this.canvas.width = cols;
        this.canvas.height = rows;
        this.rows = rows;
        this.cols = cols;
      }
    }

    const totalPixels = rows * cols;
    if (!this._decodedTerrain || this._decodedTerrain.length !== totalPixels) {
      this._decodedTerrain = new Uint8Array(totalPixels);
    }
    if (canopyBase64Str && (!this._decodedCanopy || this._decodedCanopy.length !== totalPixels)) {
      this._decodedCanopy = new Uint8Array(totalPixels);
    }
    if (canopyShadeBase64Str && (!this._decodedCanopyShade || this._decodedCanopyShade.length !== totalPixels)) {
      this._decodedCanopyShade = new Uint8Array(totalPixels);
    }
    const outMasks = {
      terrain: this._decodedTerrain,
      canopy: canopyBase64Str ? this._decodedCanopy : null,
      canopyShade: (canopyBase64Str && canopyShadeBase64Str) ? this._decodedCanopyShade : null
    };

    const scratchImg = this._getScratchImageData(rows, cols);
    const imgData = canopyBase64Str
      ? decodeDualBitmasksToImageData(base64Str, canopyBase64Str, rows, cols, this.ctx, panelShadowBytes, canopyShadeBase64Str, outMasks, scratchImg)
      : decodeBitmaskToImageData(base64Str, rows, cols, this.ctx, panelShadowBytes, this._decodedTerrain, scratchImg);

    if (this.ctx) {
      this.ctx.putImageData(imgData, 0, 0);
    }
    this.currentMaskBase64 = base64Str;
    this.currentCanopyBase64 = canopyBase64Str;
    this.lastDecodedMasks = {
      terrain: outMasks.terrain,
      canopy: outMasks.canopy,
      canopyShade: outMasks.canopyShade,
      rows,
      cols
    };

    return this.canvas || imgData;
  }

  /**
   * Fills the canvas with 100% shadow for the active shape (used during nighttime / sun below horizon).
   * If polygon coordinates and patch bounds are provided, shades strictly inside the polygon.
   */
  renderFullShade(rows, cols, polygonCoords = null, patchBounds = null) {
    if (rows <= 0 || cols <= 0) {
      this.clear();
      return this.canvas;
    }

    if (this.canvas) {
      if (this.canvas.width !== cols || this.canvas.height !== rows) {
        this.canvas.width = cols;
        this.canvas.height = rows;
        this.rows = rows;
        this.cols = cols;
      }
    }

    if (this.ctx) {
      this.ctx.clearRect(0, 0, cols, rows);

      if (polygonCoords && Array.isArray(polygonCoords) && polygonCoords.length >= 3 && patchBounds) {
        const [minLon, minLat, maxLon, maxLat] = patchBounds;
        const lonSpan = maxLon - minLon;
        const latSpan = maxLat - minLat;

        if (lonSpan > 0 && latSpan > 0) {
          this.ctx.save();
          this.ctx.beginPath();
          polygonCoords.forEach(([lon, lat], i) => {
            const x = ((lon - minLon) / lonSpan) * cols;
            const y = ((maxLat - lat) / latSpan) * rows; // North is top
            if (i === 0) this.ctx.moveTo(x, y);
            else this.ctx.lineTo(x, y);
          });
          this.ctx.closePath();
          this.ctx.fillStyle = 'rgba(15, 23, 42, 0.70)';
          this.ctx.fill();
          this.ctx.restore();
          this.currentMaskBase64 = '__FULL_SHADE_POLYGON__';
          this.currentCanopyBase64 = null;
          this.lastDecodedMasks = null;
          return this.canvas;
        }
      }

      const imgData = this._getScratchImageData(rows, cols);
      const data32 = new Uint32Array(imgData.data.buffer);
      data32.fill(TERRAIN_SHADOW_WORD);
      this.ctx.putImageData(imgData, 0, 0);
    }

    this.currentMaskBase64 = '__FULL_SHADE__';
    this.currentCanopyBase64 = null;
    this.lastDecodedMasks = null;

    return this.canvas;
  }

  /**
   * Renders a daily solar potential heatmap (0=blue -> 100=red, 255=transparent) onto the canvas.
   */
  renderSolarPotential(potentialBytes, rows, cols, scale = 'colorblind') {
    if (!potentialBytes || rows <= 0 || cols <= 0) {
      this.clear();
      return this.canvas;
    }

    if (this.canvas) {
      if (this.canvas.width !== cols || this.canvas.height !== rows) {
        this.canvas.width = cols;
        this.canvas.height = rows;
        this.rows = rows;
        this.cols = cols;
      }
    }

    const scratchImg = this._getScratchImageData(rows, cols);
    const imgData = decodeSolarPotentialToImageData(potentialBytes, rows, cols, this.ctx, scratchImg, scale);
    if (this.ctx) {
      this.ctx.putImageData(imgData, 0, 0);
    }
    this.currentMaskBase64 = '__SOLAR_POTENTIAL__';
    this.currentCanopyBase64 = null;
    return this.canvas || imgData;
  }

  /**
   * Renders a pure canopy-height visualization from CHM bytes (0.5m units).
   * When highlightBounds and highlightPolygon are provided, canopy pixels inside
   * the polygon are painted red while exterior canopy pixels remain green.
   */
  renderCanopyOnly(chmBytes, rows, cols, highlightBounds = null, highlightPolygon = null) {
    if (!chmBytes || rows <= 0 || cols <= 0 || chmBytes.length < rows * cols) {
      this.clear();
      return this.canvas;
    }

    if (this.canvas) {
      if (this.canvas.width !== cols || this.canvas.height !== rows) {
        this.canvas.width = cols;
        this.canvas.height = rows;
        this.rows = rows;
        this.cols = cols;
      }
    }

    if (this.ctx) {
      const imgData = this._getScratchImageData(rows, cols);
      const data32 = new Uint32Array(imgData.data.buffer);
      data32.fill(0);
      const total = rows * cols;
      for (let i = 0; i < total; i++) {
        const val = chmBytes[i];
        if (val > 0) {
          const t = Math.min(1, val / 30); // 0..15m+
          const r = Math.round(16 + 18 * (1 - t));
          const g = Math.round(185 + 50 * t);
          const b = Math.round(80 + 40 * (1 - t));
          const a = Math.round(135 + 85 * t);
          data32[i] = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
        }
      }

      if (highlightBounds && Array.isArray(highlightPolygon) && highlightPolygon.length >= 3) {
        const [bMinLon, bMinLat, bMaxLon, bMaxLat] = highlightBounds;
        const dLon = bMaxLon - bMinLon;
        const dLat = bMaxLat - bMinLat;
        if (dLon > 0 && dLat > 0) {
          let pMinLon = Infinity, pMinLat = Infinity, pMaxLon = -Infinity, pMaxLat = -Infinity;
          for (const pt of highlightPolygon) {
            if (pt[0] < pMinLon) pMinLon = pt[0];
            if (pt[0] > pMaxLon) pMaxLon = pt[0];
            if (pt[1] < pMinLat) pMinLat = pt[1];
            if (pt[1] > pMaxLat) pMaxLat = pt[1];
          }
          const cStart = Math.max(0, Math.floor(((pMinLon - bMinLon) / dLon) * cols));
          const cEnd = Math.min(cols - 1, Math.ceil(((pMaxLon - bMinLon) / dLon) * cols));
          const rStart = Math.max(0, Math.floor(((bMaxLat - pMaxLat) / dLat) * rows));
          const rEnd = Math.min(rows - 1, Math.ceil(((bMaxLat - pMinLat) / dLat) * rows));

          for (let row = rStart; row <= rEnd; row++) {
            const lat = bMaxLat - ((row + 0.5) / rows) * dLat;
            for (let col = cStart; col <= cEnd; col++) {
              const idx = row * cols + col;
              const val = chmBytes[idx];
              if (val <= 0) continue;
              const lon = bMinLon + ((col + 0.5) / cols) * dLon;
              if (_pointInPoly(lon, lat, highlightPolygon)) {
                const t = Math.min(1, val / 30);
                const r = Math.round(220 + 35 * t);
                const g = Math.round(45 + 25 * (1 - t));
                const b = Math.round(45 + 25 * (1 - t));
                const a = Math.round(165 + 75 * t);
                data32[idx] = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
              }
            }
          }
        }
      }

      this.ctx.putImageData(imgData, 0, 0);
    }

    this.currentMaskBase64 = '__CANOPY_ONLY__';
    this.currentCanopyBase64 = null;
    this.lastDecodedMasks = null;
    return this.canvas;
  }

  /**
   * Composites any combination of Geology relief underlay, Canopy CHM overlay, and
   * terrain/canopy Shadows onto the offscreen canvas.
   */
  renderComposite({
    rows,
    cols,
    geologyBytes = null,
    chmBytes = null,
    shadowBase64 = null,
    canopyBase64 = null,
    panelShadowBytes = null,
    canopyShadeBase64 = null,
    shadowOpacity = 1.0,
    isFullShade = false,
    polygonCoords = null,
    patchBounds = null
  }) {
    if (rows <= 0 || cols <= 0) {
      this.clear();
      return this.canvas;
    }

    const hasGeology = Boolean(geologyBytes && geologyBytes.length >= rows * cols);
    const hasCanopyOverlay = Boolean(chmBytes && chmBytes.length >= rows * cols);
    const hasShadows = Boolean(shadowBase64 || isFullShade);

    if (!hasGeology && !hasCanopyOverlay && !hasShadows) {
      this.clear();
      return this.canvas;
    }

    // Fast path: Shadows only
    if (!hasGeology && !hasCanopyOverlay) {
      if (isFullShade && !shadowBase64) {
        return this.renderFullShade(rows, cols, polygonCoords, patchBounds);
      }
      return this.renderMask(shadowBase64, rows, cols, canopyBase64, panelShadowBytes, canopyShadeBase64);
    }

    if (this.canvas && (this.canvas.width !== cols || this.canvas.height !== rows)) {
      this.canvas.width = cols;
      this.canvas.height = rows;
      this.rows = rows;
      this.cols = cols;
    }

    const totalPixels = rows * cols;
    const imgData = this._getScratchImageData(rows, cols) || {
      width: cols,
      height: rows,
      data: new Uint8ClampedArray(totalPixels * 4)
    };
    const data32 = new Uint32Array(imgData.data.buffer);
    data32.fill(0);

    if (hasGeology) {
      for (let i = 0; i < totalPixels; i++) {
        data32[i] = GEOLOGY_LUT[geologyBytes[i]];
      }
    }

    if (hasCanopyOverlay) {
      for (let i = 0; i < totalPixels; i++) {
        const val = chmBytes[i];
        if (val > 0) {
          data32[i] = CANOPY_HEIGHT_LUT[val];
        }
      }
    }

    if (hasShadows && shadowOpacity > 0.005) {
      if (shadowBase64) {
        if (!this._decodedTerrain || this._decodedTerrain.length !== totalPixels) {
          this._decodedTerrain = new Uint8Array(totalPixels);
        }
        if (canopyBase64 && (!this._decodedCanopy || this._decodedCanopy.length !== totalPixels)) {
          this._decodedCanopy = new Uint8Array(totalPixels);
        }
        if (canopyShadeBase64 && (!this._decodedCanopyShade || this._decodedCanopyShade.length !== totalPixels)) {
          this._decodedCanopyShade = new Uint8Array(totalPixels);
        }
        const outMasks = {
          terrain: this._decodedTerrain,
          canopy: canopyBase64 ? this._decodedCanopy : null,
          canopyShade: (canopyBase64 && canopyShadeBase64) ? this._decodedCanopyShade : null
        };
        if (!this._shadowScratchImg || this._shadowScratchImg.width !== cols || this._shadowScratchImg.height !== rows) {
          this._shadowScratchImg = this.ctx ? this.ctx.createImageData(cols, rows) : {
            width: cols,
            height: rows,
            data: new Uint8ClampedArray(totalPixels * 4)
          };
        }
        const shadowImg = canopyBase64
          ? decodeDualBitmasksToImageData(shadowBase64, canopyBase64, rows, cols, this.ctx, panelShadowBytes, canopyShadeBase64, outMasks, this._shadowScratchImg)
          : decodeBitmaskToImageData(shadowBase64, rows, cols, this.ctx, panelShadowBytes, this._decodedTerrain, this._shadowScratchImg);
        const s32 = new Uint32Array(shadowImg.data.buffer);
        for (let i = 0; i < totalPixels; i++) {
          const sw = s32[i];
          if (sw !== 0) {
            data32[i] = blendWordOver(data32[i], sw, shadowOpacity);
          }
        }
        this.lastDecodedMasks = {
          terrain: outMasks.terrain,
          canopy: outMasks.canopy,
          canopyShade: outMasks.canopyShade,
          rows,
          cols
        };
      } else if (isFullShade) {
        for (let i = 0; i < totalPixels; i++) {
          data32[i] = blendWordOver(data32[i], TERRAIN_SHADOW_WORD, shadowOpacity);
        }
      }
    } else if (!hasShadows && shadowBase64) {
      // Still keep lastDecodedMasks decoded if needed? Caller calls updateSunPosition independently.
    }

    if (this.ctx) {
      this.ctx.putImageData(imgData, 0, 0);
    }
    this.currentMaskBase64 = '__COMPOSITE__';
    this.currentCanopyBase64 = null;
    return this.canvas || imgData;
  }

  clear() {
    if (this.canvas && this.canvas.width > 0 && this.canvas.height > 0 && this.ctx) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.currentMaskBase64 = null;
    this.currentCanopyBase64 = null;
    this.lastDecodedMasks = null;
  }

  getCanvas() {
    return this.canvas;
  }
}

function _pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}
