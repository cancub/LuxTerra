/**
 * ShadowCanvasLayer Component
 * Synchronizes the offscreen shadow canvas with MapLibre's spatial projection,
 * locking the shadow raster texture precisely to ground coordinates.
 */

import { ShadowRenderer } from './ShadowRenderer.js';

export class ShadowCanvasLayer {
  constructor(map, shadowRenderer = null) {
    this.map = map;
    this.shadowRenderer = shadowRenderer || new ShadowRenderer();
    this.sourceId = 'shadow-canvas-source';
    this.layerId = 'shadow-canvas-layer';
    this.currentBounds = null; // [minLon, minLat, maxLon, maxLat]
    this.isLayerAttached = false;
    this._lastChm = null;
    this._highlightPolygon = null;
    this._shadowOpacity = 1.0;
    this.visible = true;
  }

  isVisible() {
    return this.visible;
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    if (typeof this.map.getLayer === 'function' && this.map.getLayer(this.layerId) && typeof this.map.setLayoutProperty === 'function') {
      try {
        this.map.setLayoutProperty(this.layerId, 'visibility', this.visible ? 'visible' : 'none');
      } catch (_) {}
    }
    if (typeof this.map.triggerRepaint === 'function') {
      this.map.triggerRepaint();
    }
  }

  /**
   * Adjusts the map raster opacity for directional shadows (e.g. fading hard shadows under clouds).
   */
  setShadowOpacity(opacity) {
    const clamped = Math.min(1.0, Math.max(0.0, Number(opacity)));
    if (!Number.isFinite(clamped)) return;
    if (Math.abs(clamped - this._shadowOpacity) < 0.005) return;
    this._shadowOpacity = clamped;
    if (typeof this.map.getLayer === 'function' && this.map.getLayer(this.layerId) && typeof this.map.setPaintProperty === 'function') {
      try {
        this.map.setPaintProperty(this.layerId, 'raster-opacity', clamped);
      } catch (_) {}
    }
  }

  /**
   * Sets the geographic coordinates for the target patch bounding box.
   * Format: [minLon, minLat, maxLon, maxLat]
   */
  setPatchBounds(bounds) {
    if (!bounds || bounds.length !== 4) return;
    this.currentBounds = bounds;
    const [minLon, minLat, maxLon, maxLat] = bounds;

    // 4 corners: [top-left, top-right, bottom-right, bottom-left]
    const coordinates = [
      [minLon, maxLat],
      [maxLon, maxLat],
      [maxLon, minLat],
      [minLon, minLat]
    ];

    const source = typeof this.map.getSource === 'function' ? this.map.getSource(this.sourceId) : null;
    if (source) {
      source.setCoordinates(coordinates);
      if (typeof this.map.triggerRepaint === 'function') {
        this.map.triggerRepaint();
      }
    } else {
      this.attachLayer(coordinates);
    }
  }

  attachLayer(coordinates) {
    if (typeof this.map.getSource !== 'function') return;
    if (this.map.getSource(this.sourceId) && this.map.getLayer?.(this.layerId)) {
      this.isLayerAttached = true;
      return;
    }

    try {
      if (!this.map.getSource(this.sourceId)) {
        this.map.addSource(this.sourceId, {
          type: 'canvas',
          canvas: this.shadowRenderer.getCanvas(),
          coordinates: coordinates,
          animate: false
        });
      }

      if (!this.map.getLayer?.(this.layerId)) {
        // Always insert ground shadows beneath 3D buildings, 3D solar panels, and draw overlays
        const beforeId = ['building-3d-layer', 'solar-panel-3d-layer', 'draw-box-fill'].find(
          (id) => Boolean(this.map.getLayer?.(id))
        );

        this.map.addLayer(
          {
            id: this.layerId,
            type: 'raster',
            source: this.sourceId,
            layout: {
              visibility: this.visible ? 'visible' : 'none'
            },
            paint: {
              'raster-fade-duration': 0,
              'raster-resampling': 'nearest',
              'raster-opacity': this._shadowOpacity
            }
          },
          beforeId
        );
      }

      this.isLayerAttached = true;
      this._pendingAttach = false;
    } catch (err) {
      // Initial style may not be parsed yet; retry once style is ready
      if (this._pendingAttach) return;
      this._pendingAttach = true;
      this.map.once('styledata', () => {
        this._pendingAttach = false;
        const latestCoords = this.currentBounds
          ? [
              [this.currentBounds[0], this.currentBounds[3]],
              [this.currentBounds[2], this.currentBounds[3]],
              [this.currentBounds[2], this.currentBounds[1]],
              [this.currentBounds[0], this.currentBounds[1]]
            ]
          : coordinates;
        this.attachLayer(latestCoords);
      });
    }
  }

