/**
 * BoxDrawer / ShapeDrawer Component
 * Interactive drawing tool supporting:
 *  1. Oblong & irregular multi-point polygons (sequence of clicks).
 *  2. Standard hotkey/click combos to close:
 *     - Hold Shift: next click jumps straight to the 1st point to close.
 *     - Hover start point (magnetic snapping): jumps straight to 1st point to close.
 *     - Double-click: automatically closes to 1st point.
 *     - Enter key: automatically closes to 1st point.
 *     - Esc key: cancels drawing.
 *     - Backspace/Delete key: removes last placed vertex.
 *  3. Click-and-drag for quick rectangular areas.
 *  4. Native WebGL GeoJSON layers for zero lag during map pan and zoom.
 *  5. Post-completion interactive vertex dragging.
 *  6. Surface area clamping to <= 100,000 m².
 */

import {
  clampBboxToMaxArea,
  clampContextBboxToMaxArea,
  computeBboxDimensions,
  bboxToGeoJSON,
  computePolygonDimensions,
  clampPolygonToMaxArea,
  polygonToGeoJSON,
  computeDistanceMeters,
  METERS_PER_DEG_LAT,
  metersPerDegLon,
  computeScreenAlignedRect,
  circleToPolygonAndBbox,
  openPolygonRing,
  MAX_PATCH_AREA_M2,
  MAX_SHADOW_REGION_AREA_M2,
  MAX_CONTEXT_AREA_M2
} from '../utils/geometry.js';
import {
  extractBuildingRoofFaces,
  findRoofFaceAtPoint,
  clampPointToPolygon
} from '../utils/buildingGeometry.js';

export class BoxDrawer {
  constructor(map, container, onSelectionComplete, onStateChange) {
    this.map = map;
    this.container = container;
    this.onSelectionComplete = onSelectionComplete || (() => {});
    this.onStateChange = onStateChange || (() => {});

    this.isDrawingActive = false;
    this.drawMode = 'polygon'; // 'polygon' | 'rectangle'
    this.shapeType = 'polygon'; // 'polygon' | 'rectangle' | null
    this.isDragging = false;
    this.isResizing = false;
    this.activeVertexIndex = null;
    this.startLngLat = null;
    this.currentBbox = null;
    this.currentPolygon = null;
    this.currentPolygons = [];
    this.activePolygonIndex = 0;
    this.appendOnDrawFinish = false;
    this.currentContextBbox = null; // [minLon, minLat, maxLon, maxLat] enclosing the solar array
    this.currentContextPolygon = null;
    this.isEditingContext = false;
    this.overlapHighlightPolygons = [];
    this.visibleOverrideType = null;
    this.hoveredSelectionType = null;
    this.hoveredPanelIndex = null;
    this.hiddenPanelIndices = new Set();
    this.hiddenOverrideIds = new Set();
    this.previewOverrideId = null;
    this.previewOverridePolygon = null;
    this.onPanelPolygonCommitted = null;
    this.onDeploymentModeDetected = null;
    this.onHighlightRoofFace = null;
    this.onHighlightRooftopPanels = null;
    this.pick3DRoofFace = null;
    this.projectScreenTo3DRoofFace = null;
    this.project3DRoofPointToScreen = null;
    this.onRooftopDrawPreview = null;
    this.activeRoofFaceConstraint = null;
    this.hoveredRoofFace = null;
    this._cachedRoofFaces = null;

    // Multi-point polygon drawing state
    this.points = []; // Array of [lon, lat]
    this.isShiftHeld = false;
    this.isSnapToStart = false;
    this.lastMousePoint = null;
    this.lastMouseLngLat = null;

    // Rectangle interaction state machine
    this.rectState = 'idle'; // 'idle' | 'dragging' | 'expanding'
    this.isRectMouseDown = false;
    this.rectMovedDuringDown = false;
    this.rectStartPoint = null;
    this.rectStartLngLat = null;
    this.justFinishedDrag = false;

    // Oblong vertex modification & line hover state
    this.hoveredHandleId = null;
    this.hoveredVertexIndex = null;
    this.activeMidpoint = null;
    this.handlesVisible = false;
    this.fillVisible = false;
    this.overrideCircles = [];
    this.hoveredOverrideId = null;
    this.editingOverrideId = null;
    this._editingOverrideSnapshot = null;
    this.overrideDrawType = null;
    this.overrideDrawCallback = null;
    this.overrideDragPolygon = null;
    this.onOverrideModeChange = null;
    this.onOverridePolygonEdited = null;
    this.onValidateOverridePolygonEdit = null;

    // Whole-shape move state
    this.isMoveMode = false;
    this.isMovingShape = false;
    this.moveClickSticky = false;
    this.moveViaTouch = false;
    this.moveViaShortcut = false;
    this.moveStartLngLat = null;
    this.moveDownPoint = null;
    this.moveHasDragged = false;
    this.moveOrigSnapshot = null;
    this.onMoveModeChange = null;

    this.initLayers();
    this.initTooltip();
    if (this.container) {
      this.render();
    }
    this.bindMapEvents();
    this.bindKeyboardEvents();
  }

  initLayers() {
    const ensureLayers = () => {
      try {
        this.addMapLayers();
      } catch (_) {}
    };
    if (this.map.isStyleLoaded?.() || this.map.loaded?.()) {
      ensureLayers();
    } else {
      this.map.on('load', ensureLayers);
    }
    this.map.on?.('styledata', ensureLayers);
    this.map.on?.('style.load', ensureLayers);
  }

  addMapLayers() {
    if (!this.map || (typeof this.map.getStyle === 'function' && !this.map.getStyle())) return;
    if (this.map.getSource('draw-box-source')) return;

    this.map.addSource('draw-box-source', {
      type: 'geojson',
      data: {
        type: 'FeatureCollection',
        features: []
      }
    });

    this.map.addLayer({
      id: 'draw-box-fill',
      type: 'fill',
      source: 'draw-box-source',
      filter: ['==', ['geometry-type'], 'Polygon'],
      layout: {
        visibility: this.fillVisible ? 'visible' : 'none'
      },
      paint: {
        'fill-color': [
          'case',
          ['boolean', ['feature-state', 'clamped'], false],
          'rgba(239, 68, 68, 0.35)', // Red when clamped
          'rgba(56, 189, 248, 0.25)'  // Cyan default
        ],
        'fill-outline-color': 'transparent'
      }
    });

    this.map.addLayer({
      id: 'draw-box-stroke',
      type: 'line',
      source: 'draw-box-source',
      paint: {
        'line-color': [
          'case',
          ['boolean', ['feature-state', 'clamped'], false],
          '#ef4444',
          '#38bdf8'
        ],
        'line-width': 2.5
      }
    });

    // Outer visual context boundary layers (subtle dashed border & corner handles)
    if (!this.map.getSource('draw-context-source')) {
      this.map.addSource('draw-context-source', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: []
        }
      });