  _flushCanvasToMap() {
    const source = typeof this.map.getSource === 'function' ? this.map.getSource(this.sourceId) : null;
    if (source) {
      if (typeof source.play === 'function') source.play();
      if (typeof source.pause === 'function') source.pause();
    }
    if (typeof this.map.triggerRepaint === 'function') {
      this.map.triggerRepaint();
    }
  }

  /**
   * Renders the specified Base64 bitmask(s) onto the offscreen canvas
   * and requests a MapLibre repaint.
   * Supports single terrain bitmasks, dual terrain + canopy bitmasks, and unified panel ground shadows.
   */
  renderFrame(base64Mask, rows, cols, canopyMask = null, panelShadowBytes = null, canopyShadeLevels = null) {
    if (!base64Mask || rows <= 0 || cols <= 0) {
      this.clear();
      return;
    }

    this.shadowRenderer.renderMask(base64Mask, rows, cols, canopyMask, panelShadowBytes, canopyShadeLevels);
    this._flushCanvasToMap();
  }

  /**
   * Renders 100% full shadow across the active shape (used for nighttime).
   */
  renderFullShade(rows, cols, polygonCoords = null, patchBounds = null) {
    if (rows <= 0 || cols <= 0) {
      this.clear();
      return;
    }

    this.shadowRenderer.renderFullShade(rows, cols, polygonCoords, patchBounds || this.currentBounds);
    this._flushCanvasToMap();
  }

  /**
   * Renders pure canopy height visualization (CHM bytes) onto the map-projected canvas.
   */
  renderCanopyOnly(chmBytes, rows, cols) {
    if (!chmBytes || rows <= 0 || cols <= 0) {
      this._lastChm = null;
      this.clear();
      return;
    }

    this._lastChm = { chmBytes, rows, cols };
    this.shadowRenderer.renderCanopyOnly(
      chmBytes,
      rows,
      cols,
      this.currentBounds,
      this._highlightPolygon
    );
    this._flushCanvasToMap();
  }

  setHighlightPolygon(polygon) {
    this._highlightPolygon = Array.isArray(polygon) && polygon.length >= 3 ? polygon : null;
    if (this.shadowRenderer.currentMaskBase64 === '__CANOPY_ONLY__' && this._lastChm) {
      this.renderCanopyOnly(this._lastChm.chmBytes, this._lastChm.rows, this._lastChm.cols);
    }
  }

  renderSolarPotential(potentialBytes, rows, cols, scale = 'colorblind') {
    if (!potentialBytes || rows <= 0 || cols <= 0) {
      this.clear();
      return;
    }
    this.shadowRenderer.renderSolarPotential(potentialBytes, rows, cols, scale);
    this._flushCanvasToMap();
  }

  renderComposite(options) {
    this.shadowRenderer.renderComposite(options);
    this._flushCanvasToMap();
  }

  clear() {
    this.shadowRenderer.clear();
    this._flushCanvasToMap();
  }

  getRenderer() {
    return this.shadowRenderer;
  }

  getLastDecodedMasks() {
    return this.shadowRenderer ? this.shadowRenderer.lastDecodedMasks : null;
  }
}