      this.map.addLayer({
        id: 'draw-context-stroke',
        type: 'line',
        source: 'draw-context-source',
        paint: {
          'line-color': '#f59e0b', // Subtle amber/gold dashed context envelope
          'line-width': 5,
          'line-dasharray': [4, 3],
          'line-opacity': 0.85
        }
      });
    }

    // Invisible hit stroke layer for detecting hover & clicks along polygon line segments
    this.map.addLayer({
      id: 'draw-box-stroke-hit',
      type: 'line',
      source: 'draw-box-source',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: {
        'line-width': 22,
        'line-color': '#000000',
        'line-opacity': 0.001
      }
    });

    // Native WebGL-rendered midpoint layer for adding points along oblong edges
    if (!this.map.getSource('draw-midpoint-source')) {
      this.map.addSource('draw-midpoint-source', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: []
        }
      });

      this.map.addLayer({
        id: 'draw-midpoint-glow',
        type: 'circle',
        source: 'draw-midpoint-source',
        paint: {
          'circle-radius': 11,
          'circle-color': 'rgba(56, 189, 248, 0.35)',
          'circle-blur': 0.35
        }
      });

      this.map.addLayer({
        id: 'draw-midpoint-core',
        type: 'circle',
        source: 'draw-midpoint-source',
        paint: {
          'circle-radius': 5.5,
          'circle-color': 'rgba(255, 255, 255, 0.75)',
          'circle-stroke-width': 2,
          'circle-stroke-color': 'rgba(56, 189, 248, 0.85)'
        }
      });

      this.map.addLayer({
        id: 'draw-midpoint-hit',
        type: 'circle',
        source: 'draw-midpoint-source',
        paint: {
          'circle-radius': 18,
          'circle-color': '#000000',
          'circle-opacity': 0.001
        }
      });
    }

    // Native WebGL-rendered interactive handle layers (zero lag during map pan/zoom)
    if (!this.map.getSource('draw-handles-source')) {
      this.map.addSource('draw-handles-source', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: []
        }
      });

      const initialVis = this.handlesVisible ? 'visible' : 'none';

      this.map.addLayer({
        id: 'draw-handles-glow',
        type: 'circle',
        source: 'draw-handles-source',
        layout: { visibility: initialVis },
        paint: {
          'circle-radius': [
            'case',
            ['boolean', ['feature-state', 'snapped'], false],
            18,
            ['boolean', ['feature-state', 'hover'], false],
            13,
            9
          ],
          'circle-color': [
            'case',
            ['boolean', ['feature-state', 'deleteHover'], false],
            'rgba(239, 68, 68, 0.5)',
            ['boolean', ['feature-state', 'clamped'], false],
            'rgba(239, 68, 68, 0.5)',
            'rgba(56, 189, 248, 0.5)'
          ],
          'circle-blur': 0.45
        }
      });

      this.map.addLayer({
        id: 'draw-handles-core',
        type: 'circle',
        source: 'draw-handles-source',
        layout: { visibility: initialVis },
        paint: {
          'circle-radius': [
            'case',
            ['boolean', ['feature-state', 'snapped'], false],
            9,
            ['boolean', ['feature-state', 'hover'], false],
            7.5,
            6
          ],
          'circle-color': [
            'case',
            ['boolean', ['feature-state', 'deleteHover'], false],
            '#fee2e2',
            ['boolean', ['feature-state', 'snapped'], false],
            '#38bdf8',
            '#ffffff'
          ],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': [
            'case',
            ['boolean', ['feature-state', 'deleteHover'], false],
            '#ef4444',
            ['boolean', ['feature-state', 'clamped'], false],
            '#ef4444',
            '#38bdf8'
          ]
        }
      });

      this.map.addLayer({
        id: 'draw-handles-hit',
        type: 'circle',
        source: 'draw-handles-source',
        layout: { visibility: initialVis },
        paint: {
          'circle-radius': 16,
          'circle-color': '#000000',
          'circle-opacity': 0.001
        }
      });

      // Circular shade override layers (Mark Geology / Remove Canopy)
      if (!this.map.getSource('draw-overrides-source')) {
        this.map.addSource('draw-overrides-source', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] }
        });

        this.map.addLayer({
          id: 'draw-overrides-fill',
          type: 'fill',
          source: 'draw-overrides-source',
          paint: {
            'fill-color': [
              'match',
              ['get', 'overrideType'],
              'to_geology', 'rgba(245, 158, 11, 0.22)',
              'already_cleared', 'rgba(20, 184, 166, 0.20)',
              'remove_canopy', 'rgba(239, 68, 68, 0.20)',
              'building', 'rgba(139, 92, 246, 0.24)',
              'rgba(56, 189, 248, 0.2)'
            ]
          }
        });

        this.map.addLayer({
          id: 'draw-overrides-stroke',
          type: 'line',
          source: 'draw-overrides-source',
          paint: {
            'line-width': 2,
            'line-dasharray': [3, 2],
            'line-color': [
              'match',
              ['get', 'overrideType'],
              'to_geology', '#f59e0b',
              'already_cleared', '#14b8a6',
              'remove_canopy', '#ef4444',
              'building', '#8b5cf6',
              '#38bdf8'
            ]
          }
        });
      }

      if (!this.map.getSource('draw-override-preview-source')) {
        this.map.addSource('draw-override-preview-source', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] }
        });

        this.map.addLayer({
          id: 'draw-override-preview-fill',
          type: 'fill',
          source: 'draw-override-preview-source',
          filter: ['==', '$type', 'Polygon'],
          paint: {
            'fill-color': [
              'match',
              ['get', 'overrideType'],
              'to_geology', 'rgba(245, 158, 11, 0.14)',
              'already_cleared', 'rgba(20, 184, 166, 0.16)',
              'remove_canopy', 'rgba(239, 68, 68, 0.12)',
              'building', 'rgba(139, 92, 246, 0.22)',
              'rgba(56, 189, 248, 0.18)'
            ]
          }
        });

        this.map.addLayer({
          id: 'draw-override-preview-stroke',
          type: 'line',
          source: 'draw-override-preview-source',
          filter: ['==', '$type', 'LineString'],
          paint: {
            'line-width': 2.5,
            'line-color': [
              'match',
              ['get', 'overrideType'],
              'to_geology', '#f59e0b',
              'already_cleared', '#14b8a6',
              'remove_canopy', '#ef4444',
              'building', '#8b5cf6',
              '#38bdf8'
            ]
          }
        });

        this.map.addLayer({
          id: 'draw-override-preview-points',
          type: 'circle',
          source: 'draw-override-preview-source',
          filter: ['==', '$type', 'Point'],
          paint: {
            'circle-radius': ['case', ['boolean', ['get', 'snapped'], false], 7, 5],
            'circle-color': [
              'case',
              ['boolean', ['get', 'snapped'], false],
              '#38bdf8',
              '#ffffff'
            ],
            'circle-stroke-width': 2,
            'circle-stroke-color': [
              'match',
              ['get', 'overrideType'],
              'to_geology', '#f59e0b',
              'already_cleared', '#14b8a6',
              'remove_canopy', '#ef4444',
              'building', '#8b5cf6',
              '#38bdf8'
            ]
          }
        });
      }
      this.renderOverrideCircles();

      if (!this.map.getSource('draw-overlap-highlight-source')) {
        this.map.addSource('draw-overlap-highlight-source', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] }
        });

        this.map.addLayer({
          id: 'draw-overlap-highlight-fill',
          type: 'fill',
          source: 'draw-overlap-highlight-source',
          paint: {
            'fill-color': 'rgba(251, 191, 36, 0.30)'
          }
        });

        this.map.addLayer({
          id: 'draw-overlap-highlight-glow',
          type: 'line',
          source: 'draw-overlap-highlight-source',
          paint: {
            'line-color': '#fbbf24',
            'line-width': 8,
            'line-blur': 4,
            'line-opacity': 0.55
          }
        });

        this.map.addLayer({
          id: 'draw-overlap-highlight-stroke',
          type: 'line',
          source: 'draw-overlap-highlight-source',
          paint: {
            'line-color': '#fef08a',
            'line-width': 3
          }
        });
      }
      this.renderOverlapHighlight();

      if (this.currentPolygon) {
        this.renderFinalShape(this.currentPolygon, this.isClamped || false);
        this.updateHandles(this.currentPolygon, this.isClamped || false);
      } else if (this.currentBbox) {
        this.renderFinalBbox(this.currentBbox, this.isClamped || false);
        this.updateHandles(this.currentBbox, this.isClamped || false);
      }
      if (this.currentContextPolygon) {
        this.renderContextShape();
      }
    }
  }

  initTooltip() {
    this.tooltip = document.createElement('div');
    this.tooltip.className = 'glass-panel draw-tooltip';
    this.tooltip.style.position = 'fixed';
    this.tooltip.style.display = 'none';
    this.tooltip.style.pointerEvents = 'none';
    this.tooltip.style.padding = '6px 12px';
    this.tooltip.style.fontSize = '0.78rem';
    this.tooltip.style.zIndex = '1000';
    this.tooltip.style.transform = 'translate(14px, 14px)';
    this.tooltip.style.fontFamily = 'var(--font-mono)';
    this.tooltip.style.whiteSpace = 'nowrap';
    this.tooltip.style.borderRadius = '8px';
    this.tooltip.style.backdropFilter = 'blur(12px)';
    this.tooltip.addEventListener('touchstart', (e) => {
      if (e.target.closest('.draw-tooltip-cancel') || e.target.closest('.draw-tooltip-wand') || e.target.closest('.draw-tooltip-finish')) {
        e.stopPropagation();
      }
    }, { passive: true });
    this.tooltip.addEventListener('click', (e) => {
      if (e.target.closest('.draw-tooltip-cancel')) {
        e.stopPropagation();
        e.preventDefault();
        this.stopDrawing();
      } else if (e.target.closest('.draw-tooltip-finish')) {
        e.stopPropagation();
        e.preventDefault();
        if (this.points.length >= 3) {
          this.finalizePolygon(this.points);
        }
      } else if (e.target.closest('.draw-tooltip-wand')) {
        e.stopPropagation();
        e.preventDefault();
        const switchFn = this.overrideSwitchToWandCallback;
        this.stopDrawing({ preserveHistory: true });
        if (typeof switchFn === 'function') {
          switchFn();
        }
      }
    });
    document.body.appendChild(this.tooltip);
  }

  render() {
    if (!this.container) return;
    this.button = document.createElement('button');
    this.button.className = 'btn btn-sm btn-draw';
    this.button.title = 'Select Solar Area: Click sequence of points for oblong shape (Hold Shift / double-click to close), or drag rectangle';
    this.button.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
        <polyline points="2 17 12 22 22 17"></polyline>
        <polyline points="2 12 12 17 22 12"></polyline>
      </svg>
      <span>Draw Area</span>
    `;

    this.button.addEventListener('click', () => {
      this.toggleDrawing();
    });

    this.container.appendChild(this.button);
  }

  setStateChangeListener(fn) {
    this.onStateChange = fn;
    this.notifyState();
  }

  _getActivePolygonsList() {
    if (Array.isArray(this.currentPolygons) && this.currentPolygons.length > 0) {
      return this.currentPolygons;
    }
    if (this.currentPolygon && this.currentPolygon.length >= 3) {
      return [this.currentPolygon];
    }
    return [];
  }

  _computePolygonsSummary(polygons = null) {
    const list = polygons || this._getActivePolygonsList();
    if (!list || list.length === 0) {
      return this.currentBbox ? computeBboxDimensions(...this.currentBbox) : null;
    }
    if (list.length === 1) {
      return computePolygonDimensions(list[0]);
    }
    let totalAreaM2 = 0.0;
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    for (const poly of list) {
      if (!poly || poly.length < 3) continue;
      const d = computePolygonDimensions(poly);
      totalAreaM2 += d.areaM2;
      if (d.bbox[0] < minLon) minLon = d.bbox[0];
      if (d.bbox[1] < minLat) minLat = d.bbox[1];
      if (d.bbox[2] > maxLon) maxLon = d.bbox[2];
      if (d.bbox[3] > maxLat) maxLat = d.bbox[3];
    }
    if (!Number.isFinite(minLon)) return null;
    const unionBbox = [minLon, minLat, maxLon, maxLat];
    const boxDims = computeBboxDimensions(...unionBbox);
    return {
      widthM: boxDims.widthM,
      heightM: boxDims.heightM,
      areaM2: totalAreaM2,
      bbox: unionBbox,
    };
  }

  _getOtherPolygonsAreaM2(excludeIdx = -1) {
    const list = this._getActivePolygonsList();
    let used = 0.0;
    for (let i = 0; i < list.length; i++) {
      if (i === excludeIdx) continue;
      if (list[i] && list[i].length >= 3) {
        used += computePolygonDimensions(list[i]).areaM2;
      }
    }
    return used;
  }

  getRemainingAreaM2(excludeIdx = -1) {
    return Math.max(0.0, MAX_PATCH_AREA_M2 - this._getOtherPolygonsAreaM2(excludeIdx));
  }

  notifyState() {
    if (typeof this.onStateChange === 'function') {
      const dims = this._computePolygonsSummary();
      const polys = this._getActivePolygonsList();

      this.onStateChange({
        isDrawingActive: this.isDrawingActive,
        drawMode: this.drawMode,
        shapeType: this.shapeType,
        hasShape: !!(polys.length > 0 || this.currentBbox),
        isPolygon: this.shapeType === 'polygon',
        isRectangle: this.shapeType === 'rectangle',
        currentBbox: this.currentBbox,
        currentPolygon: this.currentPolygon,
        currentPolygons: polys,
        currentContextBbox: this.currentContextBbox,
        hasContext: !!this.currentContextBbox,
        isEditingContext: this.isEditingContext,
        dimensions: dims
      });
    }
  }

  startDrawing(mode = 'polygon', options = {}) {
    const { append = false, preserveContext = false } = options;
    if (this.isMoveMode) {
      this.stopMoveMode();
    }
    if (this.isDrawingActive) {
      const wasSameMode = this.drawMode === mode && this.appendOnDrawFinish === Boolean(append);
      this.stopDrawing({ preserveHistory: !wasSameMode });
      if (wasSameMode) {
        return false;
      }
    }
    if (append && this.getRemainingAreaM2(-1) < 25) {
      return false;
    }

    this.appendOnDrawFinish = Boolean(append);
    this.preserveContextOnDrawFinish = Boolean(preserveContext || append);

    this.drawMode = mode;
    this.shapeType = mode;
    this.isDrawingActive = true;
    this.isDragging = false;
    this.appendDragPolygon = null;
    this.points = [];
    this.isSnapToStart = false;
    this.activeRoofFaceConstraint = null;
    this.hoveredRoofFace = null;
    this._cachedRoofFaces = (mode !== 'override-polygon' && mode !== 'override-pick')
      ? extractBuildingRoofFaces(this.overrideCircles)
      : null;

    // Reset rectangle interaction state
    this.rectState = 'idle'; // 'idle' | 'dragging' | 'expanding'
    this.isRectMouseDown = false;
    this.rectMovedDuringDown = false;
    this.rectStartPoint = null;
    this.rectStartLngLat = null;
    this.justFinishedDrag = false;

    if (this.button) {
      this.button.classList.add('active', 'btn-accent');
    }

    this.map.getCanvas().style.cursor = 'crosshair';
    this.map.dragPan.disable();
    this.map.doubleClickZoom.disable();
    this.removeHandles();
    this.setHandlesVisible(true);
    this.setFillVisible(true);

    const isMobile = typeof window !== 'undefined' && (window.innerWidth <= 768 || window.innerHeight <= 500);
    if (mode === 'rectangle') {
      this.showTooltip(
        0,
        0,
        isMobile
          ? '<span>Tap &amp; drag, or tap corners to draw</span><button type="button" class="draw-tooltip-cancel">Cancel</button>'
          : 'Click & drag, or click to start rectangle • Esc to cancel'
      );
    } else {
      this.showTooltip(
        0,
        0,
        isMobile
          ? '<span>Tap map to place 1st point</span><button type="button" class="draw-tooltip-cancel">Cancel</button>'
          : 'Click map to place 1st point • Esc to cancel'
      );
    }

    this._pushDrawHistory();
    this.notifyState();
    return true;
  }

  _pushDrawHistory() {
    if (typeof window !== 'undefined' && window.history?.pushState && !this._hasDrawHistoryEntry) {
      const token = (this._drawHistoryToken = (this._drawHistoryToken || 0) + 1);
      window.history.pushState({ luxterraDrawing: true, luxterraDrawToken: token }, '');
      this._hasDrawHistoryEntry = true;
    }
  }

  _popDrawHistory() {
    if (typeof window !== 'undefined' && this._hasDrawHistoryEntry) {
      this._hasDrawHistoryEntry = false;
      if (window.history?.state?.luxterraDrawing && typeof window.history.back === 'function') {
        window.history.back();
      }
    }
  }

  stopDrawing(options = {}) {
    const { preserveHistory = false } = options;
    this.isDrawingActive = false;
    this.isDragging = false;
    this.points = [];
    this.isSnapToStart = false;
    this.activeRoofFaceConstraint = null;
    this.hoveredRoofFace = null;
    this._cachedRoofFaces = null;
    this.onRooftopDrawPreview?.(null);
    this.renderOverlapHighlight();

    this.rectState = 'idle';
    this.isRectMouseDown = false;
    this.rectMovedDuringDown = false;
    this.rectStartPoint = null;
    this.rectStartLngLat = null;

    const wasOverrideMode = this.drawMode === 'override-polygon' || this.drawMode === 'override-pick';
    this.overrideDrawType = null;
    this.overrideDrawCallback = null;
    this.overridePickCallback = null;
    this.overrideSwitchToWandCallback = null;
    this.overrideDragPolygon = null;
    if (wasOverrideMode) {
      this.drawMode = 'polygon';
      const previewSrc = typeof this.map.getSource === 'function'
        ? this.map.getSource('draw-override-preview-source')
        : null;
      if (previewSrc) {
        previewSrc.setData({ type: 'FeatureCollection', features: [] });
      }
      if (typeof this.onOverrideModeChange === 'function') {
        this.onOverrideModeChange(false, null);
      }
    }

    if (this.button) {
      this.button.classList.remove('active', 'btn-accent');
    }

    this.map.getCanvas().style.cursor = '';
    this.map.dragPan.enable();
    this.map.doubleClickZoom.enable();
    this.hideTooltip();
    if (!preserveHistory) {
      this._popDrawHistory();
    }
    this.notifyState();
  }

  startPolygonOverride(type, onComplete, onSwitchToWand = null) {
    if (this.isDrawingActive) {
      const wasSameType = this.drawMode === 'override-polygon' && this.overrideDrawType === type;
      this.cancelDrawing({ preserveHistory: !wasSameType });
      if (wasSameType) return false;
    }

    this.drawMode = 'override-polygon';
    this.isDrawingActive = true;
    this.overrideDrawType = type;
    this.overrideDrawCallback = onComplete || null;
    this.overrideSwitchToWandCallback = onSwitchToWand || null;
    this.points = [];
    this.isSnapToStart = false;

    this.map.getCanvas().style.cursor = 'crosshair';
    this.map.dragPan.disable();
    this.map.doubleClickZoom.disable();
    this.clearMidpoint();
    const label = type === 'to_geology'
      ? 'Mark Geology'
      : type === 'already_cleared'
        ? 'Already Cleared'
        : type === 'building'
          ? 'Add Building'
          : type === 'shadow_region'
            ? 'Shadow Region'
            : 'Remove Canopy';
    const isMobile = typeof window !== 'undefined' && (window.innerWidth <= 768 || window.innerHeight <= 500);
    const wandBtn = onSwitchToWand
      ? '<button type="button" class="draw-tooltip-wand" title="Switch to Magic Wand 1-click object select">Wand</button>'
      : '';
    this.showTooltip(
      0,
      0,
      isMobile
        ? `<span>${label}: tap to place 1st point</span>${wandBtn}<button type="button" class="draw-tooltip-cancel">Cancel</button>`
        : `<span>${label}: click map to place 1st point • Esc to cancel</span>${wandBtn}`
    );
    if (typeof this.onOverrideModeChange === 'function' && type !== 'shadow_region') {
      this.onOverrideModeChange(true, type);
    }
    this._pushDrawHistory();
    this.notifyState();
    return true;
  }

  setOverridePreviewPolygon(overrideType, polygon) {
    const previewSrc = typeof this.map?.getSource === 'function'
      ? this.map.getSource('draw-override-preview-source')
      : null;
    if (!Array.isArray(polygon) || polygon.length < 3) {
      if (previewSrc) previewSrc.setData({ type: 'FeatureCollection', features: [] });
      return;
    }
    const closed = polygon[0][0] === polygon[polygon.length - 1][0] && polygon[0][1] === polygon[polygon.length - 1][1]
      ? polygon
      : [...polygon, polygon[0]];
    const ovType = overrideType || 'to_geology';
    if (previewSrc) {
      previewSrc.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            id: 1,
            properties: { overrideType: ovType },
            geometry: { type: 'Polygon', coordinates: [closed] }
          },
          {
            type: 'Feature',
            id: 2,
            properties: { overrideType: ovType },
            geometry: { type: 'LineString', coordinates: closed }
          }
        ]
      });
    }
  }

  startObjectPickOverride(type, onPickCoord) {
    if (this.isDrawingActive) {
      const wasSameType = this.drawMode === 'override-pick' && this.overrideDrawType === type;
      this.stopDrawing({ preserveHistory: !wasSameType });
      if (wasSameType) return false;
    }

    this.drawMode = 'override-pick';
    this.isDrawingActive = true;
    this.overrideDrawType = type;
    this.overridePickCallback = onPickCoord || null;
    this.points = [];

    this.map.getCanvas().style.cursor = 'crosshair';
    this.map.doubleClickZoom.disable();
    this.clearMidpoint();
    const label = type === 'to_geology'
      ? 'Mark Geology'
      : type === 'already_cleared'
        ? 'Already Cleared'
        : type === 'building'
          ? 'Add Building'
          : type === 'shadow_border_cadastre'
            ? 'Cadastre Lot'
            : 'Remove Canopy';
    const isMobile = typeof window !== 'undefined' && (window.innerWidth <= 768 || window.innerHeight <= 500);
    this.showTooltip(
      0,
      0,
      isMobile
        ? `<span>${label}: tap building or tree</span><button type="button" class="draw-tooltip-cancel">Cancel</button>`
        : `${label}: click building or canopy object • Esc to cancel`
    );
    if (typeof this.onOverrideModeChange === 'function') {
      this.onOverrideModeChange(true, type);
    }
    this._pushDrawHistory();
    this.notifyState();
    return true;
  }

  setShapeVisibility(visible) {
    if (!this.map || typeof this.map.getLayer !== 'function' || typeof this.map.setLayoutProperty !== 'function') return;
    const vis = visible ? 'visible' : 'none';
    const layerIds = [
      'draw-box-fill',
      'draw-box-stroke',
      'draw-box-stroke-hit',
      'draw-handles-glow',
      'draw-handles-core',
      'draw-handles-hit',
      'draw-midpoint-glow',
      'draw-midpoint-core',
      'draw-midpoint-hit',
      'draw-context-stroke',
      'draw-overrides-fill',
      'draw-overrides-stroke'
    ];
    for (const id of layerIds) {
      if (this.map.getLayer(id)) {
        this.map.setLayoutProperty(id, 'visibility', vis);
      }
    }
    this.fillVisible = Boolean(visible);
    this.handlesVisible = Boolean(visible);
  }

  setShadeOverrides(overrides) {
    this.overrideCircles = Array.isArray(overrides) ? overrides.slice() : [];
    if (this.editingOverrideId) {
      const poly = this._getEditingOverridePolygon();
      if (!poly) {
        this.setEditingOverrideId(null);
      } else if (!this.isResizing) {
        this.activeEditTarget = 'override';
        this.updateHandles(poly, false);
        this.setHandlesVisible(true);
      }
    }
    this.renderOverrideCircles();
  }

  _getEditingOverride() {
    if (!this.editingOverrideId) return null;
    return (this.overrideCircles || []).find((ov) => ov && ov.id === this.editingOverrideId) || null;
  }

  _getEditingOverridePolygon() {
    const ov = this._getEditingOverride();
    if (!ov || !Array.isArray(ov.polygon) || ov.polygon.length < 3) return null;
    return ov.polygon;
  }

  _getActiveEditPolygon() {
    if (this.activeEditTarget === 'override') return this._getEditingOverridePolygon();
    if (this.activeEditTarget === 'context') return this.currentContextPolygon;
    return this.currentPolygon;
  }

  _raiseHandleLayers() {
    if (!this.map || typeof this.map.moveLayer !== 'function') return;
    const ids = [
      'draw-midpoint-glow',
      'draw-midpoint-core',
      'draw-midpoint-hit',
      'draw-handles-glow',
      'draw-handles-core',
      'draw-handles-hit'
    ];
    for (const id of ids) {
      try {
        if (this.map.getLayer(id)) this.map.moveLayer(id);
      } catch (_) {}
    }
  }

  setEditingOverrideId(overrideId) {
    const next = overrideId || null;
    if (this.editingOverrideId === next) return;
    if (this.isResizing && this.activeEditTarget === 'override') {
      this.isResizing = false;
      this.activeVertexIndex = null;
      this.activeCornerId = null;
      this.hideTooltip();
    }
    this.editingOverrideId = next;
    this._editingOverrideSnapshot = null;
    this.clearMidpoint();

    const poly = this._getEditingOverridePolygon();
    if (next && poly) {
      this.activeEditTarget = 'override';
      this.updateHandles(poly, false);
      this._raiseHandleLayers();
      this.setHandlesVisible(true);
      this.setFillVisible(false);
    } else if (this.activeEditTarget === 'override') {
      this.editingOverrideId = null;
      this.activeEditTarget = 'panel';
      if (this.currentPolygon) {
        this.updateHandles(this.currentPolygon, false);
      } else if (this.currentBbox) {
        this.updateHandles(this.currentBbox, false);
      }
      this.setHandlesVisible(false);
      this.setFillVisible(false);
    }
    this.renderOverrideCircles();
    this.renderOverlapHighlight();
  }

  setHoveredOverrideId(overrideId) {
    const next = overrideId || null;
    if (this.hoveredOverrideId === next) return;
    this.hoveredOverrideId = next;
    this.renderOverrideCircles();
    this.renderOverlapHighlight();
  }

  setHoveredPanelIndex(panelIndex) {
    const next = Number.isInteger(panelIndex) && panelIndex >= 0 ? panelIndex : null;
    if (this.hoveredPanelIndex === next) return;
    this.hoveredPanelIndex = next;
    this.renderOverlapHighlight();
  }

  setHiddenPanelIndices(indices) {
    this.hiddenPanelIndices = new Set(indices ? Array.from(indices) : []);
    if (this.currentPolygon) {
      this.renderFinalShape(this.currentPolygon, this.isClamped || false);
    }
    this.renderOverlapHighlight();
  }

  setHiddenOverrideIds(ids) {
    this.hiddenOverrideIds = new Set(ids ? Array.from(ids) : []);
    this.renderOverrideCircles();
  }

  setOverridePreviewPolygon(overrideId, polygon) {
    this.previewOverrideId = overrideId || null;
    this.previewOverridePolygon = Array.isArray(polygon) && polygon.length >= 3 ? polygon : null;
    this.renderOverrideCircles();
  }

  setVisibleOverrideType(type) {
    const next = type || null;
    if (this.visibleOverrideType === next) return;
    this.visibleOverrideType = next;
    this.renderOverrideCircles();
  }

  setHoveredSelectionType(type) {
    const next = type || null;
    if (this.hoveredSelectionType === next) return;
    this.hoveredSelectionType = next;
    this.renderOverrideCircles();
    this.renderOverlapHighlight();
  }

  setOverlapHighlightPolygons(rings) {
    this.overlapHighlightPolygons = Array.isArray(rings) ? rings.filter((r) => Array.isArray(r) && r.length >= 3) : [];
    this.renderOverlapHighlight();
  }

  _getOverridePolygonRing(ov) {
    if (!ov) return null;
    if (Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
      const poly = ov.polygon.slice();
      const first = poly[0];
      const last = poly[poly.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) {
        poly.push([first[0], first[1]]);
      }
      return poly;
    }
    if (Array.isArray(ov.center) && ov.radius_m > 0) {
      return circleToPolygonAndBbox(ov.center, ov.radius_m, 36).polygon;
    }
    return null;
  }

  renderOverlapHighlight() {
    if (typeof this.map.getSource === 'function' && !this.map.getSource('draw-overlap-highlight-source') && this.map.isStyleLoaded?.()) {
      try { this.addMapLayers(); } catch (_) {}
    }
    const src = typeof this.map.getSource === 'function' ? this.map.getSource('draw-overlap-highlight-source') : null;
    if (!src) return;
    let rings = this.overlapHighlightPolygons || [];
    const activeFace = this.activeRoofFaceConstraint || this.hoveredRoofFace || null;
    this.onHighlightRoofFace?.(activeFace?.kind === '3d_roof_face' ? activeFace : null);
    let rooftopPanelHighlights = [];
    if (rings.length === 0) {
      if (activeFace && activeFace.kind !== '3d_roof_face' && activeFace.polygon) {
        rings = [activeFace.polygon];
      } else if (this.hoveredPanelIndex !== null) {
        const panelPolys = this._getActivePolygonsList();
        const target = panelPolys[this.hoveredPanelIndex];
        if (Array.isArray(target) && target.length >= 3) {
          rings = [target];
        }
      } else if (this.hoveredOverrideId) {
        const targetOv = (this.overrideCircles || []).find((ov) => ov && ov.id === this.hoveredOverrideId);
        const ring = this._getOverridePolygonRing(targetOv);
        if (ring) rings = [ring];
      } else if (this.hoveredSelectionType === 'panels') {
        rings = this._getActivePolygonsList();
      } else if (this.hoveredSelectionType === 'shadow_border') {
        if (Array.isArray(this.currentContextPolygon) && this.currentContextPolygon.length >= 3) {
          rings = [this.currentContextPolygon];
        } else if (Array.isArray(this.currentContextBbox) && this.currentContextBbox.length === 4) {
          const [w, s, e, n] = this.currentContextBbox;
          rings = [[[w, s], [e, s], [e, n], [w, n], [w, s]]];
        }
      } else if (this.hoveredSelectionType) {
        rings = (this.overrideCircles || [])
          .filter((ov) => ov && ov.type === this.hoveredSelectionType)
          .map((ov) => this._getOverridePolygonRing(ov))
          .filter(Boolean);
      }
    }

    // Route panel highlights sitting on a 3D roof face to Building3DLayer (on-roof 3D highlight)
    // instead of projecting them onto the z = 0 ground plane.
    if (rings.length > 0 && (this.hoveredPanelIndex !== null || this.hoveredSelectionType === 'panels')) {
      const roofFaces3D = extractBuildingRoofFaces(this.overrideCircles).filter((f) => f.kind === '3d_roof_face');
      if (roofFaces3D.length > 0) {
        const groundRings = [];
        for (const ring of rings) {
          if (!Array.isArray(ring) || ring.length < 3) continue;
          let cx = 0;
          let cy = 0;
          for (const pt of ring) {
            cx += pt[0];
            cy += pt[1];
          }
          cx /= ring.length;
          cy /= ring.length;
          if (findRoofFaceAtPoint([cx, cy], roofFaces3D)) {
            rooftopPanelHighlights.push(ring);
          } else {
            groundRings.push(ring);
          }
        }
        rings = groundRings;
      }
    }
    this.onHighlightRooftopPanels?.(rooftopPanelHighlights);
    const features = rings.map((ring, idx) => {
      const closed = ring.slice();
      const first = closed[0];
      const last = closed[closed.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) {
        closed.push([first[0], first[1]]);
      }
      return {
        type: 'Feature',
        id: idx + 1,
        properties: {},
        geometry: { type: 'Polygon', coordinates: [closed] }
      };
    });
    src.setData({ type: 'FeatureCollection', features });
  }

  renderOverrideCircles() {
    const src = typeof this.map.getSource === 'function' ? this.map.getSource('draw-overrides-source') : null;
    if (!src) return;
    const showClearedWithCanopy = this.visibleOverrideType === 'remove_canopy';
    const showAllOverrides = this.visibleOverrideType === '__all__';
    const visibleOverrides = this.overrideCircles.filter((ov) => {
      if (!ov) return false;
      if (ov.type === 'building') return false;
      if (this.hiddenOverrideIds && this.hiddenOverrideIds.has(ov.id)) return false;
      if (showAllOverrides) return true;
      if (showClearedWithCanopy && ov.type === 'already_cleared') return true;
      if (this.hoveredOverrideId) return ov.id === this.hoveredOverrideId;
      if (this.visibleOverrideType && ov.type === this.visibleOverrideType) return true;
      if (this.hoveredSelectionType && ov.type === this.hoveredSelectionType) return true;
      return false;
    });
    const features = visibleOverrides
      .map((ov, idx) => {
        const poly = (this.previewOverrideId && ov.id === this.previewOverrideId && this.previewOverridePolygon)
          ? this.previewOverridePolygon
          : this._getOverridePolygonRing(ov);
        if (!poly) return null;
        return {
          type: 'Feature',
          id: idx + 1,
          properties: {
            overrideType: ov.type,
            isHovered: Boolean(this.hoveredOverrideId && ov.id === this.hoveredOverrideId)
          },
          geometry: { type: 'Polygon', coordinates: [poly] }
        };
      })
      .filter(Boolean);
    src.setData({ type: 'FeatureCollection', features });
  }

  toggleDrawing() {
    if (this.isDrawingActive) {
      this.cancelDrawing();
    } else {
      this.startDrawing(this.drawMode || 'polygon');
    }
  }

  cancelDrawing(options = {}) {
    if (this.isDrawingActive) {
      this.stopDrawing(options);
      if (this.currentPolygon) {
        this.renderFinalShape(this.currentPolygon, false);
        this.updateHandles(this.currentPolygon, false);
      } else if (this.currentBbox) {
        this.renderFinalBbox(this.currentBbox, false);
        this.updateHandles(this.currentBbox, false);
      } else {
        this.clearSource();
      }
      this.notifyState();
    }
  }

  /**
   * Computes a screen-aligned rectangle polygon between an anchor LngLat and a screen point.
   * Corners are strictly parallel to the screen edges, regardless of camera bearing or pitch.
   */
  computeScreenRectangle(startLngLat, currentScreenPoint) {
    if (!startLngLat || !currentScreenPoint) return null;
    const startScreen = this.map.project(startLngLat);
    const maxArea = (this.drawMode !== 'override-polygon' && this.appendOnDrawFinish)
      ? Math.max(25, this.getRemainingAreaM2(-1))
      : MAX_PATCH_AREA_M2;
    return computeScreenAlignedRect(
      startScreen,
      currentScreenPoint,
      (pt) => this.map.unproject(pt),
      maxArea
    );
  }

  renderPreviewShape(coordinates, isClamped = false) {
    const boxSource = this.map.getSource('draw-box-source');
    if (boxSource) {
      const existingFeatures = (this.appendOnDrawFinish && this.currentPolygons.length > 0)
        ? this.currentPolygons.map((poly, idx) => {
            const f = polygonToGeoJSON(poly);
            f.id = 100 + idx;
            return f;
          })
        : [];
      const feature = polygonToGeoJSON(coordinates);
      feature.id = 1;
      boxSource.setData({
        type: 'FeatureCollection',
        features: [...existingFeatures, feature]
      });
      this.map.setFeatureState(
        { source: 'draw-box-source', id: 1 },
        { clamped: isClamped }
      );
    }

    // Render corner handle dots during preview
    const handleSource = this.map.getSource('draw-handles-source');
    if (handleSource) {
      const pts = coordinates.slice(0, 4);
      const handleFeatures = pts.map((pt, idx) => ({
        type: 'Feature',
        id: idx + 1,
        properties: { vertexIndex: idx, cursor: 'crosshair' },
        geometry: { type: 'Point', coordinates: pt }
      }));
      handleSource.setData({
        type: 'FeatureCollection',
        features: handleFeatures
      });
      handleFeatures.forEach(feat => {
        this.map.setFeatureState(
          { source: 'draw-handles-source', id: feat.id },
          { clamped: isClamped }
        );
      });
    }
  }

  finalizeRectangle(rectData) {
    if (!rectData || rectData.areaM2 < 25) {
      this.appendOnDrawFinish = false;
      this.stopDrawing();
      if (this.currentPolygons.length > 0) {
        this.renderFinalShape(this.currentPolygon, false);
        this.updateHandles(this.currentPolygon, false);
      } else {
        this.clearSource();
      }
      return;
    }

    this.shapeType = 'polygon';
    if (this.appendOnDrawFinish && this.currentPolygons.length > 0) {
      this.currentPolygons = [...this.currentPolygons, rectData.coordinates];
      this.activePolygonIndex = this.currentPolygons.length - 1;
    } else {
      if (!this.preserveContextOnDrawFinish) {
        this.clearContext(false);
      }
      this.currentPolygons = [rectData.coordinates];
      this.activePolygonIndex = 0;
    }
    this.appendOnDrawFinish = false;
    this.preserveContextOnDrawFinish = false;
    this.currentPolygon = rectData.coordinates;
    const summaryDims = this._computePolygonsSummary(this.currentPolygons);
    this.currentBbox = summaryDims ? summaryDims.bbox : rectData.bbox;

    this.stopDrawing();
    this.renderFinalShape(this.currentPolygon, rectData.isClamped);
    this.updateHandles(this.currentPolygon, rectData.isClamped);
    this.notifyState();
    this.notifySelection();
    if (this.currentPolygons.length > 1) {
      this.onPanelPolygonCommitted?.(this.activePolygonIndex);
    }
  }

  bindKeyboardEvents() {
    // Disable MapLibre's built-in Shift+Drag boxZoom so Shift+Click on vertex handles
    // cleanly deletes polygon vertices without being intercepted.
    this.map?.boxZoom?.disable?.();

    window.addEventListener('popstate', () => {
      if (this._hasDrawHistoryEntry && window.history?.state?.luxterraDrawToken !== this._drawHistoryToken) {
        this._hasDrawHistoryEntry = false;
        if (this.isDrawingActive) {
          this.stopDrawing();
        }
      }
    });

    window.addEventListener('keydown', (e) => {
      const tag = e.target?.tagName || (typeof document !== 'undefined' ? document.activeElement?.tagName : null);
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) {
        return;
      }
      if (e.key === 'Shift') {
        this.isShiftHeld = true;
        if (this.hoveredHandleId !== null && (this.activeEditTarget === 'override' || this.activeEditTarget === 'context' || Boolean(this.currentPolygon))) {
          this.map.setFeatureState(
            { source: 'draw-handles-source', id: this.hoveredHandleId },
            { deleteHover: true }
          );
        }
      }

      if (e.key === 'Escape') {
        if (this.isMovingShape) {
          this._cancelShapeMove();
          return;
        }
        if (this.isMoveMode) {
          this.stopMoveMode();
          return;
        }
      }

      if (!this.isDrawingActive) return;

      if (e.key === 'Shift') {
        if (this.points.length >= 3 && this.lastMouseLngLat) {
          this.updateDrawingPreview(this.lastMouseLngLat, this.lastMousePoint);
        }
      } else if (e.key === 'Enter') {
        if (this.points.length >= 3) {
          this.finalizePolygon(this.points);
        }
      } else if (e.key === 'Escape') {
        this.cancelDrawing();
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        if (this.points.length > 0) {
          this.points.pop();
          if (this.points.length === 0) {
            this.isSnapToStart = false;
            this.clearDrawingSources();
          } else if (this.lastMouseLngLat) {
            this.updateDrawingPreview(this.lastMouseLngLat, this.lastMousePoint);
          }
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.key === 'Shift') {
        this.isShiftHeld = false;
        if (this.hoveredHandleId !== null) {
          this.map.setFeatureState(
            { source: 'draw-handles-source', id: this.hoveredHandleId },
            { deleteHover: false }
          );
        }
        if (this.isDrawingActive && this.lastMouseLngLat) {
          this.updateDrawingPreview(this.lastMouseLngLat, this.lastMousePoint);
        }
      }
    });
  }

  bindMapEvents() {
    const getClientXY = (e) => {
      const oe = e?.originalEvent;
      const touch = oe?.touches?.[0] || oe?.changedTouches?.[0];
      return {
        clientX: touch?.clientX ?? oe?.clientX ?? e?.point?.x ?? 0,
        clientY: touch?.clientY ?? oe?.clientY ?? e?.point?.y ?? 0,
      };
    };

    // 1. Pointer down: can start a move, drag-rectangle, or finalize click-to-start rectangle
    const onDrawDown = (e) => {
      if (this.isMovingShape && this.moveClickSticky) {
        this._finishShapeMove();
        return;
      }

      const isShortcutMove = !this.isDrawingActive && !this.isMoveMode &&
        Boolean(e.originalEvent?.ctrlKey && e.originalEvent?.shiftKey);
      if ((this.isMoveMode || isShortcutMove) && this._isPointInMoveTarget(e.lngLat)) {
        e.preventDefault?.();
        e.originalEvent?.preventDefault?.();
        if (isShortcutMove) {
          this.map.dragPan.disable();
        }
        this._beginShapeMove(e.lngLat, e.point, { viaShortcut: isShortcutMove });
        return;
      }

      // Fallback Shift+Click vertex deletion on map mousedown in case the pointer is
      // within 16px of a visible vertex handle and the layer hit-test didn't fire.
      const isShiftDeleteClick = !this.isDrawingActive && !this.isMoveMode && !this.isResizing &&
        !e.originalEvent?.ctrlKey &&
        Boolean(e.originalEvent?.shiftKey || this.isShiftHeld) &&
        this.handlesVisible &&
        e.point &&
        e.originalEvent !== this._lastVertexDeleteEvent;
      if (isShiftDeleteClick) {
        const targetPoly = this._getActiveEditPolygon();
        if (targetPoly && typeof this.map.project === 'function') {
          const ring = openPolygonRing(targetPoly);
          let bestIdx = -1;
          let bestDist = 16;
          for (let i = 0; i < ring.length; i++) {
            const p = this.map.project(ring[i]);
            const d = Math.hypot(p.x - e.point.x, p.y - e.point.y);
            if (d <= bestDist) {
              bestDist = d;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0) {
            this._lastVertexDeleteEvent = e.originalEvent;
            e.preventDefault?.();
            e.originalEvent?.preventDefault?.();
            this.deletePolygonVertex(bestIdx);
            return;
          }
        }
      }

      if (!this.isDrawingActive || this.drawMode === 'override-pick') return;

      if (this.drawMode === 'override-pick') {
        return;
      }

      if (this.drawMode === 'rectangle') {
        if (this.rectState === 'idle') {
          this.isRectMouseDown = true;
          this.rectMovedDuringDown = false;
          this.rectStartPoint = e.point;
          this.rectStartLngLat = e.lngLat;
          const face = findRoofFaceAtPoint([e.lngLat.lng, e.lngLat.lat], this._cachedRoofFaces || []);
          this.activeRoofFaceConstraint = face;
          this.hoveredRoofFace = face;
          this.renderOverlapHighlight();
          this.onDeploymentModeDetected?.(face ? 'rooftop' : 'ground_mount', face);
        } else if (this.rectState === 'expanding') {
          // Second click completes the expanding rectangle!
          const rectData = this.computeScreenRectangle(this.rectStartLngLat, e.point);
          if (rectData && rectData.areaM2 >= 25) {
            this.finalizeRectangle(rectData);
            this.justFinishedDrag = true;
            setTimeout(() => { this.justFinishedDrag = false; }, 100);
          } else {
            this.cancelDrawing();
          }
        }
        return;
      }

      this.startLngLat = e.lngLat;
      this.startPoint = e.point;
      this.isPotentialDrag = true;
    };

    this.map.on('mousedown', onDrawDown);
    this.map.on('touchstart', (e) => {
      if (e.originalEvent?.touches && e.originalEvent.touches.length > 1) return;
      if (this.isMoveMode && this._isPointInMoveTarget(e.lngLat)) {
        e.preventDefault?.();
        e.originalEvent?.preventDefault?.();
        this._beginShapeMove(e.lngLat, e.point, { viaTouch: true });
        return;
      }
      if (!this.isDrawingActive || this.drawMode === 'override-pick') return;
      e.preventDefault?.();
      e.originalEvent?.preventDefault?.();
      onDrawDown(e);
    });

    // 2. Pointer move: updates preview for shape move, screen-parallel rectangle, or polygon line
    const onDrawMove = (e) => {
      this.lastMousePoint = e.point;
      this.lastMouseLngLat = e.lngLat;
      const { clientX, clientY } = getClientXY(e);

      if (this.isMovingShape && !this.moveViaTouch) {
        this._updateShapeMove(e.lngLat, e.point);
        return;
      }

      if (this.isMoveMode && !this.isDrawingActive) {
        this.map.getCanvas().style.cursor = this._isPointInMoveTarget(e.lngLat) ? 'grab' : 'default';
        return;
      }

      if (!this.isDrawingActive) {
        if (!this.isResizing) {
          this.updateHandlesHoverVisibility(e.point);
        }
        if (!this.isResizing && this.handlesVisible && !this.hoveredHandleId) {
          const targetPoly = this._getActiveEditPolygon();
          if (targetPoly && (this.activeEditTarget === 'override' || this.activeEditTarget === 'context' || this.shapeType === 'polygon')) {
            const segData = this.findClosestSegment(e.point);
            if (segData && segData.distancePx <= 18) {
              this.showMidpoint(segData.segmentIndex, segData.midpoint);
            } else {
              this.clearMidpoint();
            }
          } else {
            this.clearMidpoint();
          }
        } else if (this.activeMidpoint && (this.hoveredHandleId || !this.handlesVisible)) {
          this.clearMidpoint();
        }
        return;
      }

      if (this.drawMode === 'override-pick') {
        return;
      }

      if (this.drawMode === 'rectangle') {
        if (this.isRectMouseDown && (this.rectState === 'idle' || this.rectState === 'dragging')) {
          const dist = Math.hypot(e.point.x - this.rectStartPoint.x, e.point.y - this.rectStartPoint.y);
          if (dist >= 5) {
            this.rectMovedDuringDown = true;
            this.rectState = 'dragging';
            const rectData = this.computeScreenRectangle(this.rectStartLngLat, e.point);
            if (rectData) {
              this.renderPreviewShape(rectData.coordinates, rectData.isClamped);
              const msg = `${rectData.widthM.toFixed(0)}m × ${rectData.heightM.toFixed(0)}m · ${rectData.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m² • Release to finish${rectData.isClamped ? ' (Max 100,000 m² reached)' : ''}`;
              this.showTooltip(clientX, clientY, msg, rectData.isClamped);
            }
          }
        } else if (this.rectState === 'expanding') {
          const rectData = this.computeScreenRectangle(this.rectStartLngLat, e.point);
          if (rectData) {
            this.renderPreviewShape(rectData.coordinates, rectData.isClamped);
            const msg = `${rectData.widthM.toFixed(0)}m × ${rectData.heightM.toFixed(0)}m · ${rectData.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m² • Click to finish • Esc to cancel${rectData.isClamped ? ' (Max 100,000 m² reached)' : ''}`;
            this.showTooltip(clientX, clientY, msg, rectData.isClamped);
          }
        }
        return;
      }

      // Check if user is drag-drawing a box in polygon or override-polygon mode
      if (this.isPotentialDrag && this.points.length === 0 && this.startPoint) {
        const dx = e.point.x - this.startPoint.x;
        const dy = e.point.y - this.startPoint.y;
        const threshold = this.drawMode === 'override-polygon' ? 5 : 20;
        if (Math.hypot(dx, dy) > threshold) {
          this.isDragging = true;
        }
      }

      if (this.isDragging && this.startLngLat) {
        if (this.drawMode === 'override-polygon') {
          const rectData = this.computeScreenRectangle(this.startLngLat, e.point);
          if (rectData) {
            this.overrideDragPolygon = rectData.coordinates;
            const ovType = this.overrideDrawType || 'to_geology';
            const previewSrc = typeof this.map.getSource === 'function'
              ? this.map.getSource('draw-override-preview-source')
              : null;
            if (previewSrc) {
              previewSrc.setData({
                type: 'FeatureCollection',
                features: [
                  {
                    type: 'Feature',
                    id: 2,
                    properties: { overrideType: ovType },
                    geometry: { type: 'Polygon', coordinates: [rectData.coordinates] }
                  },
                  {
                    type: 'Feature',
                    id: 1,
                    properties: { overrideType: ovType },
                    geometry: { type: 'LineString', coordinates: rectData.coordinates }
                  }
                ]
              });
            }
            const msg = `${rectData.widthM.toFixed(0)}m × ${rectData.heightM.toFixed(0)}m · ${rectData.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m² • Release to finish`;
            this.showTooltip(clientX, clientY, msg, rectData.isClamped);
          }
          return;
        }

        // Append panel area drag-box mode: preserve existing polygons and clamp to remaining area
        if (this.appendOnDrawFinish && this.currentPolygons.length > 0) {
          const rectData = this.computeScreenRectangle(this.startLngLat, e.point);
          if (rectData) {
            this.appendDragPolygon = rectData.coordinates;
            this.renderPreviewShape(rectData.coordinates, rectData.isClamped);
            const msg = `${rectData.widthM.toFixed(0)}m × ${rectData.heightM.toFixed(0)}m · ${rectData.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${rectData.isClamped ? ' (Max 100,000 m² reached)' : ''} • Release to add`;
            this.showTooltip(clientX, clientY, msg, rectData.isClamped);
          }
          return;
        }

        // Quick drag-box mode
        const clamped = clampBboxToMaxArea(
          this.startLngLat.lng,
          this.startLngLat.lat,
          e.lngLat.lng,
          e.lngLat.lat,
          MAX_PATCH_AREA_M2
        );
        const bbox = [
          Math.min(this.startLngLat.lng, clamped.curLon),
          Math.min(this.startLngLat.lat, clamped.curLat),
          Math.max(this.startLngLat.lng, clamped.curLon),
          Math.max(this.startLngLat.lat, clamped.curLat)
        ];
        this.currentBbox = bbox;
        this.currentPolygon = null;
        this.currentPolygons = [];
        this.renderFinalBbox(bbox, clamped.isClamped);

        const msg = `${clamped.widthM.toFixed(0)}m × ${clamped.heightM.toFixed(0)}m · ${clamped.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${clamped.isClamped ? ' (Max 100,000 m² reached)' : ''}`;
        this.showTooltip(clientX, clientY, msg, clamped.isClamped);
        return;
      }

      // Multi-point polygon drawing mode
      this.updateDrawingPreview(e.lngLat, e.point, clientX, clientY);
    };

    this.map.on('mousemove', onDrawMove);
    this.map.on('touchmove', (e) => {
      if (e.originalEvent?.touches && e.originalEvent.touches.length > 1) return;
      if (this.isMovingShape && this.moveViaTouch) {
        e.preventDefault?.();
        e.originalEvent?.preventDefault?.();
        this._updateShapeMove(e.lngLat, e.point);
        return;
      }
      if (!this.isDrawingActive) return;
      e.preventDefault?.();
      e.originalEvent?.preventDefault?.();
      onDrawMove(e);
    });

    // 3. Click: places vertices or closes polygon (or absorbs rectangle drag finish)
    this.map.on('click', (e) => {
      if (!this.isDrawingActive) return;

      if (this.drawMode === 'override-pick') {
        const cb = this.overridePickCallback;
        const ovType = this.overrideDrawType || 'to_geology';
        this.cancelDrawing();
        if (typeof cb === 'function') {
          cb({ type: ovType, lon: e.lngLat.lng, lat: e.lngLat.lat });
        }
        return;
      }

      if (this.drawMode === 'override-pick') {
        return;
      }

      if (this.drawMode === 'rectangle') {
        if (this.justFinishedDrag) {
          this.justFinishedDrag = false;
        }
        return;
      }
      if (this.isDragging || this.justFinishedDrag) {
        this.justFinishedDrag = false;
        return; // Ignore clicks if it was a drag gesture
      }

      const rawClickLngLat = [e.lngLat.lng, e.lngLat.lat];
      const isPanelDraw = this.drawMode !== 'override-polygon' && this.drawMode !== 'override-pick';

      if (this.points.length === 0) {
        // First point: true 3D screen-space roof face hit-test, falling back to 2D geology footprint
        let firstLngLat = rawClickLngLat;
        if (isPanelDraw) {
          const hit3D = this.pick3DRoofFace?.(e.point, this._cachedRoofFaces || []);
          const face = hit3D?.face || findRoofFaceAtPoint(rawClickLngLat, this._cachedRoofFaces || []);
          if (hit3D?.lngLat) firstLngLat = hit3D.lngLat;
          this.activeRoofFaceConstraint = face;
          this.hoveredRoofFace = face;
          this.renderOverlapHighlight();
          this.onDeploymentModeDetected?.(face ? 'rooftop' : 'ground_mount', face);
        }
        this.points.push(firstLngLat);
        this.updateDrawingPreview({ lng: firstLngLat[0], lat: firstLngLat[1] }, e.point);
        return;
      }

      // If user has at least 3 points and is snapping to start (or held Shift), close shape!
      if (this.points.length >= 3 && this.isSnapToStart) {
        this.finalizePolygon(this.points);
        return;
      }

      // Constrain subsequent vertices to the selected roof face / building footprint when in rooftop draw
      let clickLngLat = rawClickLngLat;
      if (isPanelDraw && this.activeRoofFaceConstraint?.polygon) {
        if (this.activeRoofFaceConstraint.kind === '3d_roof_face' && this.projectScreenTo3DRoofFace) {
          const proj = this.projectScreenTo3DRoofFace(e.point, this.activeRoofFaceConstraint);
          if (proj) clickLngLat = proj;
          else clickLngLat = clampPointToPolygon(rawClickLngLat, this.activeRoofFaceConstraint.polygon);
        } else {
          clickLngLat = clampPointToPolygon(rawClickLngLat, this.activeRoofFaceConstraint.polygon);
        }
      }

      // Add next point in sequence
      this.points.push(clickLngLat);
      this.updateDrawingPreview({ lng: clickLngLat[0], lat: clickLngLat[1] }, e.point);
    });

    // 4. Mouse up: finalizes drag or transitions to expanding
    const finalizeMouseUp = (e) => {
      if (this.isMovingShape && !this.moveViaTouch) {
        if (this.moveHasDragged || this.moveViaShortcut) {
          this._finishShapeMove();
        } else if (!this.moveClickSticky) {
          this.moveClickSticky = true;
          if (this.lastMousePoint) {
            this.showTooltip(this.lastMousePoint.x, this.lastMousePoint.y, 'Move mouse to position, click to drop');
          }
        }
        return;
      }

      if (!this.isDrawingActive) return;

      if (this.drawMode === 'override-pick') {
        return;
      }

      if (this.drawMode === 'rectangle') {
        if (this.justFinishedDrag) {
          this.justFinishedDrag = false;
          return;
        }

        if (this.rectState === 'dragging') {
          // Click & hold: release to finish!
          this.isRectMouseDown = false;
          let endPoint = e.point || this.lastMousePoint;
          if (!e.point && Number.isFinite(e.clientX) && Number.isFinite(e.clientY) && this.map.getCanvas) {
            const rect = this.map.getCanvas().getBoundingClientRect();
            endPoint = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          }
          const rectData = this.computeScreenRectangle(this.rectStartLngLat, endPoint);
          if (rectData && rectData.areaM2 >= 25) {
            this.finalizeRectangle(rectData);
            this.justFinishedDrag = true;
            setTimeout(() => { this.justFinishedDrag = false; }, 100);
          } else {
            this.cancelDrawing();
          }
        } else if (this.rectState === 'idle' && this.isRectMouseDown) {
          // Click & release: switch to expanding mode!
          this.isRectMouseDown = false;
          if (!this.rectMovedDuringDown) {
            this.rectState = 'expanding';
            const clientX = e.originalEvent ? e.originalEvent.clientX : (e.clientX || 0);
            const clientY = e.originalEvent ? e.originalEvent.clientY : (e.clientY || 0);
            this.showTooltip(clientX, clientY, 'Move mouse to resize • Click again to finish • Esc to cancel');
          }
        }
        return;
      }

      this.isPotentialDrag = false;
      if (this.drawMode === 'override-polygon' && this.isDragging) {
        this.isDragging = false;
        const dragPoly = this.overrideDragPolygon;
        this.overrideDragPolygon = null;
        if (dragPoly && dragPoly.length >= 4) {
          this.justFinishedDrag = true;
          setTimeout(() => { this.justFinishedDrag = false; }, 100);
          this.finalizePolygon(dragPoly);
        } else {
          this.cancelDrawing();
        }
        return;
      }
      if (this.isDragging && this.appendOnDrawFinish && this.currentPolygons.length > 0) {
        this.isDragging = false;
        const dragPoly = this.appendDragPolygon;
        this.appendDragPolygon = null;
        if (dragPoly && dragPoly.length >= 4 && computePolygonDimensions(dragPoly).areaM2 >= 25) {
          this.justFinishedDrag = true;
          setTimeout(() => { this.justFinishedDrag = false; }, 100);
          this.finalizePolygon(dragPoly);
        } else {
          this.cancelDrawing();
        }
        return;
      }
      if (this.isDragging && this.currentBbox) {
        this.isDragging = false;
        this.hideTooltip();
        this.stopDrawing();
        const dims = computeBboxDimensions(...this.currentBbox);
        if (dims.areaM2 >= 100.0) {
          this.createHandles();
          this.notifyState();
          this.onSelectionComplete({
            bbox: this.currentBbox,
            polygon: null,
            dimensions: dims
          });
        } else {
          this.currentBbox = null;
          this.currentPolygon = null;
          this.currentPolygons = [];
          this.clearDrawingSources();
          this.notifyState();
        }
      }
    };

    this.map.on('mouseup', finalizeMouseUp);
    this.map.on('touchend', (e) => {
      if (this.isMovingShape && this.moveViaTouch) {
        this._finishShapeMove();
        return;
      }
      if (!this.isDrawingActive) return;
      finalizeMouseUp(e);
    });
    this.map.on('touchcancel', () => {
      if (this.isMovingShape && this.moveViaTouch) {
        this._finishShapeMove();
      }
    });
    window.addEventListener('mouseup', finalizeMouseUp);

    // 5. Double-click: ignored in rectangle mode; finishes polygon in polygon mode
    this.map.on('dblclick', (e) => {
      if (!this.isDrawingActive) return;
      e.preventDefault();
      if (e.originalEvent?.stopPropagation) {
        e.originalEvent.stopPropagation();
      } else if (typeof e.stopPropagation === 'function') {
        e.stopPropagation();
      }
      if (this.drawMode === 'override-pick') {
        return;
      }

      if (this.drawMode === 'rectangle') {
        // Double click is strictly ignored in rectangle mode
        return;
      }
      // Deduplicate trailing vertex added by the second click event of a dblclick
      if (this.points.length > 3 && typeof this.map.project === 'function') {
        const pLast = this.map.project(this.points[this.points.length - 1]);
        const pPrev = this.map.project(this.points[this.points.length - 2]);
        if (Math.hypot(pLast.x - pPrev.x, pLast.y - pPrev.y) <= 4) {
          this.points.pop();
        }
      }
      if (this.points.length >= 3) {
        this.finalizePolygon(this.points);
      }
    });

    // 6. Interactive WebGL Handle Events (zero DOM lag during scroll or zoom)
    this.map.on('mouseenter', 'draw-handles-hit', (e) => {
      if (this.isDrawingActive || this.isDragging || this.isResizing) return;
      if (e.features && e.features.length > 0) {
        const feat = e.features[0];
        this.hoveredHandleId = feat.id;
        this.hoveredVertexIndex = feat.properties.vertexIndex;
        this.clearMidpoint();

        const isEditablePoly = (
          (this.activeEditTarget === 'override' && Boolean(this._getEditingOverridePolygon())) ||
          (this.activeEditTarget === 'context' && Boolean(this.currentContextPolygon)) ||
          Boolean(this.currentPolygon)
        );
        const isDelete = this.isShiftHeld && isEditablePoly;
        this.map.getCanvas().style.cursor = isDelete ? 'pointer' : (feat.properties.cursor || 'pointer');
        this.map.setFeatureState(
          { source: 'draw-handles-source', id: this.hoveredHandleId },
          { hover: true, deleteHover: isDelete }
        );

        if (isEditablePoly) {
          const clientX = e.originalEvent ? e.originalEvent.clientX : 0;
          const clientY = e.originalEvent ? e.originalEvent.clientY : 0;
          const count = this.getUniqueVertexCount();
          if (count > 3) {
            this.showTooltip(clientX, clientY, '<span style="color:#f87171; font-weight:600;">Shift + Click</span> to delete point');
          } else {
            this.showTooltip(clientX, clientY, 'Point (min 3 points required)');
          }
        }
      }
    });

    this.map.on('mouseleave', 'draw-handles-hit', () => {
      if (this.hoveredHandleId !== null) {
        this.map.setFeatureState(
          { source: 'draw-handles-source', id: this.hoveredHandleId },
          { hover: false, deleteHover: false }
        );
        this.hoveredHandleId = null;
        this.hoveredVertexIndex = null;
      }
      if (!this.isDrawingActive && !this.isResizing) {
        this.map.getCanvas().style.cursor = '';
        this.hideTooltip();
      }
    });

    this.map.on('mousedown', 'draw-handles-hit', (e) => {
      if (this.isDrawingActive) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      e.originalEvent?.preventDefault?.();
      if (!e.features || e.features.length === 0) return;

      const feat = e.features[0];
      const isShift = (e.originalEvent && e.originalEvent.shiftKey) || this.isShiftHeld;

      if (isShift && (this.activeEditTarget === 'override' || this.activeEditTarget === 'context' || Boolean(this.currentPolygon))) {
        if (e.originalEvent && e.originalEvent === this._lastVertexDeleteEvent) return;
        this._lastVertexDeleteEvent = e.originalEvent;
        this.deletePolygonVertex(feat.properties.vertexIndex);
        return;
      }

      this.startVertexDrag(feat.properties.vertexIndex, feat.properties.cornerId, feat.properties.cursor);
    });

    this.map.on('touchstart', 'draw-handles-hit', (e) => {
      if (this.isDrawingActive) return;
      if (e.points && e.points.length !== 1) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (!e.features || e.features.length === 0) return;

      const feat = e.features[0];
      const isShift = (e.originalEvent && e.originalEvent.shiftKey) || this.isShiftHeld;

      if (isShift && (this.activeEditTarget === 'override' || this.activeEditTarget === 'context' || Boolean(this.currentPolygon))) {
        if (e.originalEvent && e.originalEvent === this._lastVertexDeleteEvent) return;
        this._lastVertexDeleteEvent = e.originalEvent;
        this.deletePolygonVertex(feat.properties.vertexIndex);
        return;
      }

      this.startVertexDrag(feat.properties.vertexIndex, feat.properties.cornerId, feat.properties.cursor);
    });

    // 7. Interactive Midpoint Handle & Stroke Events for adding vertices
    this.map.on('mouseenter', 'draw-midpoint-hit', (e) => {
      if (this.isDrawingActive || this.isDragging || this.isResizing) return;
      this.map.getCanvas().style.cursor = 'pointer';
      const clientX = e.originalEvent ? e.originalEvent.clientX : 0;
      const clientY = e.originalEvent ? e.originalEvent.clientY : 0;
      this.showTooltip(clientX, clientY, '<span style="color:#38bdf8; font-weight:600;">Click & drag</span> to add point');
    });

    this.map.on('mouseleave', 'draw-midpoint-hit', () => {
      if (!this.isDrawingActive && !this.isResizing) {
        this.map.getCanvas().style.cursor = '';
        this.hideTooltip();
      }
    });

    this.map.on('mousedown', 'draw-midpoint-hit', (e) => {
      if (this.isDrawingActive || this.isResizing) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (this.activeMidpoint) {
        this.insertVertexAndStartDrag(this.activeMidpoint.segmentIndex, this.activeMidpoint.coordinates);
      } else if (e.features && e.features.length > 0) {
        const feat = e.features[0];
        this.insertVertexAndStartDrag(feat.properties.segmentIndex, feat.geometry.coordinates);
      }
    });

    this.map.on('touchstart', 'draw-midpoint-hit', (e) => {
      if (this.isDrawingActive || this.isResizing) return;
      if (e.points && e.points.length !== 1) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (this.activeMidpoint) {
        this.insertVertexAndStartDrag(this.activeMidpoint.segmentIndex, this.activeMidpoint.coordinates);
      } else if (e.features && e.features.length > 0) {
        const feat = e.features[0];
        this.insertVertexAndStartDrag(feat.properties.segmentIndex, feat.geometry.coordinates);
      }
    });

    this.map.on('mousedown', 'draw-box-stroke-hit', (e) => {
      if (this.isDrawingActive || this.isResizing) return;
      if (this.shapeType !== 'polygon' || !this.currentPolygon) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();

      const segData = this.findClosestSegment(e.point);
      if (segData && segData.distancePx <= 22) {
        this.insertVertexAndStartDrag(segData.segmentIndex, segData.midpoint);
      }
    });

    this.map.on('mouseout', () => {
      if (!this.isDrawingActive && !this.isResizing) {
        this.setHandlesVisible(false);
        this.setFillVisible(false);
        this.clearMidpoint();
      }
    });
  }

  clearDrawingSources() {
    const empty = { type: 'FeatureCollection', features: [] };
    const boxSource = this.map.getSource('draw-box-source');
    if (boxSource) boxSource.setData(empty);
    const handleSource = this.map.getSource('draw-handles-source');
    if (handleSource) handleSource.setData(empty);
    const ovPreviewSource = this.map.getSource('draw-override-preview-source');
    if (ovPreviewSource) ovPreviewSource.setData(empty);
  }

  updateDrawingPreview(curLngLat, screenPoint = null, clientX = null, clientY = null) {
    if (!curLngLat) return;
    const rawCoord = [curLngLat.lng, curLngLat.lat];
    const isPanelDraw = this.drawMode !== 'override-polygon' && this.drawMode !== 'override-pick';

    if (this.points.length === 0) {
      this.isSnapToStart = false;
      if (this.drawMode === 'override-polygon') {
        const ovPreviewSource = this.map.getSource('draw-override-preview-source');
        if (ovPreviewSource) ovPreviewSource.setData({ type: 'FeatureCollection', features: [] });
        return;
      }
      this.clearDrawingSources();
      let tipMsg = 'Ground-Mount — click map to place 1st point • Esc to cancel';
      if (isPanelDraw && Array.isArray(this._cachedRoofFaces) && this._cachedRoofFaces.length > 0) {
        const hit3D = screenPoint ? this.pick3DRoofFace?.(screenPoint, this._cachedRoofFaces) : null;
        const face = hit3D?.face || findRoofFaceAtPoint(rawCoord, this._cachedRoofFaces);
        if (face !== this.hoveredRoofFace) {
          this.hoveredRoofFace = face;
          this.renderOverlapHighlight();
        }
        if (face) {
          tipMsg = face.kind === '3d_roof_face'
            ? `Rooftop · ${face.label} — click to select face & draw`
            : `Rooftop · ${face.label} — click to draw on roof`;
        }
      }
      if (clientX !== null && clientY !== null) {
        this.showTooltip(clientX, clientY, tipMsg);
      }
      return;
    }

    let currentCoord = rawCoord;
    if (isPanelDraw && this.activeRoofFaceConstraint?.polygon) {
      if (this.activeRoofFaceConstraint.kind === '3d_roof_face' && screenPoint && this.projectScreenTo3DRoofFace) {
        const proj = this.projectScreenTo3DRoofFace(screenPoint, this.activeRoofFaceConstraint);
        currentCoord = proj || clampPointToPolygon(rawCoord, this.activeRoofFaceConstraint.polygon);
      } else {
        currentCoord = clampPointToPolygon(rawCoord, this.activeRoofFaceConstraint.polygon);
      }
    }

    // Check snap to start point (Point 1)
    if (this.points.length >= 3) {
      const startScreen =
        (isPanelDraw && this.activeRoofFaceConstraint?.kind === '3d_roof_face' && this.project3DRoofPointToScreen)
          ? (this.project3DRoofPointToScreen(this.points[0], this.activeRoofFaceConstraint) || this.map.project(this.points[0]))
          : this.map.project(this.points[0]);
      const curScreen = screenPoint || this.map.project(currentCoord);
      const dist = Math.hypot(curScreen.x - startScreen.x, curScreen.y - startScreen.y);
      this.isSnapToStart = dist < 28 || this.isShiftHeld;
    } else {
      this.isSnapToStart = false;
    }

    const previewCoord = this.isSnapToStart ? this.points[0] : currentCoord;

    if (isPanelDraw && this.activeRoofFaceConstraint?.kind === '3d_roof_face') {
      this.onRooftopDrawPreview?.({
        face: this.activeRoofFaceConstraint,
        points: this.points,
        previewCoord
      });
      this.clearDrawingSources();
      return;
    }
    this.onRooftopDrawPreview?.(null);

    // Render in-progress lines & polygon fill
    const lineCoords = [...this.points, previewCoord];
    const features = [
      {
        type: 'Feature',
        id: 1,
        properties: { type: 'stroke' },
        geometry: {
          type: 'LineString',
          coordinates: lineCoords
        }
      }
    ];

    if (this.points.length >= 2) {
      const polyCoords = [...this.points, previewCoord, this.points[0]];
      features.unshift({
        type: 'Feature',
        id: 2,
        properties: { type: 'fill' },
        geometry: {
          type: 'Polygon',
          coordinates: [polyCoords]
        }
      });
    }

    if (this.drawMode === 'override-polygon') {
      const ovType = this.overrideDrawType || 'to_geology';
      const ovFeatures = [
        {
          type: 'Feature',
          id: 1,
          properties: { overrideType: ovType },
          geometry: { type: 'LineString', coordinates: lineCoords }
        },
        ...this.points.map((pt, idx) => ({
          type: 'Feature',
          id: idx + 10,
          properties: {
            overrideType: ovType,
            snapped: idx === 0 && this.isSnapToStart
          },
          geometry: { type: 'Point', coordinates: pt }
        }))
      ];
      if (this.points.length >= 2) {
        const polyCoords = [...this.points, previewCoord, this.points[0]];
        ovFeatures.unshift({
          type: 'Feature',
          id: 2,
          properties: { overrideType: ovType },
          geometry: { type: 'Polygon', coordinates: [polyCoords] }
        });
      }
      const previewSrc = typeof this.map.getSource === 'function'
        ? this.map.getSource('draw-override-preview-source')
        : null;
      if (previewSrc) {
        previewSrc.setData({ type: 'FeatureCollection', features: ovFeatures });
      }
    } else {
      const boxSource = this.map.getSource('draw-box-source');
      if (boxSource) {
        const existingFeatures = (this.appendOnDrawFinish && this.currentPolygons.length > 0)
          ? this.currentPolygons.map((poly, idx) => {
              const f = polygonToGeoJSON(poly);
              f.id = 100 + idx;
              return f;
            })
          : [];
        boxSource.setData({
          type: 'FeatureCollection',
          features: [...existingFeatures, ...features]
        });
      }

      // Render handle dots at placed points, highlighting start point
      const handleSource = this.map.getSource('draw-handles-source');
      if (handleSource) {
        const handleFeatures = this.points.map((pt, idx) => ({
          type: 'Feature',
          id: idx + 1,
          properties: {
            vertexIndex: idx,
            isStart: idx === 0,
            cursor: 'pointer'
          },
          geometry: {
            type: 'Point',
            coordinates: pt
          }
        }));

        handleSource.setData({
          type: 'FeatureCollection',
          features: handleFeatures
        });

        // Highlight snapped start point
        this.map.setFeatureState(
          { source: 'draw-handles-source', id: 1 },
          { snapped: this.isSnapToStart }
        );
      }
    }

    // Update floating tooltip
    if (clientX !== null && clientY !== null) {
      if (this.isSnapToStart) {
        this.showTooltip(
          clientX,
          clientY,
          `<span style="color:#38bdf8; font-weight:600;">⚡ Snap to Start</span> · Click to close shape (or Enter)`
        );
      } else {
        const tempPoly = [...this.points, previewCoord];
        const dims = computePolygonDimensions(tempPoly);
        const areaStr = dims.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 });
        const maxDrawArea = (this.drawMode === 'override-polygon' && this.overrideDrawType === 'shadow_region')
          ? MAX_SHADOW_REGION_AREA_M2
          : MAX_PATCH_AREA_M2;
        const isClamped = dims.areaM2 > maxDrawArea;
        let hint;
        if (this.points.length < 3) {
          hint = `Click to place point ${this.points.length + 1} (min 3) • Esc to cancel`;
        } else {
          hint = `<strong>${this.points.length} points</strong> · ${areaStr} m² · Hold Shift or click #1 to close · Enter to finish`;
        }
        this.showTooltip(clientX, clientY, hint, isClamped);
      }
    }
  }

  finalizePolygon(points) {
    if (!points || points.length < 3) return;

    let finalPoints = [...points];
    // Ensure closed
    if (
      finalPoints[0][0] !== finalPoints[finalPoints.length - 1][0] ||
      finalPoints[0][1] !== finalPoints[finalPoints.length - 1][1]
    ) {
      finalPoints.push([finalPoints[0][0], finalPoints[0][1]]);
    }

    let dims = computePolygonDimensions(finalPoints);
    let isClamped = false;
    const maxAllowedArea = (this.drawMode === 'override-polygon' && this.overrideDrawType === 'shadow_region')
      ? MAX_SHADOW_REGION_AREA_M2
      : (this.drawMode !== 'override-polygon' && this.appendOnDrawFinish)
        ? Math.max(25, this.getRemainingAreaM2(-1))
        : MAX_PATCH_AREA_M2;
    if (dims.areaM2 > maxAllowedArea) {
      const clamped = clampPolygonToMaxArea(finalPoints, maxAllowedArea);
      finalPoints = clamped.coordinates;
      dims = computePolygonDimensions(finalPoints);
      isClamped = true;
    }

    if (this.drawMode === 'override-polygon') {
      const type = this.overrideDrawType;
      const cb = this.overrideDrawCallback;
      this.stopDrawing();
      if (this.currentPolygon) {
        this.renderFinalShape(this.currentPolygon, false);
        this.updateHandles(this.currentPolygon, false);
      } else {
        const boxSrc = this.map.getSource('draw-box-source');
        if (boxSrc) boxSrc.setData({ type: 'FeatureCollection', features: [] });
        const handleSrc = this.map.getSource('draw-handles-source');
        if (handleSrc) handleSrc.setData({ type: 'FeatureCollection', features: [] });
      }
      if (cb) {
        cb({
          id: `ov_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type,
          polygon: finalPoints,
          bbox: dims.bbox
        });
      }
      return;
    }

    if (this.appendOnDrawFinish && this.currentPolygons.length > 0) {
      this.currentPolygons = [...this.currentPolygons, finalPoints];
      this.activePolygonIndex = this.currentPolygons.length - 1;
    } else {
      if (!this.preserveContextOnDrawFinish) {
        this.clearContext(false);
      }
      this.currentPolygons = [finalPoints];
      this.activePolygonIndex = 0;
    }
    this.appendOnDrawFinish = false;
    this.preserveContextOnDrawFinish = false;
    this.currentPolygon = finalPoints;
    const summaryDims = this._computePolygonsSummary(this.currentPolygons);
    this.currentBbox = summaryDims ? summaryDims.bbox : dims.bbox;

    this.renderFinalShape(finalPoints, isClamped);
    this.updateHandles(finalPoints, isClamped);
    this.stopDrawing();
    this.notifyState();
    this.notifySelection();
    if (this.currentPolygons.length > 1) {
      this.onPanelPolygonCommitted?.(this.activePolygonIndex);
    }
  }

  getUniqueVertexCount() {
    const poly = this._getActiveEditPolygon();
    if (!poly || !Array.isArray(poly)) return 0;
    const n = poly.length;
    if (
      n > 3 &&
      poly[0][0] === poly[n - 1][0] &&
      poly[0][1] === poly[n - 1][1]
    ) {
      return n - 1;
    }
    return n;
  }

  deletePolygonVertex(index) {
    const isOv = this.activeEditTarget === 'override' && Boolean(this._getEditingOverridePolygon());
    const isCtx = !isOv && this.activeEditTarget === 'context' && Boolean(this.currentContextPolygon);
    const poly = isOv ? this._getEditingOverridePolygon() : (isCtx ? this.currentContextPolygon : this.currentPolygon);
    if (!poly) return;

    let pts = openPolygonRing(poly);

    if (pts.length <= 3) {
      if (this.lastMousePoint) {
        this.showTooltip(
          this.lastMousePoint.x,
          this.lastMousePoint.y,
          '<span style="color:#f87171;">Cannot delete point: shape requires at least 3 points</span>'
        );
        setTimeout(() => this.hideTooltip(), 1800);
      }
      return;
    }

    if (index < 0 || index >= pts.length) return;

    // Delete vertex and close ring connecting adjacent points
    pts.splice(index, 1);
    const closedPts = [...pts, [pts[0][0], pts[0][1]]];

    const areaLimit = isOv
      ? MAX_PATCH_AREA_M2
      : isCtx
        ? MAX_CONTEXT_AREA_M2 * 0.998
        : Math.max(25, this.getRemainingAreaM2(this.activePolygonIndex));
    let dims = computePolygonDimensions(closedPts);
    let isClamped = dims.areaM2 > areaLimit;
    let finalPts = closedPts;
    if (isClamped) {
      const clamped = clampPolygonToMaxArea(closedPts, areaLimit);
      finalPts = clamped.coordinates;
      dims = computePolygonDimensions(finalPts);
    }

    if (isOv) {
      const ov = this._getEditingOverride();
      if (!ov) return;
      if (typeof this.onValidateOverridePolygonEdit === 'function') {
        const validation = this.onValidateOverridePolygonEdit(ov.id, finalPts, ov.type);
        if (validation && validation.valid === false) {
          if (this.lastMousePoint) {
            this.showTooltip(this.lastMousePoint.x, this.lastMousePoint.y, validation.message || 'Invalid shape', true);
            setTimeout(() => this.hideTooltip(), 2200);
          }
          return;
        }
      }
      ov.polygon = finalPts;
      ov.bbox = dims.bbox;
      this.clearMidpoint();
      this.renderOverrideCircles();
      this.renderOverlapHighlight();
      this.updateHandles(finalPts, isClamped);
      this.setHandlesVisible(true);
      this.hideTooltip();
      this.onOverridePolygonEdited?.(ov.id, finalPts, dims.bbox);
      return;
    }

    if (isCtx) {
      const innerBbox = this.currentBbox || (this.currentPolygon ? computePolygonDimensions(this.currentPolygon).bbox : null);
      if (innerBbox && !this._polygonEnclosesBbox(finalPts, innerBbox)) {
        return;
      }
      this.currentContextPolygon = finalPts;
      this.currentContextBbox = dims.bbox;
      this.clearMidpoint();
      this.renderContextShape();
      this.updateHandles(finalPts, isClamped);
      this.hideTooltip();
      this.notifyState();
      this.notifySelection();
      return;
    }

    this.currentPolygon = finalPts;
    if (this.currentPolygons.length > 0) {
      this.currentPolygons = this.currentPolygons.map((p, i) => (i === this.activePolygonIndex ? finalPts : p));
    } else {
      this.currentPolygons = [finalPts];
      this.activePolygonIndex = 0;
    }
    const summaryDims = this._computePolygonsSummary(this.currentPolygons);
    this.currentBbox = summaryDims ? summaryDims.bbox : dims.bbox;

    this.clearMidpoint();
    this.renderFinalShape(finalPts, isClamped);
    this.updateHandles(finalPts, isClamped);
    this.hideTooltip();
    this.notifyState();
    this.notifySelection();
    if (this.currentPolygons.length > 1) {
      this.onPanelPolygonCommitted?.(this.activePolygonIndex);
    }
  }

  insertVertexAndStartDrag(segmentIndex, initialCoords) {
    const isOv = this.activeEditTarget === 'override' && Boolean(this._getEditingOverridePolygon());
    const isCtx = !isOv && this.activeEditTarget === 'context' && Boolean(this.currentContextPolygon);
    const poly = isOv ? this._getEditingOverridePolygon() : (isCtx ? this.currentContextPolygon : this.currentPolygon);
    if ((!isOv && !isCtx && this.shapeType !== 'polygon') || !poly) return;

    let pts = openPolygonRing(poly);

    if (segmentIndex < 0 || segmentIndex >= pts.length) return;

    if (isOv) {
      this._editingOverrideSnapshot = poly.map((p) => [...p]);
    }
    const newIdx = segmentIndex + 1;
    pts.splice(newIdx, 0, [initialCoords[0], initialCoords[1]]);

    const closedPts = [...pts, [pts[0][0], pts[0][1]]];
    this.clearMidpoint();
    if (isOv) {
      const ov = this._getEditingOverride();
      if (!ov) return;
      ov.polygon = closedPts;
      this.renderOverrideCircles();
      this.renderOverlapHighlight();
      this.updateHandles(closedPts, false);
    } else if (isCtx) {
      this.currentContextPolygon = closedPts;
      this.renderContextShape();
      this.updateHandles(closedPts, false);
    } else {
      this.currentPolygon = closedPts;
      if (this.currentPolygons.length > 0) {
        this.currentPolygons = this.currentPolygons.map((p, i) => (i === this.activePolygonIndex ? closedPts : p));
      } else {
        this.currentPolygons = [closedPts];
        this.activePolygonIndex = 0;
      }
      this.renderFinalShape(closedPts, false);
      this.updateHandles(closedPts, false);
    }

    // Immediately start dragging this new vertex
    this.startVertexDrag(newIdx, null, 'grabbing');
  }

  findClosestSegment(screenPoint) {
    const poly = this._getActiveEditPolygon();
    if (!poly || poly.length < 3 || !screenPoint) return null;

    let pts = openPolygonRing(poly);

    const n = pts.length;
    let minDistance = Infinity;
    let bestSegmentIndex = -1;
    let bestMidpoint = null;

    for (let i = 0; i < n; i++) {
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];

      const s1 = this.map.project(p1);
      const s2 = this.map.project(p2);

      const dx = s2.x - s1.x;
      const dy = s2.y - s1.y;
      const lenSq = dx * dx + dy * dy;

      if (lenSq < 1e-4) continue;

      const t = Math.max(0, Math.min(1, ((screenPoint.x - s1.x) * dx + (screenPoint.y - s1.y) * dy) / lenSq));
      const projX = s1.x + t * dx;
      const projY = s1.y + t * dy;

      const dist = Math.hypot(screenPoint.x - projX, screenPoint.y - projY);
      if (dist < minDistance) {
        minDistance = dist;
        bestSegmentIndex = i;
        bestMidpoint = [
          (p1[0] + p2[0]) / 2.0,
          (p1[1] + p2[1]) / 2.0
        ];
      }
    }

    if (bestSegmentIndex >= 0) {
      return {
        segmentIndex: bestSegmentIndex,
        distancePx: minDistance,
        midpoint: bestMidpoint
      };
    }
    return null;
  }

  showMidpoint(segmentIndex, midpointCoords) {
    if (
      this.activeMidpoint &&
      this.activeMidpoint.segmentIndex === segmentIndex &&
      this.activeMidpoint.coordinates[0] === midpointCoords[0] &&
      this.activeMidpoint.coordinates[1] === midpointCoords[1]
    ) {
      return;
    }
    const source = this.map.getSource('draw-midpoint-source');
    if (!source) return;

    this.activeMidpoint = { segmentIndex, coordinates: midpointCoords };
    source.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 1,
          properties: {
            segmentIndex,
            isMidpoint: true
          },
          geometry: {
            type: 'Point',
            coordinates: midpointCoords
          }
        }
      ]
    });
  }

  clearMidpoint() {
    if (!this.activeMidpoint) return;
    this.activeMidpoint = null;
    const source = this.map.getSource('draw-midpoint-source');
    if (source) {
      source.setData({
        type: 'FeatureCollection',
        features: []
      });
    }
  }

  startVertexDrag(vertexIndex, cornerId, cursor) {
    this.isResizing = true;
    this.setHandlesVisible(true);
    this.setFillVisible(this.activeEditTarget !== 'override');
    if (this.activeEditTarget === 'override' && !this._editingOverrideSnapshot) {
      const ovPoly = this._getEditingOverridePolygon();
      if (ovPoly) this._editingOverrideSnapshot = ovPoly.map((p) => [...p]);
    }
    this.activeVertexIndex = vertexIndex;
    this.activeCornerId = cornerId;
    this.map.dragPan.disable();
    this.map.getCanvas().style.cursor = cursor || 'grab';

    const onMove = (e) => {
      if (!this.isResizing) return;
      this.onVertexDrag(e.lngLat);
    };

    const onTouchMove = (e) => {
      if (!this.isResizing) return;
      if (e.lngLat) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        this.onVertexDrag(e.lngLat);
        return;
      }
      if (e.touches && e.touches.length === 1 && this.map.getCanvas) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        const touch = e.touches[0];
        const rect = this.map.getCanvas().getBoundingClientRect();
        const lngLat = this.map.unproject([touch.clientX - rect.left, touch.clientY - rect.top]);
        this.onVertexDrag(lngLat);
      }
    };

    const onUp = () => {
      this.map.off('mousemove', onMove);
      this.map.off('touchmove', onTouchMove);
      this.map.off('touchend', onUp);
      this.map.off('touchcancel', onUp);
      window.removeEventListener('mousemove', onWindowMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onUp);
      window.removeEventListener('touchcancel', onUp);
      window.removeEventListener('blur', onUp);

      if (this.isResizing) {
        this.isResizing = false;
        this.activeVertexIndex = null;
        this.activeCornerId = null;
        this.map.dragPan.enable();
        this.map.getCanvas().style.cursor = '';
        this.onVertexDragEnd();
      }
    };

    const onWindowMove = (e) => {
      if (!this.isResizing) return;
      const rect = this.map.getCanvas().getBoundingClientRect();
      if (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      ) {
        const pt = [e.clientX - rect.left, e.clientY - rect.top];
        const lngLat = this.map.unproject(pt);
        this.onVertexDrag(lngLat);
      }
    };

    this.map.on('mousemove', onMove);
    this.map.on('touchmove', onTouchMove);
    this.map.on('touchend', onUp);
    this.map.on('touchcancel', onUp);
    window.addEventListener('mousemove', onWindowMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onUp);
    window.addEventListener('touchcancel', onUp);
    window.addEventListener('blur', onUp);
  }

  onVertexDrag(newLngLat) {
    const newCoord = [newLngLat.lng, newLngLat.lat];

    if (this.activeEditTarget === 'override' && this.activeVertexIndex !== null) {
      const ov = this._getEditingOverride();
      if (!ov || !Array.isArray(ov.polygon) || ov.polygon.length < 3) return;
      const idx = this.activeVertexIndex;
      if (idx < 0 || idx >= ov.polygon.length) return;

      const pts = ov.polygon.map((p) => [...p]);
      pts[idx] = newCoord;
      if (idx === 0) pts[pts.length - 1] = newCoord;
      if (idx === pts.length - 1) pts[0] = newCoord;

      let dims = computePolygonDimensions(pts);
      let isClamped = dims.areaM2 > MAX_PATCH_AREA_M2;
      let finalPts = pts;
      if (isClamped) {
        const clamped = clampPolygonToMaxArea(pts, MAX_PATCH_AREA_M2);
        finalPts = clamped.coordinates;
        dims = computePolygonDimensions(finalPts);
      }

      ov.polygon = finalPts;
      ov.bbox = dims.bbox;
      this.renderOverrideCircles();
      this.renderOverlapHighlight();
      this.updateHandles(finalPts, isClamped);

      const dragLabel = ov.type === 'already_cleared' ? 'Already Cleared' : 'Clearing';
      let msg = `${dragLabel}: ${dims.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${isClamped ? ' (Max reached)' : ''}`;
      let isWarn = isClamped;
      if (typeof this.onValidateOverridePolygonEdit === 'function') {
        const validation = this.onValidateOverridePolygonEdit(ov.id, finalPts, ov.type);
        if (validation && validation.valid === false) {
          msg = validation.message || 'Cannot overlap restricted zone';
          isWarn = true;
        }
      }
      const screenPos = this.map.project(newLngLat);
      this.showTooltip(screenPos.x, screenPos.y, msg, isWarn);
      return;
    }

    if (this.activeEditTarget === 'context' && this.currentContextPolygon && this.activeVertexIndex !== null) {
      const idx = this.activeVertexIndex;
      if (idx < 0 || idx >= this.currentContextPolygon.length) return;
      const pts = this.currentContextPolygon.map((p) => [...p]);
      pts[idx] = newCoord;
      if (idx === 0) pts[pts.length - 1] = newCoord;
      if (idx === pts.length - 1) pts[0] = newCoord;

      const ctxLimit = MAX_CONTEXT_AREA_M2 * 0.998;
      let dims = computePolygonDimensions(pts);
      let isClamped = dims.areaM2 > ctxLimit;
      let finalPts = pts;
      if (isClamped) {
        const clamped = clampPolygonToMaxArea(pts, ctxLimit);
        finalPts = clamped.coordinates;
        dims = computePolygonDimensions(finalPts);
      }

      const innerBbox = this.currentBbox || (this.currentPolygon ? computePolygonDimensions(this.currentPolygon).bbox : null);
      if (innerBbox && !this._polygonEnclosesBbox(finalPts, innerBbox)) {
        const screenPos = this.map.project(newLngLat);
        this.showTooltip(screenPos.x, screenPos.y, 'Shadow Box must enclose solar area', true);
        return;
      }

      this.currentContextPolygon = finalPts;
      this.currentContextBbox = dims.bbox;
      this.renderContextShape();
      this.updateHandles(finalPts, isClamped);

      const msg = `Shadow Box: ${dims.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${isClamped ? ` (Max ${MAX_CONTEXT_AREA_M2.toLocaleString('en-US')} m² reached)` : ''}`;
      const screenPos = this.map.project(newLngLat);
      this.showTooltip(screenPos.x, screenPos.y, msg, isClamped);
      return;
    }

    if (this.currentPolygon) {
      const idx = this.activeVertexIndex;
      if (idx === null || idx === undefined || idx < 0 || idx >= this.currentPolygon.length) return;

      const pts = [...this.currentPolygon];
      pts[idx] = newCoord;
      // If start or end point moved, keep closed ring synchronized
      if (idx === 0) pts[pts.length - 1] = newCoord;
      if (idx === pts.length - 1) pts[0] = newCoord;

      const maxAllowed = Math.max(25, this.getRemainingAreaM2(this.activePolygonIndex));
      let dims = computePolygonDimensions(pts);
      let isClamped = dims.areaM2 > maxAllowed;
      let finalPts = pts;
      if (isClamped) {
        const clamped = clampPolygonToMaxArea(pts, maxAllowed);
        finalPts = clamped.coordinates;
        dims = computePolygonDimensions(finalPts);
      }

      this.currentPolygon = finalPts;
      if (this.currentPolygons.length > 0) {
        this.currentPolygons = this.currentPolygons.map((p, i) => (i === this.activePolygonIndex ? finalPts : p));
      } else {
        this.currentPolygons = [finalPts];
        this.activePolygonIndex = 0;
      }
      const summaryDims = this._computePolygonsSummary(this.currentPolygons);
      this.currentBbox = summaryDims ? summaryDims.bbox : dims.bbox;

      this.renderFinalShape(finalPts, isClamped);
      this.updateHandles(finalPts, isClamped);

      const totalArea = summaryDims ? summaryDims.areaM2 : dims.areaM2;
      const msg = `Reshape: ${totalArea.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${isClamped ? ' (Max 100,000 m² reached)' : ''}`;
      const screenPos = this.map.project(newLngLat);
      this.showTooltip(screenPos.x, screenPos.y, msg, isClamped);
      return;
    }

    if (this.currentBbox) {
      // Legacy rectangle corner drag
      const cornerId = this.activeCornerId;
      const minLon = Math.min(this.currentBbox[0], this.currentBbox[2]);
      const maxLon = Math.max(this.currentBbox[0], this.currentBbox[2]);
      const minLat = Math.min(this.currentBbox[1], this.currentBbox[3]);
      const maxLat = Math.max(this.currentBbox[1], this.currentBbox[3]);

      let anchorLng = (cornerId === 'nw' || cornerId === 'sw') ? maxLon : minLon;
      let anchorLat = (cornerId === 'nw' || cornerId === 'ne') ? minLat : maxLat;

      const clamped = clampBboxToMaxArea(anchorLng, anchorLat, newLngLat.lng, newLngLat.lat, MAX_PATCH_AREA_M2);
      const newBbox = [
        Math.min(anchorLng, clamped.curLon),
        Math.min(anchorLat, clamped.curLat),
        Math.max(anchorLng, clamped.curLon),
        Math.max(anchorLat, clamped.curLat)
      ];

      this.currentBbox = newBbox;
      this.renderFinalBbox(newBbox, clamped.isClamped);
      this.updateHandles(newBbox, clamped.isClamped);

      const dims = computeBboxDimensions(...newBbox);
      const msg = `Resize: ${dims.widthM.toFixed(0)}m × ${dims.heightM.toFixed(0)}m · ${dims.areaM2.toLocaleString('en-US', { maximumFractionDigits: 0 })} m²${clamped.isClamped ? ' (Max 100,000 m² reached)' : ''}`;
      const screenPos = this.map.project(newLngLat);
      this.showTooltip(screenPos.x, screenPos.y, msg, clamped.isClamped);
    }
  }

  onVertexDragEnd() {
    this.isResizing = false;
    this.activeVertexIndex = null;
    this.activeCornerId = null;
    this.hideTooltip();
    if (this.activeEditTarget === 'override') {
      const ov = this._getEditingOverride();
      const snap = this._editingOverrideSnapshot;
      this._editingOverrideSnapshot = null;
      if (ov && Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
        let invalidMsg = null;
        if (typeof this.onValidateOverridePolygonEdit === 'function') {
          const validation = this.onValidateOverridePolygonEdit(ov.id, ov.polygon, ov.type);
          if (validation && validation.valid === false) {
            invalidMsg = validation.message || 'Cannot overlap restricted zone';
          }
        }
        if (invalidMsg && Array.isArray(snap) && snap.length >= 3) {
          ov.polygon = snap;
          ov.bbox = computePolygonDimensions(snap)?.bbox || ov.bbox;
          this.renderOverrideCircles();
          this.renderOverlapHighlight();
          this.updateHandles(snap, false);
          this.setHandlesVisible(true);
          this.onOverridePolygonEdited?.(ov.id, snap, ov.bbox, { reverted: true, reason: invalidMsg });
          return;
        }
        const dims = computePolygonDimensions(ov.polygon);
        ov.bbox = dims?.bbox || ov.bbox;
        this.updateHandles(ov.polygon, false);
        this.setHandlesVisible(true);
        this.onOverridePolygonEdited?.(ov.id, ov.polygon, ov.bbox);
      }
      return;
    }
    this.updateHandlesHoverVisibility(this.lastMousePoint);
    this.notifyState();
    this.notifySelection();
    if (this.activeEditTarget !== 'context' && this.currentPolygons.length > 1) {
      this.onPanelPolygonCommitted?.(this.activePolygonIndex);
    }
  }

  renderFinalShape(coordinates, isClamped = false) {
    const source = this.map.getSource('draw-box-source');
    if (!source) return;

    const polys = (this.currentPolygons && this.currentPolygons.length > 1)
      ? this.currentPolygons
      : [coordinates];
    const roofFaces3D = extractBuildingRoofFaces(this.overrideCircles).filter((f) => f.kind === '3d_roof_face');
    const isOn3DRoof = (poly) => {
      if (roofFaces3D.length === 0 || !Array.isArray(poly) || poly.length < 3) return false;
      let cx = 0;
      let cy = 0;
      for (const pt of poly) {
        cx += pt[0];
        cy += pt[1];
      }
      cx /= poly.length;
      cy /= poly.length;
      return Boolean(findRoofFaceAtPoint([cx, cy], roofFaces3D));
    };
    const features = polys
      .map((p, idx) => ({ p, idx }))
      .filter(({ p, idx }) => Array.isArray(p) && p.length >= 3 && !(this.hiddenPanelIndices && this.hiddenPanelIndices.has(idx)) && !isOn3DRoof(p))
      .map(({ p, idx }) => {
        const f = polygonToGeoJSON(p);
        f.id = idx + 1;
        return f;
      });

    source.setData({
      type: 'FeatureCollection',
      features
    });

    const activeId = (this.currentPolygons && this.currentPolygons.length > 1)
      ? (this.activePolygonIndex + 1)
      : 1;
    this.map.setFeatureState(
      { source: 'draw-box-source', id: activeId },
      { clamped: isClamped }
    );
  }

  renderFinalBbox(bbox, isClamped = false) {
    const source = this.map.getSource('draw-box-source');
    if (!source) return;

    const feature = bboxToGeoJSON(...bbox);
    feature.id = 1;

    source.setData({
      type: 'FeatureCollection',
      features: [feature]
    });

    this.map.setFeatureState(
      { source: 'draw-box-source', id: 1 },
      { clamped: isClamped }
    );
  }

  updateBox(bbox, isClamped = false) {
    this.renderFinalBbox(bbox, isClamped);
  }

  setBox(bbox, notify = true) {
    let targetBbox = bbox;
    let dims = computeBboxDimensions(...bbox);
    if (dims.areaM2 > MAX_PATCH_AREA_M2) {
      const [w, s, e, n] = bbox;
      const clamped = clampBboxToMaxArea(w, s, e, n, MAX_PATCH_AREA_M2);
      targetBbox = [w, s, clamped.curLon, clamped.curLat];
      dims = computeBboxDimensions(...targetBbox);
    }
    this.currentBbox = targetBbox;
    this.isClamped = targetBbox !== bbox;
    this.shapeType = 'polygon';
    const [w, s, e, n] = targetBbox;
    this.currentPolygon = [
      [w, n],
      [e, n],
      [e, s],
      [w, s],
      [w, n]
    ];
    this.currentPolygons = [this.currentPolygon];
    this.activePolygonIndex = 0;
    this.renderFinalShape(this.currentPolygon, this.isClamped);
    this.createHandles();
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  setPolygon(points, shapeType = null, notify = true) {
    if (!points || points.length < 3) return;

    let finalPoints = [...points];
    if (
      finalPoints[0][0] !== finalPoints[finalPoints.length - 1][0] ||
      finalPoints[0][1] !== finalPoints[finalPoints.length - 1][1]
    ) {
      finalPoints.push([finalPoints[0][0], finalPoints[0][1]]);
    }

    let dims = computePolygonDimensions(finalPoints);
    let isClamped = false;
    if (dims.areaM2 > MAX_PATCH_AREA_M2) {
      const clamped = clampPolygonToMaxArea(finalPoints, MAX_PATCH_AREA_M2);
      finalPoints = clamped.coordinates;
      dims = computePolygonDimensions(finalPoints);
      isClamped = true;
    }

    this.shapeType = 'polygon';
    this.currentPolygon = finalPoints;
    this.currentPolygons = [finalPoints];
    this.activePolygonIndex = 0;
    this.currentBbox = dims.bbox;
    this.isClamped = isClamped;

    this.renderFinalShape(finalPoints, isClamped);
    this.createHandles();
    this.notifyState();

    if (notify) {
      this.notifySelection();
    }
  }

  setPolygons(polygonsList, notify = true) {
    const valid = Array.isArray(polygonsList)
      ? polygonsList.filter((p) => Array.isArray(p) && p.length >= 3)
      : [];
    if (valid.length === 0) {
      this.clearSelection();
      return;
    }
    if (valid.length === 1) {
      this.setPolygon(valid[0], 'polygon', notify);
      return;
    }

    let remaining = MAX_PATCH_AREA_M2;
    const normalizedList = [];
    for (const ring of valid) {
      if (remaining < 25) break;
      let pts = ring.map((pt) => [pt[0], pt[1]]);
      if (pts[0][0] !== pts[pts.length - 1][0] || pts[0][1] !== pts[pts.length - 1][1]) {
        pts.push([pts[0][0], pts[0][1]]);
      }
      let dims = computePolygonDimensions(pts);
      if (dims.areaM2 > remaining) {
        pts = clampPolygonToMaxArea(pts, remaining).coordinates;
        dims = computePolygonDimensions(pts);
      }
      remaining = Math.max(0, remaining - dims.areaM2);
      normalizedList.push(pts);
    }

    if (normalizedList.length === 0) {
      this.clearSelection();
      return;
    }

    this.shapeType = 'polygon';
    this.currentPolygons = normalizedList;
    this.activePolygonIndex = 0;
    this.currentPolygon = normalizedList[0];
    const summaryDims = this._computePolygonsSummary(normalizedList);
    this.currentBbox = summaryDims ? summaryDims.bbox : computePolygonDimensions(normalizedList[0]).bbox;
    this.isClamped = false;

    this.renderFinalShape(this.currentPolygon, false);
    this.createHandles();
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  removePolygonAt(index, notify = true) {
    const list = this._getActivePolygonsList();
    if (index < 0 || index >= list.length) return;
    const nextList = list.filter((_, i) => i !== index);
    if (nextList.length === 0) {
      if (this.isMoveMode && !this.moveContextOnly) {
        this.stopMoveMode();
      }
      this.clearBox();
      this.notifyState();
      if (notify) {
        this.notifySelection();
      }
      return;
    }
    this.currentPolygons = nextList;
    this.activePolygonIndex = Math.min(this.activePolygonIndex, nextList.length - 1);
    this.currentPolygon = nextList[this.activePolygonIndex];
    const summaryDims = this._computePolygonsSummary(nextList);
    this.currentBbox = summaryDims ? summaryDims.bbox : computePolygonDimensions(this.currentPolygon).bbox;
    this.renderFinalShape(this.currentPolygon, false);
    this.createHandles();
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  setSelection({ bbox, polygon, polygons = null, contextBbox = null, contextPolygon = null, shapeType = null }) {
    const hasCtx = (contextPolygon && Array.isArray(contextPolygon) && contextPolygon.length >= 3) ||
      (contextBbox && Array.isArray(contextBbox) && contextBbox.length === 4);
    if (polygons && Array.isArray(polygons) && polygons.some((p) => Array.isArray(p) && p.length >= 3)) {
      this.setPolygons(polygons, false);
    } else if (polygon && Array.isArray(polygon) && polygon.length >= 3) {
      this.setPolygon(polygon, shapeType, false);
    } else if (bbox && Array.isArray(bbox) && bbox.length === 4) {
      this.setBox(bbox, false);
    } else if (hasCtx) {
      this.clearBox();
    } else {
      this.clearSelection();
      return;
    }

    if (contextPolygon && Array.isArray(contextPolygon) && contextPolygon.length >= 3) {
      this.setContextPolygon(contextPolygon, false);
    } else if (contextBbox && Array.isArray(contextBbox) && contextBbox.length === 4) {
      this.setContextBox(contextBbox, false);
    } else {
      this.clearContext(false);
    }
    this.notifySelection();
  }

  _polygonEnclosesBbox(poly, bbox) {
    if (!poly || poly.length < 3 || !bbox || bbox.length !== 4) return false;
    const [w, s, e, n] = bbox;
    const corners = [
      [w, s],
      [e, s],
      [e, n],
      [w, n]
    ];
    const pointOnOrInPoly = (pt) => {
      const [x, y] = pt;
      const eps = 1e-7;
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        // Treat points lying within epsilon of an edge segment as enclosed
        const dx = xj - xi;
        const dy = yj - yi;
        const lenSq = dx * dx + dy * dy;
        if (lenSq > 0) {
          const t = Math.max(0, Math.min(1, ((x - xi) * dx + (y - yi) * dy) / lenSq));
          const distSq = (x - (xi + t * dx)) ** 2 + (y - (yi + t * dy)) ** 2;
          if (distSq <= eps * eps) return true;
        }
        const intersect = ((yi > y) !== (yj > y)) &&
          (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi);
        if (intersect) inside = !inside;
      }
      return inside;
    };
    return corners.every(pointOnOrInPoly);
  }

  setContextPolygon(points, notify = true) {
    if (!points || points.length < 3) return;

    let finalPoints = points.map((pt) => [pt[0], pt[1]]);
    if (
      finalPoints[0][0] !== finalPoints[finalPoints.length - 1][0] ||
      finalPoints[0][1] !== finalPoints[finalPoints.length - 1][1]
    ) {
      finalPoints.push([finalPoints[0][0], finalPoints[0][1]]);
    }

    let dims = computePolygonDimensions(finalPoints);
    if (dims.areaM2 > MAX_CONTEXT_AREA_M2) {
      const clamped = clampPolygonToMaxArea(finalPoints, MAX_CONTEXT_AREA_M2);
      finalPoints = clamped.coordinates;
      dims = computePolygonDimensions(finalPoints);
    }

    const innerBbox = this.currentBbox || (this.currentPolygon ? computePolygonDimensions(this.currentPolygon).bbox : null);
    if (innerBbox && !this._polygonEnclosesBbox(finalPoints, innerBbox)) {
      this.setContextBox(dims.bbox, notify);
      return;
    }

    this.currentContextPolygon = finalPoints;
    this.currentContextBbox = dims.bbox;

    this.renderContextShape();
    if (this.activeEditTarget === 'context') {
      this.createHandles();
    }
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  setContextBox(bbox, notify = true) {
    if (!bbox || bbox.length !== 4) return;

    // Enclosure & area invariant: clamp context envelope symmetrically to MAX_PATCH_AREA_M2 without clipping innerBbox
    const innerBbox = this.currentBbox || (this.currentPolygon ? computePolygonDimensions(this.currentPolygon).bbox : null);
    this.currentContextBbox = clampContextBboxToMaxArea(bbox, innerBbox);
    const [w, s, e, n] = this.currentContextBbox;
    this.currentContextPolygon = [
      [w, n],
      [e, n],
      [e, s],
      [w, s],
      [w, n]
    ];

    this.renderContextShape();
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  clearContext(notify = true) {
    this.currentContextBbox = null;
    this.currentContextPolygon = null;
    this.isEditingContext = false;
    const ctxSource = this.map.getSource('draw-context-source');
    if (ctxSource) {
      ctxSource.setData({
        type: 'FeatureCollection',
        features: []
      });
    }
    this.notifyState();
    if (notify) {
      this.notifySelection();
    }
  }

  addDefaultContext(marginMeters = 50.0) {
    const innerBbox = this.currentBbox || (this.currentPolygon ? computePolygonDimensions(this.currentPolygon).bbox : null);
    if (!innerBbox) return;

    const [w, s, e, n] = innerBbox;
    const midLat = (s + n) / 2.0;
    const deltaLat = marginMeters / METERS_PER_DEG_LAT;
    const deltaLon = marginMeters / metersPerDegLon(midLat);

    this.setContextBox([
      w - deltaLon,
      s - deltaLat,
      e + deltaLon,
      n + deltaLat
    ]);
  }

  renderContextShape() {
    const source = this.map.getSource('draw-context-source');
    if (!source || !this.currentContextPolygon) return;

    const feature = polygonToGeoJSON(this.currentContextPolygon);
    feature.id = 2;
    source.setData({
      type: 'FeatureCollection',
      features: [feature]
    });
  }

  notifySelection() {
    const dims = this._computePolygonsSummary();
    const polys = this._getActivePolygonsList();

    this.onSelectionComplete({
      bbox: this.currentBbox,
      polygon: this.currentPolygon,
      polygons: polys.length > 0 ? polys : null,
      contextBbox: this.currentContextBbox,
      contextPolygon: this.currentContextPolygon,
      dimensions: dims,
      shapeType: this.shapeType,
      isRectangle: this.shapeType === 'rectangle',
      isPolygon: this.shapeType === 'polygon'
    });
  }

  clearSelection() {
    if (this.isMoveMode || this.isMovingShape) {
      this.stopMoveMode();
    }
    this.clearBox();
    this.clearContext(false);
    this.notifyState();
    this.onSelectionComplete({
      bbox: null,
      polygon: null,
      polygons: null,
      contextBbox: null,
      dimensions: null,
      shapeType: null
    });
  }

  startMoveMode({ contextOnly = false, panelsOnly = false } = {}) {
    if (contextOnly) {
      if (!this.currentContextPolygon && !this.currentContextBbox) return false;
    } else if (!this.currentPolygon && !this.currentBbox) {
      return false;
    }
    if (this.isDrawingActive) {
      this.cancelDrawing();
    }
    this.clearMidpoint();
    this.isMoveMode = true;
    this.moveContextOnly = Boolean(contextOnly);
    this.movePanelsOnly = Boolean(panelsOnly && !contextOnly);
    this.map.dragPan.disable();
    this.map.getCanvas().style.cursor = 'grab';
    this.onMoveModeChange?.(true, { contextOnly: this.moveContextOnly, panelsOnly: this.movePanelsOnly });
    return true;
  }

  stopMoveMode() {
    if (this.isMovingShape) {
      this._cancelShapeMove();
    }
    const wasActive = this.isMoveMode;
    const wasContextOnly = Boolean(this.moveContextOnly);
    const wasPanelsOnly = Boolean(this.movePanelsOnly);
    this.isMoveMode = false;
    this.moveContextOnly = false;
    this.movePanelsOnly = false;
    this.moveClickSticky = false;
    this.map.dragPan.enable();
    this.map.getCanvas().style.cursor = '';
    this.hideTooltip();
    if (wasActive) {
      this.onMoveModeChange?.(false, { contextOnly: wasContextOnly, panelsOnly: wasPanelsOnly });
    }
  }

  toggleMoveMode() {
    if (this.isMoveMode && !this.moveContextOnly && !this.movePanelsOnly) {
      this.stopMoveMode();
      return false;
    }
    if (this.isMoveMode) this.stopMoveMode();
    return this.startMoveMode({ contextOnly: false, panelsOnly: false });
  }

  togglePanelsMoveMode() {
    if (this.isMoveMode && this.movePanelsOnly) {
      this.stopMoveMode();
      return false;
    }
    if (this.isMoveMode) this.stopMoveMode();
    return this.startMoveMode({ contextOnly: false, panelsOnly: true });
  }

  toggleContextMoveMode() {
    if (this.isMoveMode && this.moveContextOnly) {
      this.stopMoveMode();
      return false;
    }
    if (this.isMoveMode) this.stopMoveMode();
    return this.startMoveMode({ contextOnly: true, panelsOnly: false });
  }

  _isPointInRing(x, y, poly) {
    if (!poly || poly.length < 3) return false;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i];
      const [xj, yj] = poly[j];
      const intersect = ((yi > y) !== (yj > y)) &&
        (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  _findPolygonIndexAtLngLat(lngLat) {
    if (!lngLat) return -1;
    const x = lngLat.lng;
    const y = lngLat.lat;
    const polys = this._getActivePolygonsList();
    for (let k = 0; k < polys.length; k++) {
      if (this._isPointInRing(x, y, polys[k])) return k;
    }
    return -1;
  }

  _isPointInMoveTarget(lngLat) {
    if (!lngLat) return false;
    if (this.moveContextOnly) {
      if (this.currentContextPolygon && this._isPointInRing(lngLat.lng, lngLat.lat, this.currentContextPolygon)) {
        return true;
      }
      if (this.currentContextBbox && this.currentContextBbox.length === 4) {
        const [w, s, e, n] = this.currentContextBbox;
        return lngLat.lng >= w && lngLat.lng <= e && lngLat.lat >= s && lngLat.lat <= n;
      }
      return false;
    }
    if (this._findPolygonIndexAtLngLat(lngLat) !== -1) return true;
    if (!this.currentPolygon && this.currentBbox && this.currentBbox.length === 4) {
      const [w, s, e, n] = this.currentBbox;
      return lngLat.lng >= w && lngLat.lng <= e && lngLat.lat >= s && lngLat.lat <= n;
    }
    return false;
  }

  _beginShapeMove(lngLat, point, { viaTouch = false, viaShortcut = false } = {}) {
    const targetIdx = this._findPolygonIndexAtLngLat(lngLat);
    if (targetIdx >= 0 && this.currentPolygons.length > 0) {
      this.activePolygonIndex = targetIdx;
      this.currentPolygon = this.currentPolygons[targetIdx];
    }
    this.isMovingShape = true;
    this.moveClickSticky = false;
    this.moveViaTouch = viaTouch;
    this.moveViaShortcut = viaShortcut;
    this.moveHasDragged = false;
    this.moveStartLngLat = lngLat;
    this.moveDownPoint = point;
    this.moveTargetIndex = targetIdx >= 0 ? targetIdx : this.activePolygonIndex;
    this.moveOrigSnapshot = {
      polygon: this.currentPolygon ? this.currentPolygon.map((pt) => [pt[0], pt[1]]) : null,
      polygons: this.currentPolygons.map((ring) => ring.map((pt) => [pt[0], pt[1]])),
      bbox: this.currentBbox ? [...this.currentBbox] : null,
      contextPolygon: this.currentContextPolygon ? this.currentContextPolygon.map((pt) => [pt[0], pt[1]]) : null,
      contextBbox: this.currentContextBbox ? [...this.currentContextBbox] : null,
    };
    this.map.getCanvas().style.cursor = 'grabbing';
  }

  _translateRing(ring, dLon, dLat) {
    return ring ? ring.map(([lon, lat]) => [lon + dLon, lat + dLat]) : null;
  }

  _translateBbox(bbox, dLon, dLat) {
    return bbox ? [bbox[0] + dLon, bbox[1] + dLat, bbox[2] + dLon, bbox[3] + dLat] : null;
  }

  _updateShapeMove(lngLat, point) {
    if (!this.isMovingShape || !this.moveOrigSnapshot || !this.moveStartLngLat) return;
    if (point && this.moveDownPoint) {
      const dist = Math.hypot(point.x - this.moveDownPoint.x, point.y - this.moveDownPoint.y);
      if (dist >= 3) this.moveHasDragged = true;
    }
    const dLon = lngLat.lng - this.moveStartLngLat.lng;
    const dLat = lngLat.lat - this.moveStartLngLat.lat;

    if (this.moveContextOnly) {
      this.currentContextPolygon = this._translateRing(this.moveOrigSnapshot.contextPolygon, dLon, dLat);
      this.currentContextBbox = this._translateBbox(this.moveOrigSnapshot.contextBbox, dLon, dLat);
      if (this.currentContextPolygon) {
        this.renderContextShape();
      }
      if (this.handlesVisible) {
        this.createHandles();
      }
      if (point) {
        const msg = this.moveClickSticky ? 'Click to drop border' : 'Release to place border';
        this.showTooltip(point.x, point.y, msg);
      }
      return;
    }

    const movedPoly = this._translateRing(this.moveOrigSnapshot.polygon, dLon, dLat);
    this.currentPolygon = movedPoly;
    if (this.moveOrigSnapshot.polygons && this.moveOrigSnapshot.polygons.length > 1) {
      this.currentPolygons = this.moveOrigSnapshot.polygons.map((ring, idx) =>
        idx === this.moveTargetIndex ? movedPoly : ring
      );
      const summary = this._computePolygonsSummary(this.currentPolygons);
      this.currentBbox = summary ? summary.bbox : this._translateBbox(this.moveOrigSnapshot.bbox, dLon, dLat);
      if (this.currentContextBbox && this.currentBbox) {
        const expanded = [
          Math.min(this.currentContextBbox[0], this.currentBbox[0]),
          Math.min(this.currentContextBbox[1], this.currentBbox[1]),
          Math.max(this.currentContextBbox[2], this.currentBbox[2]),
          Math.max(this.currentContextBbox[3], this.currentBbox[3])
        ];
        if (
          expanded[0] !== this.currentContextBbox[0] ||
          expanded[1] !== this.currentContextBbox[1] ||
          expanded[2] !== this.currentContextBbox[2] ||
          expanded[3] !== this.currentContextBbox[3]
        ) {
          this.currentContextBbox = expanded;
          this.currentContextPolygon = [
            [expanded[0], expanded[1]],
            [expanded[2], expanded[1]],
            [expanded[2], expanded[3]],
            [expanded[0], expanded[3]],
            [expanded[0], expanded[1]]
          ];
        }
      }
    } else if (this.movePanelsOnly) {
      this.currentPolygons = movedPoly ? [movedPoly] : [];
      this.currentBbox = this._translateBbox(this.moveOrigSnapshot.bbox, dLon, dLat);
    } else {
      this.currentPolygons = movedPoly ? [movedPoly] : [];
      this.currentBbox = this._translateBbox(this.moveOrigSnapshot.bbox, dLon, dLat);
      this.currentContextPolygon = this._translateRing(this.moveOrigSnapshot.contextPolygon, dLon, dLat);
      this.currentContextBbox = this._translateBbox(this.moveOrigSnapshot.contextBbox, dLon, dLat);
    }

    if (this.currentPolygon) {
      this.renderFinalShape(this.currentPolygon, this.isClamped);
    } else if (this.currentBbox) {
      this.renderFinalBbox(this.currentBbox, this.isClamped);
    }
    if (this.currentContextPolygon) {
      this.renderContextShape();
    }
    if (this.handlesVisible) {
      this.createHandles();
    }
    if (point) {
      const msg = this.moveClickSticky ? 'Click to drop shape' : 'Release to place shape';
      this.showTooltip(point.x, point.y, msg);
    }
  }

  _finishShapeMove() {
    if (!this.isMovingShape) return;
    const wasShortcut = this.moveViaShortcut;
    this.isMovingShape = false;
    this.moveClickSticky = false;
    this.moveViaTouch = false;
    this.moveViaShortcut = false;
    this.moveStartLngLat = null;
    this.moveDownPoint = null;
    this.moveOrigSnapshot = null;
    this.hideTooltip();

    if (wasShortcut && !this.isMoveMode) {
      this.map.dragPan.enable();
    }
    this.map.getCanvas().style.cursor = this.isMoveMode ? 'grab' : '';
    this.createHandles();
    this.notifyState();
    this.notifySelection();
    if (this.activeEditTarget !== 'context' && this.currentPolygons.length > 1) {
      this.onPanelPolygonCommitted?.(this.activePolygonIndex);
    }
  }

  _cancelShapeMove() {
    if (!this.isMovingShape) return;
    const snap = this.moveOrigSnapshot;
    const wasShortcut = this.moveViaShortcut;
    this.isMovingShape = false;
    this.moveClickSticky = false;
    this.moveViaTouch = false;
    this.moveViaShortcut = false;
    this.moveStartLngLat = null;
    this.moveDownPoint = null;
    this.moveOrigSnapshot = null;
    this.hideTooltip();

    if (snap) {
      this.currentPolygon = snap.polygon;
      this.currentPolygons = snap.polygons || (snap.polygon ? [snap.polygon] : []);
      this.currentBbox = snap.bbox;
      this.currentContextPolygon = snap.contextPolygon;
      this.currentContextBbox = snap.contextBbox;
      if (this.currentPolygon) {
        this.renderFinalShape(this.currentPolygon, this.isClamped);
      } else if (this.currentBbox) {
        this.renderFinalBbox(this.currentBbox, this.isClamped);
      }
      if (this.currentContextPolygon) {
        this.renderContextShape();
      }
      this.createHandles();
    }
    if (wasShortcut && !this.isMoveMode) {
      this.map.dragPan.enable();
    }
    this.map.getCanvas().style.cursor = this.isMoveMode ? 'grab' : '';
  }

  getSelection() {
    const dims = this._computePolygonsSummary();
    const polys = this._getActivePolygonsList();

    return {
      bbox: this.currentBbox,
      polygon: this.currentPolygon,
      polygons: polys.length > 0 ? polys : null,
      contextBbox: this.currentContextBbox,
      contextPolygon: this.currentContextPolygon,
      dimensions: dims,
      shapeType: this.shapeType,
      isRectangle: this.shapeType === 'rectangle',
      isPolygon: this.shapeType === 'polygon'
    };
  }

  clearSource() {
    const source = this.map.getSource('draw-box-source');
    if (source) {
      source.setData({
        type: 'FeatureCollection',
        features: []
      });
    }
    this.removeHandles();
  }

  clearBox() {
    this.currentBbox = null;
    this.currentPolygon = null;
    this.currentPolygons = [];
    this.activePolygonIndex = 0;
    this.appendOnDrawFinish = false;
    this.shapeType = null;
    this.isClamped = false;
    this.points = [];
    this.clearSource();
    this.clearMidpoint();
    this.hideTooltip();
    this.notifyState();
  }

  createHandles() {
    if (this.currentPolygon) {
      this.updateHandles(this.currentPolygon, false);
    } else if (this.currentBbox) {
      this.updateHandles(this.currentBbox, false);
    }
  }

  removeHandles() {
    const source = this.map.getSource('draw-handles-source');
    if (source) {
      source.setData({
        type: 'FeatureCollection',
        features: []
      });
    }
    this.clearMidpoint();
  }

  updateHandles(target, isClamped = false) {
    const source = this.map.getSource('draw-handles-source');
    if (!source || !target) return;

    // Check if target is polygon coordinates [[lon, lat], ...] or bbox [minLon, minLat, maxLon, maxLat]
    let handleFeatures = [];

    if (Array.isArray(target) && target.length > 0 && Array.isArray(target[0])) {
      // Unified polygon vertices
      const pts = openPolygonRing(target);

      handleFeatures = pts.map((pt, idx) => ({
        type: 'Feature',
        id: idx + 1,
        properties: {
          id: idx + 1,
          vertexIndex: idx,
          cursor: 'grab'
        },
        geometry: {
          type: 'Point',
          coordinates: pt
        }
      }));
    } else if (Array.isArray(target) && target.length === 4) {
      // 4 corners of rectangle
      const minLon = Math.min(target[0], target[2]);
      const maxLon = Math.max(target[0], target[2]);
      const minLat = Math.min(target[1], target[3]);
      const maxLat = Math.max(target[1], target[3]);

      const corners = [
        { id: 1, cornerId: 'nw', vertexIndex: 0, lngLat: [minLon, maxLat], cursor: 'nwse-resize' },
        { id: 2, cornerId: 'ne', vertexIndex: 1, lngLat: [maxLon, maxLat], cursor: 'nesw-resize' },
        { id: 3, cornerId: 'se', vertexIndex: 2, lngLat: [maxLon, minLat], cursor: 'nwse-resize' },
        { id: 4, cornerId: 'sw', vertexIndex: 3, lngLat: [minLon, minLat], cursor: 'nesw-resize' }
      ];

      handleFeatures = corners.map(c => ({
        type: 'Feature',
        id: c.id,
        properties: {
          id: c.id,
          cornerId: c.cornerId,
          vertexIndex: c.vertexIndex,
          cursor: c.cursor
        },
        geometry: {
          type: 'Point',
          coordinates: c.lngLat
        }
      }));
    }

    source.setData({
      type: 'FeatureCollection',
      features: handleFeatures
    });

    handleFeatures.forEach(feat => {
      this.map.setFeatureState(
        { source: 'draw-handles-source', id: feat.id },
        { clamped: isClamped }
      );
    });

    if (this.isDrawingActive || this.isResizing) {
      this.setHandlesVisible(true);
      this.setFillVisible(true);
    } else {
      this.updateHandlesHoverVisibility(this.lastMousePoint);
    }
  }

  /**
   * Shows or hides the edge vertex handle layers.
   */
  setHandlesVisible(visible) {
    const nextVisible = Boolean(visible);
    if (this.handlesVisible === nextVisible) return;
    this.handlesVisible = nextVisible;
    if (typeof this.map.setLayoutProperty === 'function' && typeof this.map.getLayer === 'function') {
      const vis = this.handlesVisible ? 'visible' : 'none';
      ['draw-handles-glow', 'draw-handles-core', 'draw-handles-hit'].forEach((layerId) => {
        if (this.map.getLayer(layerId)) {
          this.map.setLayoutProperty(layerId, 'visibility', vis);
        }
      });
    }
  }

  /**
   * Shows or hides the shape fill layer.
   */
  setFillVisible(visible) {
    const nextVisible = Boolean(visible);
    if (this.fillVisible === nextVisible) return;
    this.fillVisible = nextVisible;
    if (typeof this.map.setLayoutProperty === 'function' && typeof this.map.getLayer === 'function') {
      if (this.map.getLayer('draw-box-fill')) {
        this.map.setLayoutProperty('draw-box-fill', 'visibility', this.fillVisible ? 'visible' : 'none');
      }
    }
  }

  /**
   * Updates handle and fill visibility based on cursor proximity to the active shape.
   */
  updateHandlesHoverVisibility(screenPoint) {
    if (this.editingOverrideId) {
      const ovPoly = this._getEditingOverridePolygon();
      if (ovPoly) {
        if (this.activeEditTarget !== 'override') {
          this.activeEditTarget = 'override';
          this.updateHandles(ovPoly, false);
        }
        this.setHandlesVisible(true);
        this.setFillVisible(false);
        return;
      }
      this.editingOverrideId = null;
      this.activeEditTarget = 'panel';
    }
    if (!screenPoint) {
      this.setHandlesVisible(false);
      this.setFillVisible(false);
      return;
    }
    if (!this.isResizing && this.currentPolygons && this.currentPolygons.length > 1) {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < this.currentPolygons.length; i++) {
        const ring = openPolygonRing(this.currentPolygons[i]);
        if (!ring || ring.length < 3) continue;
        const sPts = ring.map((pt) => this.map.project(pt));
        const d = this.minDistanceToBoundaryPx(screenPoint, sPts);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0 && bestIdx !== this.activePolygonIndex && bestDist <= 20) {
        this.activePolygonIndex = bestIdx;
        this.currentPolygon = this.currentPolygons[bestIdx];
        if (this.activeEditTarget === 'panel') {
          this.updateHandles(this.currentPolygon, false);
        }
      }
    }
    const inPanelShell = this.isPointInHoverShell(screenPoint, 10);
    if (inPanelShell) {
      if (this.activeEditTarget !== 'panel') {
        this.activeEditTarget = 'panel';
        if (this.currentPolygon) this.updateHandles(this.currentPolygon, false);
        else if (this.currentBbox) this.updateHandles(this.currentBbox, false);
      }
      this.setHandlesVisible(true);
      this.setFillVisible(this.isPointInBorderBand(screenPoint, 30));
      return;
    }

    if (this.currentContextPolygon && this.currentContextPolygon.length >= 3) {
      const ctxScreenPts = openPolygonRing(this.currentContextPolygon).map((pt) => this.map.project(pt));
      const minCtxDist = this.minDistanceToBoundaryPx(screenPoint, ctxScreenPts);
      if (minCtxDist <= 10) {
        if (this.activeEditTarget !== 'context') {
          this.activeEditTarget = 'context';
          this.updateHandles(this.currentContextPolygon, false);
        }
        this.setHandlesVisible(true);
        this.setFillVisible(false);
        return;
      }
    }

    this.setHandlesVisible(false);
    this.setFillVisible(this.isPointInBorderBand(screenPoint, 30));
  }

  getActiveShapeScreenPoints() {
    let ring = null;
    if (this.currentPolygon && this.currentPolygon.length >= 3) {
      ring = openPolygonRing(this.currentPolygon);
    } else if (this.currentBbox && this.currentBbox.length === 4) {
      const [lon1, lat1, lon2, lat2] = this.currentBbox;
      const minLon = Math.min(lon1, lon2);
      const maxLon = Math.max(lon1, lon2);
      const minLat = Math.min(lat1, lat2);
      const maxLat = Math.max(lat1, lat2);
      ring = [
        [minLon, maxLat],
        [maxLon, maxLat],
        [maxLon, minLat],
        [minLon, minLat]
      ];
    }

    if (!ring || ring.length < 3) return null;
    return ring.map((pt) => this.map.project(pt));
  }

  minDistanceToBoundaryPx(screenPoint, screenPts) {
    const n = screenPts.length;
    let minDist = Infinity;
    for (let i = 0; i < n; i++) {
      const s1 = screenPts[i];
      const s2 = screenPts[(i + 1) % n];
      const dx = s2.x - s1.x;
      const dy = s2.y - s1.y;
      const lenSq = dx * dx + dy * dy;

      let dist;
      if (lenSq < 1e-6) {
        dist = Math.hypot(screenPoint.x - s1.x, screenPoint.y - s1.y);
      } else {
        const t = Math.max(0, Math.min(1, ((screenPoint.x - s1.x) * dx + (screenPoint.y - s1.y) * dy) / lenSq));
        dist = Math.hypot(screenPoint.x - (s1.x + t * dx), screenPoint.y - (s1.y + t * dy));
      }
      if (dist < minDist) minDist = dist;
    }
    return minDist;
  }

  /**
   * Returns true if `screenPoint` is within a centered `bandWidthPx` band along
   * the shape border (i.e. within `bandWidthPx / 2` pixels on either side).
   */
  isPointInBorderBand(screenPoint, bandWidthPx = 30) {
    if (!screenPoint) return false;
    const screenPts = this.getActiveShapeScreenPoints();
    if (!screenPts) return false;
    return this.minDistanceToBoundaryPx(screenPoint, screenPts) <= bandWidthPx / 2;
  }

  /**
   * Returns true if `screenPoint` is inside the active shape or within `shellPx` pixels
   * outside its boundary edges/corners.
   */
  isPointInHoverShell(screenPoint, shellPx = 10) {
    if (!screenPoint) return false;
    const screenPts = this.getActiveShapeScreenPoints();
    if (!screenPts) return false;

    const n = screenPts.length;
    // 1. Inside polygon check (ray casting)
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = screenPts[i].x, yi = screenPts[i].y;
      const xj = screenPts[j].x, yj = screenPts[j].y;
      const intersect = ((yi > screenPoint.y) !== (yj > screenPoint.y)) &&
        (screenPoint.x < ((xj - xi) * (screenPoint.y - yi)) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    if (inside) return true;

    // 2. Within shellPx outside any boundary edge or corner
    return this.minDistanceToBoundaryPx(screenPoint, screenPts) <= shellPx;
  }

  showTooltip(x, y, textOrHtml, isClamped = false) {
    const isMobile = typeof window !== 'undefined' && (window.innerWidth <= 768 || window.innerHeight <= 500);
    const isBannerPos = (x === 0 && y === 0) || (isMobile && this.isDrawingActive);
    let html = textOrHtml;
    if (isMobile && this.isDrawingActive) {
      const canFinishPoly = (this.drawMode === 'polygon' || this.drawMode === 'override-polygon') && this.points.length >= 3;
      if (canFinishPoly && !html.includes('draw-tooltip-finish')) {
        html += '<button type="button" class="draw-tooltip-finish">Done</button>';
      }
      if (!html.includes('draw-tooltip-cancel')) {
        html += '<button type="button" class="draw-tooltip-cancel">Cancel</button>';
      }
    }

    if (isMobile) {
      this.tooltip.style.left = isBannerPos ? '10px' : `${Math.max(10, Math.min(x, window.innerWidth - 220))}px`;
      this.tooltip.style.top = isBannerPos ? '58px' : `${Math.max(58, y)}px`;
      this.tooltip.style.transform = isBannerPos ? 'none' : 'translate(14px, 14px)';
      this.tooltip.style.maxWidth = isBannerPos ? 'calc(100vw - 74px)' : 'calc(100vw - 24px)';
      this.tooltip.style.whiteSpace = 'normal';
    } else if (isBannerPos) {
      this.tooltip.style.left = '16px';
      this.tooltip.style.top = '64px';
      this.tooltip.style.transform = 'none';
      this.tooltip.style.maxWidth = '';
      this.tooltip.style.whiteSpace = '';
    } else {
      this.tooltip.style.left = `${x}px`;
      this.tooltip.style.top = `${y}px`;
      this.tooltip.style.transform = 'translate(14px, 14px)';
      this.tooltip.style.maxWidth = '';
      this.tooltip.style.whiteSpace = '';
    }
    this.tooltip.style.display = isBannerPos ? 'flex' : 'block';
    this.tooltip.style.borderColor = isClamped ? 'var(--accent-danger)' : 'var(--border-card)';
    this.tooltip.style.color = isClamped ? '#fca5a5' : 'var(--text-primary)';
    this.tooltip.innerHTML = html;
  }

  hideTooltip() {
    this.tooltip.style.display = 'none';
  }

  /**
   * Lightweight interactive ridge-line polyline tool (2+ clicks, double-click/Enter
   * or returned `finish()` to complete, Esc to cancel). Uses its own temporary
   * MapLibre source/layers so existing polygon/rectangle drawing state is untouched.
   */
  startRidgeLineDraw(onComplete, onCancel, onPointsChange = null) {
    this.stopRidgeLineDraw();
    if (!this.map) return null;

    const SOURCE_ID = 'luxterra-ridge-line-preview';
    const LINE_LAYER_ID = 'luxterra-ridge-line-preview-stroke';
    const PT_LAYER_ID = 'luxterra-ridge-line-preview-pts';
    const pts = [];
    let hoverPt = null;
    const prevCursor = this.map.getCanvas?.()?.style?.cursor || '';

    const ensureLayers = () => {
      try {
        if (!this.map.getSource(SOURCE_ID)) {
          this.map.addSource(SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          });
        }
        if (!this.map.getLayer(LINE_LAYER_ID)) {
          this.map.addLayer({
            id: LINE_LAYER_ID,
            type: 'line',
            source: SOURCE_ID,
            filter: ['==', '$type', 'LineString'],
            paint: {
              'line-color': '#ea580c',
              'line-width': 3,
              'line-dasharray': [2, 1.5],
            },
          });
        }
        if (!this.map.getLayer(PT_LAYER_ID)) {
          this.map.addLayer({
            id: PT_LAYER_ID,
            type: 'circle',
            source: SOURCE_ID,
            filter: ['==', '$type', 'Point'],
            paint: {
              'circle-radius': 4.5,
              'circle-color': '#ffffff',
              'circle-stroke-color': '#ea580c',
              'circle-stroke-width': 2,
            },
          });
        }
      } catch (_) {}
    };

    const render = () => {
      const src = this.map.getSource?.(SOURCE_ID);
      if (!src) return;
      const features = [];
      const lineCoords = hoverPt && pts.length >= 1 ? [...pts, hoverPt] : [...pts];
      if (lineCoords.length >= 2) {
        features.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: lineCoords },
          properties: {},
        });
      }
      pts.forEach((c) => {
        features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: c },
          properties: {},
        });
      });
      src.setData({ type: 'FeatureCollection', features });
    };

    ensureLayers();
    if (this.map.getCanvas?.()) this.map.getCanvas().style.cursor = 'crosshair';
    try { this.map.doubleClickZoom?.disable?.(); } catch (_) {}

    const cleanup = () => {
      this.map.off?.('click', onClick);
      this.map.off?.('mousemove', onMove);
      this.map.off?.('dblclick', onDblClick);
      window.removeEventListener('keydown', onKeyDown, true);
      try {
        if (this.map.getLayer?.(PT_LAYER_ID)) this.map.removeLayer(PT_LAYER_ID);
        if (this.map.getLayer?.(LINE_LAYER_ID)) this.map.removeLayer(LINE_LAYER_ID);
        if (this.map.getSource?.(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
      } catch (_) {}
      if (this.map.getCanvas?.()) this.map.getCanvas().style.cursor = prevCursor;
      try { this.map.doubleClickZoom?.enable?.(); } catch (_) {}
      this._ridgeLineCleanup = null;
    };

    const finish = () => {
      if (pts.length < 2) return false;
      const result = pts.map(([lo, la]) => [lo, la]);
      cleanup();
      onComplete?.(result);
      return true;
    };

    const cancel = () => {
      cleanup();
      onCancel?.();
    };

    const onClick = (e) => {
      if (!e?.lngLat) return;
      const coord = [e.lngLat.lng, e.lngLat.lat];
      // Deduplicate rapid double-click at identical location
      const last = pts[pts.length - 1];
      if (last && Math.hypot(last[0] - coord[0], last[1] - coord[1]) < 1e-7) return;
      pts.push(coord);
      render();
      onPointsChange?.(pts.length);
    };

    const onMove = (e) => {
      if (!e?.lngLat || pts.length === 0) return;
      hoverPt = [e.lngLat.lng, e.lngLat.lat];
      render();
    };

    const onDblClick = (e) => {
      if (pts.length >= 2) {
        e?.preventDefault?.();
        finish();
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cancel();
      } else if (e.key === 'Enter' && pts.length >= 2) {
        e.preventDefault();
        e.stopPropagation();
        finish();
      } else if (e.key === 'Backspace' && pts.length > 0) {
        e.preventDefault();
        pts.pop();
        render();
        onPointsChange?.(pts.length);
      }
    };

    this.map.on?.('click', onClick);
    this.map.on?.('mousemove', onMove);
    this.map.on?.('dblclick', onDblClick);
    window.addEventListener('keydown', onKeyDown, true);
    this._ridgeLineCleanup = cleanup;
    return { finish, cancel };
  }

  stopRidgeLineDraw() {
    if (this._ridgeLineCleanup) {
      this._ridgeLineCleanup();
      this._ridgeLineCleanup = null;
    }
  }
}

export { BoxDrawer as ShapeDrawer };
