/**
 * CostEstimatorPanel Component
 * Interactive Quebec solar cost estimator with:
 * - Draggable "Home / Tie-In" pin, auto-detect from Geology override, and user-routable trench waypoints
 * - Live Government of Quebec open-data checks (MELCCFP wetlands, MRNF GRHQ streams, MRNF surficial deposits & forest cover)
 * - Direct spatial conflict warnings + Infolot (MRNF) Cadastre verification link
 * - Stage 3: 12-month HRDEM LiDAR climatology yield (with conifer/hardwood winter phenology),
 *   monthly solar-vs-demand SVG chart, CEC voltage-drop wire sizing, LogisVert grant, GST+QST, and 25-year Rate D ROI.
 */

import maplibregl from 'maplibre-gl';
import {
  DEFAULT_COST_CONFIG,
  computeFrontBufferZones,
  computePolygonCentroid,
  computeTrenchRoutes,
  estimateSystemCost
} from '../utils/costEstimator.js';
import { computeDistanceMeters } from '../utils/geometry.js';
import { detectRoadEdges, fetchSiteConstraints, runAnnualSimulation } from '../services/api.js';

const COST_CONFIG_STORAGE_KEY = 'luxterra_cost_config_v1';
const HOME_POINT_STORAGE_KEY = 'luxterra_home_point_v1';
const TRENCH_WAYPOINTS_STORAGE_KEY = 'luxterra_trench_waypoints_v1';
const MAX_HOME_DISTANCE_M = 2000; // Guard against stale cross-town Home pins

const TRENCH_SOURCE_ID = 'luxterra-trench-source';
const TRENCH_LAYER_ID = 'luxterra-trench-line';
const WETLANDS_SOURCE_ID = 'luxterra-wetlands-source';
const WETLANDS_FILL_LAYER_ID = 'luxterra-wetlands-fill';
const WETLANDS_STROKE_LAYER_ID = 'luxterra-wetlands-stroke';
const STREAMS_SOURCE_ID = 'luxterra-streams-source';
const STREAMS_BUFFER_LAYER_ID = 'luxterra-streams-buffer';
const STREAMS_LINE_LAYER_ID = 'luxterra-streams-line';
const FRONT_BUFFER_SOURCE_ID = 'luxterra-front-buffer-source';
const FRONT_BUFFER_FILL_LAYER_ID = 'luxterra-front-buffer-fill';
const FRONT_BUFFER_LINE_LAYER_ID = 'luxterra-front-buffer-line';
const FRONT_EDGE_LINE_LAYER_ID = 'luxterra-front-edge-line';
const FRONT_EDGE_PREVIEW_LAYER_ID = 'luxterra-front-edge-preview';
const RIPARIAN_CONFLICT_SOURCE_ID = 'luxterra-riparian-conflict-source';
const RIPARIAN_CONFLICT_FILL_LAYER_ID = 'luxterra-riparian-conflict-fill';
const RIPARIAN_CONFLICT_LINE_LAYER_ID = 'luxterra-riparian-conflict-line';
const CADASTRE_LOT_SOURCE_ID = 'luxterra-cadastre-lot-source';
const CADASTRE_LOT_FILL_LAYER_ID = 'luxterra-cadastre-lot-fill';
const CADASTRE_LOT_LINE_LAYER_ID = 'luxterra-cadastre-lot-line';

function formatExactM2(val) {
  const n = Number(val) || 0;
  if (n <= 0) return '0 m²';
  if (n < 1) return `${n.toFixed(1)} m²`;
  return `${Math.round(n).toLocaleString()} m²`;
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCad(amount) {
  const n = Math.round(Number(amount) || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toLocaleString('en-CA')}`;
}

function hashPolygonsSignature(polys) {
  if (!Array.isArray(polys) || polys.length === 0) return '';
  return polys
    .map((ring) => {
      if (!Array.isArray(ring)) return '';
      return ring.map((pt) => `${Number(pt[0]).toFixed(5)},${Number(pt[1]).toFixed(5)}`).join(';');
    })
    .join('|');
}

function hashOverridesSignature(overrides) {
  if (!Array.isArray(overrides) || overrides.length === 0) return '';
  return overrides
    .map((ov) => {
      if (Array.isArray(ov?.polygon)) {
        return `${ov.type}:${ov.polygon.map((pt) => `${Number(pt[0]).toFixed(5)},${Number(pt[1]).toFixed(5)}`).join(';')}`;
      }
      if (Array.isArray(ov?.center)) {
        return `${ov.type}:${Number(ov.center[0]).toFixed(5)},${Number(ov.center[1]).toFixed(5)},${Number(ov.radius_m || 0).toFixed(1)}`;
      }
      return String(ov?.type || '');
    })
    .join('|');
}

function hashPointsSignature(points) {
  if (!Array.isArray(points) || points.length === 0) return '';
  return points.map((pt) => `${Number(pt[0]).toFixed(5)},${Number(pt[1]).toFixed(5)}`).join(';');
}

export class CostEstimatorPanel {
  constructor(map, options = {}) {
    this.map = map;
    this.selectedLocation = null;
    this.showToast = options.showToast || (() => {});
    this.onCostUpdated = options.onCostUpdated || (() => {});
    this.onSiteLayoutChanged = options.onSiteLayoutChanged || (() => {});

    this.config = this._loadConfig();
    this.homePoint = this._loadHomePoint();
    this.trenchWaypoints = this._loadTrenchWaypoints();
    this.frontEdgeIndex = null;
    this.roadEdges = [];
    this.forceShowRoadOverlay = false;
    this.hoveredRoadEdgeId = null;
    this.roadDrawStartPt = null;
    this.roadDrawHoverPt = null;
    this.isDetectingRoads = false;
    this.isOpen = false;
    this.isPickingHome = false;
    this.isPickingWaypoint = false;
    this.isPickingRoadEdge = false;
    this.showAdvancedRates = false;
    this.showConstraintsOverlay = true;

    this.context = {
      panelCount: 0,
      installedDcKw: 0,
      acCapacityKw: 0,
      deploymentMode: 'ground_mount',
      panelPolygons: [],
      polygon: null,
      contextPolygon: null,
      solarBbox: null,
      bbox: null,
      shadeOverrides: [],
      dailyEnergyKwh: 0,
      pvConfig: {}
    };

    this.siteConstraints = null;
    this.isLoadingConstraints = false;
    this._constraintsAbort = null;
    this._lastConstraintsKey = null;

    this.annualSimulation = null;
    this.isLoadingAnnual = false;
    this.annualError = null;
    this._annualAbort = null;
    this._lastAnnualKey = null;
    this._annualCache = new Map();

    this.homeMarker = null;
    this.waypointMarkers = [];
    this.latestEstimate = null;

    this._onMapClickPick = this._onMapClickPick.bind(this);
    this._onMapMouseMovePick = this._onMapMouseMovePick.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onStyleData = this._onStyleData.bind(this);

    this.renderShell();
    this._bindEvents();
    this._ensureMapLayers();
    this._syncHomeMarkerAndTrench();
  }

  getPerViewState() {
    return {
      homePoint: this.homePoint ? [...this.homePoint] : null,
      trenchWaypoints: this.trenchWaypoints.map((pt) => [...pt]),
      frontEdgeIndex: this.frontEdgeIndex,
      roadEdges: this.roadEdges.map((re) => ({
        id: re.id,
        name: re.name,
        source: re.source,
        classification: re.classification || null,
        distanceM: re.distanceM ?? null,
        lengthM: re.lengthM ?? null,
        edgeIndex: Number.isInteger(re.edgeIndex) ? re.edgeIndex : null,
        coords: Array.isArray(re.coords) ? re.coords.map((pt) => [Number(pt[0]), Number(pt[1])]) : []
      }))
    };
  }

  getRoadEdges() {
    if (this.roadEdges.length > 0) {
      return this.roadEdges.map((re) => ({ ...re }));
    }
    if (this.frontEdgeIndex !== null && Array.isArray(this.context.contextPolygon) && this.context.contextPolygon.length >= 3) {
      const zones = computeFrontBufferZones(this.context.contextPolygon, { frontEdgeIndex: this.frontEdgeIndex });
      if (zones.length > 0) {
        return [{
          id: 'legacy-front-edge',
          name: 'Road Edge',
          source: 'manual',
          edgeIndex: this.frontEdgeIndex,
          coords: zones[0].edge,
          lengthM: Math.round(computeDistanceMeters(zones[0].edge[0], zones[0].edge[1]))
        }];
      }
    }
    return [];
  }

  setRoadOverlayVisible(visible) {
    const next = Boolean(visible);
    if (this.forceShowRoadOverlay === next) return;
    this.forceShowRoadOverlay = next;
    this._ensureMapLayers();
    this._updateConstraintsGeoJSON();
  }

  setHoveredRoadEdgeId(id) {
    const next = id || null;
    if (this.hoveredRoadEdgeId === next) return;
    this.hoveredRoadEdgeId = next;
    this._updateConstraintsGeoJSON();
  }

  removeRoadEdge(id) {
    if (id === 'legacy-front-edge') {
      this.frontEdgeIndex = null;
    } else {
      const before = this.roadEdges.length;
      this.roadEdges = this.roadEdges.filter((re) => re.id !== id);
      if (this.roadEdges.length === before) return;
      if (this.roadEdges.length === 0) {
        this.frontEdgeIndex = null;
      }
    }
    if (this.hoveredRoadEdgeId === id) this.hoveredRoadEdgeId = null;
    this.onSiteLayoutChanged(this.getPerViewState());
    this.recomputeAndRender();
    this._updateConstraintsGeoJSON();
  }

  clearRoadEdges() {
    this.roadEdges = [];
    this.frontEdgeIndex = null;
    this.hoveredRoadEdgeId = null;
    this.onSiteLayoutChanged(this.getPerViewState());
    this.recomputeAndRender();
    this._updateConstraintsGeoJSON();
  }

  async autoDetectRoadEdges(contextPolygonOverride = null) {
    const poly = Array.isArray(contextPolygonOverride) && contextPolygonOverride.length >= 3
      ? contextPolygonOverride
      : this.context.contextPolygon;
    if (!Array.isArray(poly) || poly.length < 3) {
      this.showToast('Draw a Shadow Border first to auto-detect nearby roads.', 'info', 3500);
      return { detected: false, count: 0 };
    }
    if (Array.isArray(contextPolygonOverride) && contextPolygonOverride.length >= 3) {
      this.context.contextPolygon = contextPolygonOverride;
    }
    this.stopPickingMode(false);
    this.isDetectingRoads = true;
    this.onSiteLayoutChanged(this.getPerViewState());
    try {
      const res = await detectRoadEdges(poly, { searchRadiusM: 100 });
      if (!res?.available) {
        this.showToast('Quebec road network (RQRR) is temporarily unavailable. You can draw the road edge manually.', 'warn', 4500);
        return { detected: false, count: 0, available: false };
      }
      const candidates = Array.isArray(res.roads) ? res.roads.filter((r) => Array.isArray(r.coords) && r.coords.length >= 2) : [];
      if (candidates.length === 0) {
        this.showToast('No mapped Quebec roads found within 100 m of this plot. Draw a road edge manually instead.', 'info', 4500);
        return { detected: false, count: 0, available: true };
      }
      // Prefer all roads bordering/near the plot (<= 30 m), otherwise take the single closest road
      let picked = candidates.filter((r) => Number(r.distance_m) <= 30);
      if (picked.length === 0) picked = [candidates[0]];
      // Keep up to 4 closest auto-detected edges
      picked = picked.slice(0, 4);

      const manualEdges = this.roadEdges.filter((re) => re.source !== 'auto');
      const now = Date.now();
      const autoEdges = picked.map((r, idx) => ({
        id: `road_auto_${now}_${idx}`,
        name: r.name || 'Road',
        source: 'auto',
        classification: r.classification || null,
        distanceM: Number.isFinite(Number(r.distance_m)) ? Number(r.distance_m) : null,
        lengthM: Number.isFinite(Number(r.length_m)) ? Math.round(Number(r.length_m)) : null,
        edgeIndex: Number.isInteger(r.nearest_edge_index) ? r.nearest_edge_index : null,
        coords: r.coords.map((pt) => [Number(pt[0]), Number(pt[1])])
      }));

      this.roadEdges = [...autoEdges, ...manualEdges];
      if (autoEdges.length > 0 && Number.isInteger(autoEdges[0].edgeIndex)) {
        this.frontEdgeIndex = autoEdges[0].edgeIndex;
      }
      this.recomputeAndRender();
      this._ensureMapLayers();
      this._updateConstraintsGeoJSON();
      this.onSiteLayoutChanged(this.getPerViewState());
      const names = [...new Set(autoEdges.map((e) => e.name))].join(', ');
      this.showToast(`Detected ${autoEdges.length} road edge${autoEdges.length > 1 ? 's' : ''}: ${names}`, 'success', 4000);
      return { detected: true, count: autoEdges.length, roads: autoEdges };
    } catch (err) {
      console.warn('Auto-detect road edges failed:', err);
      this.showToast('Could not reach Quebec road network service. Try drawing the road edge manually.', 'warn', 4000);
      return { detected: false, count: 0, error: String(err) };
    } finally {
      this.isDetectingRoads = false;
      this.onSiteLayoutChanged(this.getPerViewState());
    }
  }

  applyViewState({ homePoint = null, trenchWaypoints = [], frontEdgeIndex = null, roadEdges = [], panelPolygons = undefined } = {}) {
    if (panelPolygons !== undefined) {
      this.context.panelPolygons = Array.isArray(panelPolygons) ? panelPolygons : [];
    }
    this.homePoint = (Array.isArray(homePoint) && homePoint.length >= 2 && Number.isFinite(homePoint[0]) && Number.isFinite(homePoint[1]))
      ? [Number(homePoint[0]), Number(homePoint[1])]
      : null;
    this.trenchWaypoints = Array.isArray(trenchWaypoints)
      ? trenchWaypoints
          .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
          .map((pt) => [Number(pt[0]), Number(pt[1])])
      : [];
    this.frontEdgeIndex = Number.isInteger(frontEdgeIndex) ? frontEdgeIndex : null;
    this.roadEdges = Array.isArray(roadEdges)
      ? roadEdges
          .filter((re) => re && Array.isArray(re.coords) && re.coords.length >= 2)
          .map((re, idx) => ({
            id: typeof re.id === 'string' && re.id ? re.id : `road_${idx}`,
            name: typeof re.name === 'string' && re.name.trim() ? re.name.trim() : 'Road Edge',
            source: re.source === 'auto' ? 'auto' : 'manual',
            classification: re.classification || null,
            distanceM: Number.isFinite(Number(re.distanceM)) ? Number(re.distanceM) : null,
            lengthM: Number.isFinite(Number(re.lengthM)) ? Number(re.lengthM) : null,
            edgeIndex: Number.isInteger(re.edgeIndex) ? re.edgeIndex : null,
            coords: re.coords
              .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])))
              .map((pt) => [Number(pt[0]), Number(pt[1])])
          }))
          .filter((re) => re.coords.length >= 2)
      : [];
    this._saveHomePoint();
    this._saveTrenchWaypoints();
    this._lastConstraintsKey = null;
    this._syncHomeMarkerAndTrench();
    if (this.isOpen) {
      this._refreshConstraintsIfNeeded(true);
    }
    this.recomputeAndRender();
    this._updateConstraintsGeoJSON();
  }

  _loadConfig() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(COST_CONFIG_STORAGE_KEY);
        if (raw) {
          return { ...DEFAULT_COST_CONFIG, ...JSON.parse(raw) };
        }
      }
    } catch (_) {}
    return { ...DEFAULT_COST_CONFIG };
  }

  _saveConfig() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(COST_CONFIG_STORAGE_KEY, JSON.stringify(this.config));
      }
    } catch (_) {}
  }

  _loadHomePoint() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(HOME_POINT_STORAGE_KEY);
        if (raw) {
          const pt = JSON.parse(raw);
          if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
            return [pt[0], pt[1]];
          }
        }
      }
    } catch (_) {}
    return null;
  }

  _saveHomePoint() {
    try {
      if (typeof localStorage !== 'undefined') {
        if (this.homePoint) {
          localStorage.setItem(HOME_POINT_STORAGE_KEY, JSON.stringify(this.homePoint));
        } else {
          localStorage.removeItem(HOME_POINT_STORAGE_KEY);
        }
      }
    } catch (_) {}
  }

  _loadTrenchWaypoints() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(TRENCH_WAYPOINTS_STORAGE_KEY);
        if (raw) {
          const pts = JSON.parse(raw);
          if (Array.isArray(pts)) {
            return pts
              .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
              .map((pt) => [Number(pt[0]), Number(pt[1])]);
          }
        }
      }
    } catch (_) {}
    return [];
  }

  _saveTrenchWaypoints() {
    try {
      if (typeof localStorage !== 'undefined') {
        if (this.trenchWaypoints.length > 0) {
          localStorage.setItem(TRENCH_WAYPOINTS_STORAGE_KEY, JSON.stringify(this.trenchWaypoints));
        } else {
          localStorage.removeItem(TRENCH_WAYPOINTS_STORAGE_KEY);
        }
      }
    } catch (_) {}
  }

  renderShell() {
    this.el = document.createElement('div');
    this.el.id = 'cost-estimator-panel';
    this.el.className = 'glass-panel cost-estimator-panel hidden';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Quebec Solar Cost Estimator');

    this.el.innerHTML = `
      <div class="cost-panel-header">
        <div class="cost-panel-title-group">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
            <line x1="12" y1="1" x2="12" y2="23"></line>
            <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
          </svg>
          <span>System Cost Estimator</span>
          <span class="cost-region-badge">Québec CAD</span>
        </div>
        <button type="button" class="cost-close-btn" id="cost-close-btn" title="Close Cost Estimator" aria-label="Close">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
      <div class="cost-panel-body" id="cost-panel-body"></div>
    `;

    this.bodyEl = this.el.querySelector('#cost-panel-body');
    this.closeBtn = this.el.querySelector('#cost-close-btn');
    document.body.appendChild(this.el);
  }

  _bindEvents() {
    this.closeBtn.addEventListener('click', () => this.close());
    window.addEventListener('keydown', this._onKeyDown);
    if (this.map && typeof this.map.on === 'function') {
      this.map.on('styledata', this._onStyleData);
    }
  }

  _onStyleData() {
    this._ensureMapLayers();
  }

  _onKeyDown(e) {
    if (e.key === 'Escape') {
      if (this.isPickingHome || this.isPickingWaypoint || this.isPickingRoadEdge) {
        this.stopPickingMode();
      } else if (this.isOpen) {
        this.close();
      }
    }
  }

  open() {
    this.isOpen = true;
    this.el.classList.remove('hidden');
    this._enforceHomeProximityGuard();
    this._syncHomeMarkerAndTrench();
    this._updateConstraintsGeoJSON();
    this._refreshConstraintsIfNeeded();
    this._refreshAnnualIfNeeded();
    this.recomputeAndRender();
  }

  close() {
    this.isOpen = false;
    this.stopPickingMode();
    this.el.classList.add('hidden');
    this._updateConstraintsGeoJSON();
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  _enforceHomeProximityGuard() {
    if (!this.homePoint) return;
    let refPt = null;
    if (Array.isArray(this.context.panelPolygons) && this.context.panelPolygons.length > 0) {
      refPt = computePolygonCentroid(this.context.panelPolygons[0]);
    } else if (Array.isArray(this.context.bbox) && this.context.bbox.length >= 4) {
      refPt = [
        (this.context.bbox[0] + this.context.bbox[2]) / 2,
        (this.context.bbox[1] + this.context.bbox[3]) / 2
      ];
    }
    if (!refPt) return;

    const dist = computeDistanceMeters(this.homePoint[0], this.homePoint[1], refPt[0], refPt[1]);
    if (dist > MAX_HOME_DISTANCE_M) {
      this.homePoint = null;
      this.trenchWaypoints = [];
      this._saveHomePoint();
      this._saveTrenchWaypoints();
      this._lastConstraintsKey = null;
      this._syncHomeMarkerAndTrench();
      this.showToast('Cleared previous Home pin (>2 km from current site). Place a new pin for this lot.', 'info', 4000);
    }
  }

  setSelectedLocation(place = null) {
    this.selectedLocation = place && place.name ? {
      name: place.name,
      region: place.region || 'Québec',
      typeLabel: place.typeLabel || 'Location'
    } : null;
    if (this.isOpen) {
      this.render();
    }
  }

  setSimulationContext(nextContext = {}) {
    this.context = { ...this.context, ...nextContext };

    const hasSystem = Boolean(this.context.installedDcKw > 0 && Array.isArray(this.context.bbox) && this.context.bbox.length >= 4);
    if (!hasSystem) {
      if (this._constraintsAbort) this._constraintsAbort.abort();
      if (this._annualAbort) this._annualAbort.abort();
      this.siteConstraints = null;
      this.annualSimulation = null;
      this.annualError = null;
      this.isLoadingConstraints = false;
      this.isLoadingAnnual = false;
      this._lastConstraintsKey = null;
      this._lastAnnualKey = null;
      this._updateConstraintsGeoJSON();
    } else {
      this._enforceHomeProximityGuard();
    }

    this._syncHomeMarkerAndTrench();
    if (this.isOpen && hasSystem) {
      this._refreshConstraintsIfNeeded();
      this._refreshAnnualIfNeeded();
    }
    this.recomputeAndRender();
  }

  setHomePoint(point) {
    if (Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
      this.homePoint = [Number(point[0]), Number(point[1])];
    } else {
      this.homePoint = null;
      this.trenchWaypoints = [];
      this._saveTrenchWaypoints();
    }
    this._saveHomePoint();
    this._syncHomeMarkerAndTrench();
    this.onSiteLayoutChanged(this.getPerViewState());
    if (this.isOpen) {
      this._refreshConstraintsIfNeeded(true);
    } else {
      this._lastConstraintsKey = null;
    }
    this.recomputeAndRender();
  }

  setTrenchWaypoints(points) {
    this.trenchWaypoints = Array.isArray(points)
      ? points
          .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
          .map((pt) => [Number(pt[0]), Number(pt[1])])
      : [];
    this._saveTrenchWaypoints();
    this._syncHomeMarkerAndTrench();
    this.onSiteLayoutChanged(this.getPerViewState());
    if (this.isOpen) {
      this._refreshConstraintsIfNeeded(true);
    } else {
      this._lastConstraintsKey = null;
    }
    this.recomputeAndRender();
  }

  _findAutoDetectHomePoint() {
    const geoOverrides = (this.context.shadeOverrides || [])
      .filter((ov) => ov?.type === 'to_geology');
    for (const ov of geoOverrides) {
      if (Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
        const c = computePolygonCentroid(ov.polygon);
        if (c) return c;
      } else if (Array.isArray(ov.center) && ov.center.length >= 2) {
        return [Number(ov.center[0]), Number(ov.center[1])];
      }
    }
    return null;
  }

  startPickingHome() {
    if (this.isPickingHome) {
      this.stopPickingMode();
      return;
    }
    this.stopPickingMode(false);
    this.isPickingHome = true;
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = 'crosshair';
    }
    this.map.on('click', this._onMapClickPick);
    this.showToast('Click the map to place your Home / electrical tie-in point (Esc to cancel)', 'info', 4000);
    this.recomputeAndRender();
  }

  startPickingWaypoint() {
    if (!this.homePoint) {
      this.showToast('Place your Home pin first before adding trench bends.', 'info', 3000);
      return;
    }
    if (this.isPickingWaypoint) {
      this.stopPickingMode();
      return;
    }
    this.stopPickingMode(false);
    this.isPickingWaypoint = true;
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = 'crosshair';
    }
    this.map.on('click', this._onMapClickPick);
    this.showToast('Click the map to add a trench bend around obstacles (Esc to cancel)', 'info', 4000);
    this.recomputeAndRender();
  }

  startPickingRoadEdge(contextPolygonOverride = null) {
    if (Array.isArray(contextPolygonOverride) && contextPolygonOverride.length >= 3) {
      this.context.contextPolygon = contextPolygonOverride;
    }
    if (this.isPickingRoadEdge) {
      this.stopPickingMode();
      return;
    }
    this.stopPickingMode(false);
    this.isPickingRoadEdge = true;
    this.roadDrawStartPt = null;
    this.roadDrawHoverPt = null;
    this._ensureMapLayers();
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = 'crosshair';
    }
    this.map.on('click', this._onMapClickPick);
    this.map.on('mousemove', this._onMapMouseMovePick);
    this.showToast('Click the start point of the road edge (Esc to cancel)', 'info', 4000);
    this._updateConstraintsGeoJSON();
    this.onSiteLayoutChanged(this.getPerViewState());
    this.recomputeAndRender();
  }

  stopPickingMode(render = true) {
    if (!this.isPickingHome && !this.isPickingWaypoint && !this.isPickingRoadEdge) return;
    const wasRoad = this.isPickingRoadEdge;
    this.isPickingHome = false;
    this.isPickingWaypoint = false;
    this.isPickingRoadEdge = false;
    this.roadDrawStartPt = null;
    this.roadDrawHoverPt = null;
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = '';
    }
    this.map.off('click', this._onMapClickPick);
    this.map.off('mousemove', this._onMapMouseMovePick);
    if (wasRoad) {
      this._updateConstraintsGeoJSON();
      this.onSiteLayoutChanged(this.getPerViewState());
    }
    if (render) this.recomputeAndRender();
  }

  _onMapMouseMovePick(e) {
    if (!this.isPickingRoadEdge || !this.roadDrawStartPt || !e?.lngLat) return;
    this.roadDrawHoverPt = [e.lngLat.lng, e.lngLat.lat];
    this._updateConstraintsGeoJSON();
  }

  _findNearestPolygonEdgeIndex(ring, clickPt) {
    if (!Array.isArray(ring) || ring.length < 3) return null;
    const last = ring[ring.length - 1];
    const pts = ring.length > 1 && ring[0][0] === last[0] && ring[0][1] === last[1]
      ? ring.slice(0, -1)
      : ring;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 0 ? Math.max(0, Math.min(1, ((clickPt[0] - a[0]) * dx + (clickPt[1] - a[1]) * dy) / lenSq)) : 0;
      const px = a[0] + t * dx;
      const py = a[1] + t * dy;
      const d = Math.hypot(clickPt[0] - px, clickPt[1] - py);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  _onMapClickPick(e) {
    if (!e?.lngLat) return;
    const pt = [e.lngLat.lng, e.lngLat.lat];
    if (this.isPickingHome) {
      this.stopPickingMode(false);
      this.setHomePoint(pt);
      this.showToast('Home tie-in pin placed — drag anytime or add trench bends to route around obstacles', 'success', 3500);
    } else if (this.isPickingWaypoint) {
      this.stopPickingMode(false);
      this.setTrenchWaypoints([...this.trenchWaypoints, pt]);
      this.showToast('Trench bend added — drag dot to refine, right-click dot to remove', 'success', 3500);
    } else if (this.isPickingRoadEdge) {
      if (!this.roadDrawStartPt) {
        this.roadDrawStartPt = pt;
        this.roadDrawHoverPt = pt;
        this.showToast('Click the end point of the road edge (Esc to cancel)', 'info', 4000);
        this._updateConstraintsGeoJSON();
        return;
      }
      const startPt = this.roadDrawStartPt;
      const distM = computeDistanceMeters(startPt, pt);
      if (distM < 1) {
        this.showToast('End point is too close to start point — click farther along the road.', 'info', 3000);
        return;
      }
      const manualCount = this.roadEdges.filter((re) => re.source === 'manual').length;
      const newEdge = {
        id: `road_manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: manualCount > 0 ? `Custom Road ${manualCount + 1}` : 'Custom Road Edge',
        source: 'manual',
        edgeIndex: null,
        lengthM: Math.round(distM),
        coords: [startPt, pt]
      };
      this.roadEdges = [...this.roadEdges, newEdge];
      this.stopPickingMode(false);
      this.recomputeAndRender();
      this._updateConstraintsGeoJSON();
      this.onSiteLayoutChanged(this.getPerViewState());
      this.showToast(`Added ${newEdge.name} (${newEdge.lengthM} m) with 15 m front buffer`, 'success', 3500);
    }
  }

  _ensureMapLayers() {
    if (!this.map || typeof this.map.getSource !== 'function') return;
    const addLayers = () => {
      try {
        if (!this.map.getSource(WETLANDS_SOURCE_ID)) {
          this.map.addSource(WETLANDS_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(WETLANDS_FILL_LAYER_ID)) {
          this.map.addLayer({
            id: WETLANDS_FILL_LAYER_ID,
            type: 'fill',
            source: WETLANDS_SOURCE_ID,
            paint: {
              'fill-color': '#0d9488',
              'fill-opacity': 0.28
            }
          });
        }
        if (!this.map.getLayer(WETLANDS_STROKE_LAYER_ID)) {
          this.map.addLayer({
            id: WETLANDS_STROKE_LAYER_ID,
            type: 'line',
            source: WETLANDS_SOURCE_ID,
            paint: {
              'line-color': '#0f766e',
              'line-width': 2,
              'line-dasharray': [2, 1.5]
            }
          });
        }
        if (!this.map.getSource(STREAMS_SOURCE_ID)) {
          this.map.addSource(STREAMS_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(STREAMS_BUFFER_LAYER_ID)) {
          this.map.addLayer({
            id: STREAMS_BUFFER_LAYER_ID,
            type: 'line',
            source: STREAMS_SOURCE_ID,
            paint: {
              'line-color': '#0284c7',
              'line-width': 12,
              'line-opacity': 0.16
            }
          });
        }
        if (!this.map.getLayer(STREAMS_LINE_LAYER_ID)) {
          this.map.addLayer({
            id: STREAMS_LINE_LAYER_ID,
            type: 'line',
            source: STREAMS_SOURCE_ID,
            paint: {
              'line-color': '#0284c7',
              'line-width': 2.4,
              'line-opacity': 0.9
            }
          });
        }
        if (!this.map.getSource(TRENCH_SOURCE_ID)) {
          this.map.addSource(TRENCH_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(TRENCH_LAYER_ID)) {
          this.map.addLayer({
            id: TRENCH_LAYER_ID,
            type: 'line',
            source: TRENCH_SOURCE_ID,
            paint: {
              'line-color': '#ea580c',
              'line-width': 3,
              'line-dasharray': [2.5, 2],
              'line-opacity': 0.92
            }
          });
        }
        if (!this.map.getSource(FRONT_BUFFER_SOURCE_ID)) {
          this.map.addSource(FRONT_BUFFER_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(FRONT_BUFFER_FILL_LAYER_ID)) {
          this.map.addLayer({
            id: FRONT_BUFFER_FILL_LAYER_ID,
            type: 'fill',
            source: FRONT_BUFFER_SOURCE_ID,
            filter: ['==', '$type', 'Polygon'],
            paint: {
              'fill-color': ['case', ['boolean', ['get', 'hovered'], false], '#22c55e', '#15803d'],
              'fill-opacity': ['case', ['boolean', ['get', 'hovered'], false], 0.36, 0.22]
            }
          });
        }
        if (!this.map.getLayer(FRONT_BUFFER_LINE_LAYER_ID)) {
          this.map.addLayer({
            id: FRONT_BUFFER_LINE_LAYER_ID,
            type: 'line',
            source: FRONT_BUFFER_SOURCE_ID,
            filter: ['==', '$type', 'Polygon'],
            paint: {
              'line-color': '#15803d',
              'line-width': 2,
              'line-dasharray': [2, 1.5]
            }
          });
        }
        if (!this.map.getLayer(FRONT_EDGE_LINE_LAYER_ID)) {
          this.map.addLayer({
            id: FRONT_EDGE_LINE_LAYER_ID,
            type: 'line',
            source: FRONT_BUFFER_SOURCE_ID,
            filter: ['all', ['==', '$type', 'LineString'], ['!=', ['get', 'preview'], true]],
            paint: {
              'line-color': ['case', ['boolean', ['get', 'hovered'], false], '#fde047', '#f59e0b'],
              'line-width': ['case', ['boolean', ['get', 'hovered'], false], 5, 3.5]
            }
          });
        }
        if (!this.map.getLayer(FRONT_EDGE_PREVIEW_LAYER_ID)) {
          this.map.addLayer({
            id: FRONT_EDGE_PREVIEW_LAYER_ID,
            type: 'line',
            source: FRONT_BUFFER_SOURCE_ID,
            filter: ['all', ['==', '$type', 'LineString'], ['==', ['get', 'preview'], true]],
            paint: {
              'line-color': '#f59e0b',
              'line-width': 3.5,
              'line-dasharray': [2, 2]
            }
          });
        }
        if (!this.map.getSource(CADASTRE_LOT_SOURCE_ID)) {
          this.map.addSource(CADASTRE_LOT_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(CADASTRE_LOT_FILL_LAYER_ID)) {
          this.map.addLayer({
            id: CADASTRE_LOT_FILL_LAYER_ID,
            type: 'fill',
            source: CADASTRE_LOT_SOURCE_ID,
            paint: {
              'fill-color': '#d97706',
              'fill-opacity': 0.06
            }
          });
        }
        if (!this.map.getLayer(CADASTRE_LOT_LINE_LAYER_ID)) {
          this.map.addLayer({
            id: CADASTRE_LOT_LINE_LAYER_ID,
            type: 'line',
            source: CADASTRE_LOT_SOURCE_ID,
            paint: {
              'line-color': '#d97706',
              'line-width': 2,
              'line-dasharray': [4, 2]
            }
          });
        }
        if (!this.map.getSource(RIPARIAN_CONFLICT_SOURCE_ID)) {
          this.map.addSource(RIPARIAN_CONFLICT_SOURCE_ID, {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          });
        }
        if (!this.map.getLayer(RIPARIAN_CONFLICT_FILL_LAYER_ID)) {
          this.map.addLayer({
            id: RIPARIAN_CONFLICT_FILL_LAYER_ID,
            type: 'fill',
            source: RIPARIAN_CONFLICT_SOURCE_ID,
            paint: {
              'fill-color': '#dc2626',
              'fill-opacity': 0.55
            }
          });
        }
        if (!this.map.getLayer(RIPARIAN_CONFLICT_LINE_LAYER_ID)) {
          this.map.addLayer({
            id: RIPARIAN_CONFLICT_LINE_LAYER_ID,
            type: 'line',
            source: RIPARIAN_CONFLICT_SOURCE_ID,
            paint: {
              'line-color': '#991b1b',
              'line-width': 2.5
            }
          });
        }
        this._updateTrenchGeoJSON();
        this._updateConstraintsGeoJSON();
      } catch (_) {}
    };

    if (this.map.isStyleLoaded && this.map.isStyleLoaded()) {
      addLayers();
    } else if (typeof this.map.once === 'function') {
      this.map.once('load', addLayers);
    }
  }

  _updateTrenchGeoJSON() {
    if (!this.map || typeof this.map.getSource !== 'function') return;
    const src = this.map.getSource(TRENCH_SOURCE_ID);
    if (!src) return;

    const routes = computeTrenchRoutes(
      this.homePoint,
      this.context.panelPolygons,
      this.config.trenchTopology,
      this.trenchWaypoints
    );
    const features = routes.segments.map((seg, idx) => ({
      type: 'Feature',
      id: idx + 1,
      properties: { kind: seg.kind, meters: Math.round(seg.meters) },
      geometry: {
        type: 'LineString',
        coordinates: [seg.from, seg.to]
      }
    }));

    src.setData({ type: 'FeatureCollection', features });
    return routes;
  }

  _updateLiveDragBadge(routes) {
    if (!this.isOpen || !this.bodyEl || !routes) return;
    const badge = this.bodyEl.querySelector('.cost-trench-badge');
    if (badge) {
      badge.textContent = `${Math.round(routes.totalMeters)} m (dragging...)`;
    }
  }

  _updateConstraintsGeoJSON() {
    if (!this.map || typeof this.map.getSource !== 'function') return;
    const empty = { type: 'FeatureCollection', features: [] };
    const show = Boolean(this.isOpen && this.showConstraintsOverlay);

    const wSrc = this.map.getSource(WETLANDS_SOURCE_ID);
    if (wSrc) {
      wSrc.setData(show && this.siteConstraints?.wetlands?.geojson ? this.siteConstraints.wetlands.geojson : empty);
    }
    const sSrc = this.map.getSource(STREAMS_SOURCE_ID);
    if (sSrc) {
      sSrc.setData(show && this.siteConstraints?.hydrography?.geojson ? this.siteConstraints.hydrography.geojson : empty);
    }
    const fSrc = this.map.getSource(FRONT_BUFFER_SOURCE_ID);
    if (fSrc) {
      const showRoad = this.isOpen || this.forceShowRoadOverlay || this.isPickingRoadEdge;
      if (!showRoad) {
        fSrc.setData(empty);
      } else {
        const features = [];
        const zones = this.latestEstimate?.permitReadiness?.frontBufferZones
          || computeFrontBufferZones(this.context.contextPolygon, {
            frontEdgeIndex: this.frontEdgeIndex,
            roadEdges: this.roadEdges
          });
        for (const z of zones) {
          features.push({
            type: 'Feature',
            properties: {
              kind: 'front_wooded_buffer',
              hovered: Boolean(this.hoveredRoadEdgeId && z.id === this.hoveredRoadEdgeId)
            },
            geometry: { type: 'Polygon', coordinates: [z.polygon] }
          });
        }
        const edges = this.getRoadEdges();
        for (const re of edges) {
          if (Array.isArray(re.coords) && re.coords.length >= 2) {
            features.push({
              type: 'Feature',
              properties: {
                kind: 'road_edge',
                hovered: Boolean(this.hoveredRoadEdgeId && re.id === this.hoveredRoadEdgeId),
                preview: false
              },
              geometry: { type: 'LineString', coordinates: re.coords }
            });
          }
        }
        if (this.isPickingRoadEdge && this.roadDrawStartPt && this.roadDrawHoverPt) {
          features.push({
            type: 'Feature',
            properties: { kind: 'road_edge', preview: true, hovered: false },
            geometry: { type: 'LineString', coordinates: [this.roadDrawStartPt, this.roadDrawHoverPt] }
          });
        }
        fSrc.setData({ type: 'FeatureCollection', features });
      }
    }
    const rSrc = this.map.getSource(RIPARIAN_CONFLICT_SOURCE_ID);
    if (rSrc) {
      const conflictGeo = this.isOpen ? this.latestEstimate?.permitReadiness?.riparianConflictGeoJSON : null;
      rSrc.setData(conflictGeo && Array.isArray(conflictGeo.features) ? conflictGeo : empty);
    }
    const cSrc = this.map.getSource(CADASTRE_LOT_SOURCE_ID);
    if (cSrc) {
      const cadGeo = this.isOpen ? this.siteConstraints?.cadastre?.geojson : null;
      cSrc.setData(cadGeo && Array.isArray(cadGeo.features) ? cadGeo : empty);
    }
  }

  _syncWaypointMarkers() {
    for (const m of this.waypointMarkers) {
      m.remove();
    }
    this.waypointMarkers = [];
    if (!this.map || !this.homePoint || this.trenchWaypoints.length === 0) return;

    this.trenchWaypoints.forEach((pt, idx) => {
      const dotEl = document.createElement('div');
      dotEl.className = 'trench-waypoint-marker';
      dotEl.title = `Trench bend #${idx + 1} (drag to move, right-click to remove)`;
      dotEl.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        const next = this.trenchWaypoints.filter((_, i) => i !== idx);
        this.setTrenchWaypoints(next);
      });
      const marker = new maplibregl.Marker({ element: dotEl, draggable: true })
        .setLngLat(pt)
        .addTo(this.map);

      marker.on('drag', () => {
        const ll = marker.getLngLat();
        this.trenchWaypoints[idx] = [ll.lng, ll.lat];
        const routes = this._updateTrenchGeoJSON();
        this._updateLiveDragBadge(routes);
      });
      marker.on('dragend', () => {
        const ll = marker.getLngLat();
        const next = this.trenchWaypoints.map((w, i) => (i === idx ? [ll.lng, ll.lat] : w));
        this.setTrenchWaypoints(next);
      });
      this.waypointMarkers.push(marker);
    });
  }

  _syncHomeMarkerAndTrench() {
    if (!this.map) return;

    if (this.homePoint) {
      if (!this.homeMarker) {
        const pinEl = document.createElement('div');
        pinEl.className = 'home-tiein-marker';
        pinEl.title = 'Home / Main Electrical Panel (drag to move)';
        pinEl.innerHTML = `
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
            <path d="M3 9.5L12 3l9 6.5V20a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5z"></path>
            <polyline points="9 21 9 12 15 12 15 21"></polyline>
          </svg>
          <span>Home</span>
        `;
        this.homeMarker = new maplibregl.Marker({ element: pinEl, draggable: true })
          .setLngLat(this.homePoint)
          .addTo(this.map);

        this.homeMarker.on('drag', () => {
          const ll = this.homeMarker.getLngLat();
          this.homePoint = [ll.lng, ll.lat];
          const routes = this._updateTrenchGeoJSON();
          this._updateLiveDragBadge(routes);
        });
        this.homeMarker.on('dragend', () => {
          const ll = this.homeMarker.getLngLat();
          this.setHomePoint([ll.lng, ll.lat]);
        });
      } else {
        this.homeMarker.setLngLat(this.homePoint);
      }
    } else if (this.homeMarker) {
      this.homeMarker.remove();
      this.homeMarker = null;
    }

    this._syncWaypointMarkers();
    this._ensureMapLayers();
    this._updateTrenchGeoJSON();
  }

  async _refreshConstraintsIfNeeded(force = false) {
    const bbox = this.context.bbox;
    if (!Array.isArray(bbox) || bbox.length < 4) return;
    const clearingPolygons = (this.context.shadeOverrides || [])
      .filter((ov) => ov?.type === 'remove_canopy' && Array.isArray(ov.polygon) && ov.polygon.length >= 3)
      .map((ov) => ov.polygon);
    const alreadyClearedPolygons = (this.context.shadeOverrides || [])
      .filter((ov) => ov?.type === 'already_cleared' && Array.isArray(ov.polygon) && ov.polygon.length >= 3)
      .map((ov) => ov.polygon);
    const panelPolygons = Array.isArray(this.context.panelPolygons) ? this.context.panelPolygons : [];

    const key = JSON.stringify({
      bbox: bbox.map((v) => Number(v).toFixed(5)),
      home: this.homePoint ? this.homePoint.map((v) => Number(v).toFixed(5)) : null,
      waypoints: hashPointsSignature(this.trenchWaypoints),
      panels: hashPolygonsSignature(panelPolygons),
      clearing: hashPolygonsSignature(clearingPolygons),
      alreadyCleared: hashPolygonsSignature(alreadyClearedPolygons),
      lot: hashPolygonsSignature(this.context.contextPolygon ? [this.context.contextPolygon] : [])
    });
    if (!force && key === this._lastConstraintsKey) return;
    this._lastConstraintsKey = key;

    if (this._constraintsAbort) {
      this._constraintsAbort.abort();
    }
    const ctrl = new AbortController();
    this._constraintsAbort = ctrl;
    this.isLoadingConstraints = true;
    this.recomputeAndRender();

    const prevCover = this.siteConstraints?.ecoforestry?.cover_code || null;

    try {
      const data = await fetchSiteConstraints(
        {
          bbox,
          home_point: this.homePoint || undefined,
          trench_waypoints: this.trenchWaypoints.length ? this.trenchWaypoints : undefined,
          panel_polygons: panelPolygons.length ? panelPolygons : undefined,
          clearing_polygons: clearingPolygons.length ? clearingPolygons : undefined,
          already_cleared_polygons: alreadyClearedPolygons.length ? alreadyClearedPolygons : undefined,
          context_polygon: Array.isArray(this.context.contextPolygon) && this.context.contextPolygon.length >= 3
            ? this.context.contextPolygon
            : undefined
        },
        ctrl.signal
      );
      if (this._constraintsAbort !== ctrl) return;
      this.siteConstraints = data;
      this._updateConstraintsGeoJSON();

      // If MRNF Carte écoforestière resolved a new cover_code (e.g. 'conifer' vs 'hardwood'),
      // refresh the 12-month simulation so winter canopy phenology reflects the real forest stand!
      const nextCover = data?.ecoforestry?.cover_code || null;
      if (nextCover && nextCover !== prevCover && this.isOpen) {
        this._refreshAnnualIfNeeded();
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    } finally {
      if (this._constraintsAbort === ctrl) {
        this.isLoadingConstraints = false;
        this.recomputeAndRender();
      }
    }
  }

  async _refreshAnnualIfNeeded(force = false) {
    const solarBbox = this.context.solarBbox || this.context.bbox;
    if (!Array.isArray(solarBbox) || solarBbox.length < 4 || !(this.context.installedDcKw > 0)) {
      return;
    }

    const pv = this.context.pvConfig || {};
    const panelPolygons = Array.isArray(this.context.panelPolygons) && this.context.panelPolygons.length > 0
      ? this.context.panelPolygons
      : (this.context.polygon ? [this.context.polygon] : []);
    const overrides = (this.context.shadeOverrides || []).map((ov) => ({
      type: ov.type,
      ...(ov.polygon ? { polygon: ov.polygon } : { center: ov.center, radius_m: ov.radius_m }),
      ...(ov.building ? { building: ov.building } : {})
    }));
    const forestCoverType = this.siteConstraints?.ecoforestry?.cover_code || null;

    const key = JSON.stringify({
      bbox: solarBbox.map((v) => Number(v).toFixed(5)),
      polys: hashPolygonsSignature(panelPolygons),
      mode: this.context.deploymentMode,
      eff: pv.moduleEfficiency ?? null,
      derate: pv.systemDerate ?? null,
      gcr: pv.gcr ?? null,
      canopy: pv.includeTreeCanopy ?? true,
      canopyMode: pv.canopyMode || 'seasonal',
      forestCover: forestCoverType,
      overrides: hashOverridesSignature(overrides),
      tiltStrategy: this.config.tiltStrategy,
      snowLossMode: this.config.snowLossMode
    });

    if (!force && key === this._lastAnnualKey && (this.annualSimulation || this.isLoadingAnnual)) {
      return;
    }
    this._lastAnnualKey = key;

    if (!force && this._annualCache.has(key)) {
      this.annualSimulation = this._annualCache.get(key);
      this.annualError = null;
      this.isLoadingAnnual = false;
      this.recomputeAndRender();
      return;
    }

    if (this._annualAbort) {
      this._annualAbort.abort();
    }
    const ctrl = new AbortController();
    this._annualAbort = ctrl;
    this.isLoadingAnnual = true;
    this.annualError = null;
    this.recomputeAndRender();

    try {
      const payload = {
        bbox: {
          min_lon: solarBbox[0],
          min_lat: solarBbox[1],
          max_lon: solarBbox[2],
          max_lat: solarBbox[3]
        },
        polygon: panelPolygons.length === 1 ? panelPolygons[0] : undefined,
        polygons: panelPolygons.length > 1 ? panelPolygons : undefined,
        year: 2026,
        time_step_minutes: 20,
        deployment_mode: this.context.deploymentMode || 'ground_mount',
        module_efficiency: pv.moduleEfficiency,
        system_derate: pv.systemDerate,
        gcr: pv.gcr,
        include_tree_canopy: pv.includeTreeCanopy !== undefined ? pv.includeTreeCanopy : true,
        canopy_mode: pv.canopyMode || 'seasonal',
        shade_overrides: overrides,
        tilt_strategy: this.config.tiltStrategy || 'fixed_annual',
        snow_loss_mode: this.config.snowLossMode || 'natural',
        forest_cover_type: forestCoverType || undefined
      };
      const data = await runAnnualSimulation(payload, ctrl.signal);
      if (this._annualAbort !== ctrl) return;
      this.annualSimulation = data;
      this._annualCache.set(key, data);
      if (this._annualCache.size > 16) {
        const oldest = this._annualCache.keys().next().value;
        this._annualCache.delete(oldest);
      }
      this.annualError = null;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (this._annualAbort === ctrl) {
        this.annualError = err?.message || 'Unable to compute 12-month yield';
      }
    } finally {
      if (this._annualAbort === ctrl) {
        this.isLoadingAnnual = false;
        this.recomputeAndRender();
      }
    }
  }

  recomputeAndRender() {
    this.latestEstimate = estimateSystemCost({
      ...this.context,
      homePoint: this.homePoint,
      trenchWaypoints: this.trenchWaypoints,
      frontEdgeIndex: this.frontEdgeIndex,
      roadEdges: this.roadEdges,
      siteConstraints: this.siteConstraints,
      annualSimulation: this.annualSimulation,
      config: this.config
    });

    this.onCostUpdated(this.latestEstimate);
    if (!this.isOpen) return;
    const prevScroll = this.bodyEl ? this.bodyEl.scrollTop : 0;
    this._renderBody(this.latestEstimate);
    if (this.bodyEl) {
      this.bodyEl.scrollTop = prevScroll;
    }
  }

  _updateConfig(patch) {
    const needsAnnualRefresh = (
      ('tiltStrategy' in patch && patch.tiltStrategy !== this.config.tiltStrategy) ||
      ('snowLossMode' in patch && patch.snowLossMode !== this.config.snowLossMode)
    );
    this.config = { ...this.config, ...patch };
    this._saveConfig();
    this._updateTrenchGeoJSON();
    if (needsAnnualRefresh && this.isOpen) {
      this._refreshAnnualIfNeeded();
    }
    this.recomputeAndRender();
  }

  _renderMonthlyChartSvg(est) {
    const months = est.monthlyProfile;
    if (!Array.isArray(months) || months.length !== 12) return '';

    const width = 356;
    const height = 108;
    const padL = 6;
    const padR = 6;
    const padT = 10;
    const padB = 18;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const maxVal = Math.max(
      10,
      ...months.map((m) => Math.max(m.solarKwh, m.loadKwh))
    );

    const slotW = plotW / 12;
    const barW = Math.max(10, slotW - 7);

    const bars = months.map((m, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const barH = Math.max(2, (m.solarKwh / maxVal) * plotH);
      const x = cx - barW / 2;
      const y = padT + plotH - barH;
      const netSign = m.netKwh >= 0 ? '+' : '';
      const tip = escapeHtml(
        `${m.label}: ${m.solarKwh.toLocaleString()} kWh solar vs ${m.loadKwh.toLocaleString()} kWh est. QC load (${netSign}${m.netKwh.toLocaleString()} kWh) · ${m.shadeLossPct.toFixed(0)}% shade · ${m.snowLossPct.toFixed(0)}% snow · ${m.tiltDeg}° tilt`
      );
      return `
        <g class="cost-chart-bar-group">
          <title>${tip}</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" class="cost-chart-bar" />
          <text x="${cx.toFixed(1)}" y="${(height - 4).toFixed(1)}" text-anchor="middle" class="cost-chart-label">${escapeHtml(m.label.slice(0, 1))}</text>
        </g>
      `;
    }).join('');

    const loadPoints = months.map((m, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const ly = padT + plotH - (m.loadKwh / maxVal) * plotH;
      return `${cx.toFixed(1)},${ly.toFixed(1)}`;
    }).join(' ');

    const loadDots = months.map((m, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const ly = padT + plotH - (m.loadKwh / maxVal) * plotH;
      const dotTip = escapeHtml(`${m.label} Est. Usage: ${m.loadKwh.toLocaleString()} kWh`);
      return `<circle cx="${cx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.3" class="cost-chart-load-dot"><title>${dotTip}</title></circle>`;
    }).join('');

    return `
      <svg class="cost-monthly-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="12-month simulated solar production versus Quebec residential load">
        <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" class="cost-chart-axis" />
        <line x1="${padL}" y1="${padT + plotH * 0.5}" x2="${width - padR}" y2="${padT + plotH * 0.5}" class="cost-chart-grid" />
        ${bars}
        <polyline points="${loadPoints}" fill="none" class="cost-chart-load-line" />
        ${loadDots}
      </svg>
    `;
  }

  _renderBody(est) {
    const hasSystem = this.context.installedDcKw > 0 && this.context.panelCount > 0;
    const geo = this.siteConstraints?.geology_estimate || null;
    const eco = this.siteConstraints?.ecoforestry || null;
    const wetlands = this.siteConstraints?.wetlands || null;
    const hydro = this.siteConstraints?.hydrography || null;
    const terrain = this.siteConstraints?.terrain || null;
    const cfg = this.config;
    const autoHomeCandidate = !this.homePoint ? this._findAutoDetectHomePoint() : null;

    const foundationLabels = {
      helical_piles: 'Helical Piles',
      concrete_piers: 'Concrete Piers',
      rock_anchors: 'Rock Anchors'
    };

    const elevDeltaStr = est.trenchElevationDeltaM !== 0
      ? ` · ${est.trenchElevationDeltaM > 0 ? '+' : ''}${est.trenchElevationDeltaM.toFixed(1)} m elev`
      : '';
    const clearingSub = est.clearingAvgHeightM > 0
      ? `${Math.round(est.clearingAreaM2).toLocaleString()} m² · ${est.clearingAvgHeightM.toFixed(1)} m canopy`
      : `${Math.round(est.clearingAreaM2).toLocaleString()} m²`;
    const rackingSub = est.arrayAvgSlopeDeg > 0
      ? `${est.snowLoadKpa.toFixed(1)} kPa snow · ${est.arrayAvgSlopeDeg.toFixed(1)}° slope`
      : `${est.snowLoadKpa.toFixed(1)} kPa snow load`;
    const bendNote = this.trenchWaypoints.length > 0 ? `, ${this.trenchWaypoints.length} bend${this.trenchWaypoints.length > 1 ? 's' : ''}` : '';

    const rows = [
      ['Solar Modules', `${this.context.panelCount} panels · ${this.context.installedDcKw.toFixed(1)} kWp`, est.breakdown.modules],
      ['Inverters & BOS', `${this.context.acCapacityKw.toFixed(1)} kW AC (nominal)`, est.breakdown.inverters],
      ['Snow-Rated Racking', rackingSub, est.breakdown.racking],
      ...(est.breakdown.foundations > 0 ? [['Foundations', foundationLabels[est.resolvedFoundation] || est.resolvedFoundation, est.breakdown.foundations]] : []),
      ...(est.breakdown.battery > 0 ? [['Off-Grid Battery Bank', `${cfg.batteryKwh} kWh LiFePO₄`, est.breakdown.battery]] : []),
      ...(est.clearingAreaM2 > 0 ? [['Tree Clearing (Removed)', clearingSub, est.breakdown.treeClearing]] : []),
      ...(est.trenchMeters > 0 ? [
        ['Trenching & Conduit', `${Math.round(est.trenchMeters)} m 3D (${cfg.trenchTopology}${bendNote}${elevDeltaStr})`, est.breakdown.trenching],
        ['Feeder Wire & Combiner', `${est.feederSizing.gaugeLabel} · ${est.feederSizing.voltageV}V (${est.feederSizing.actualDropPct}% drop)`, est.breakdown.feederWire]
      ] : []),
      ...(est.breakdown.serviceUpgrade > 0 ? [['Service Panel Upgrade', est.resolvedServiceUpgrade.toUpperCase(), est.breakdown.serviceUpgrade]] : []),
      ['Labour, CMEQ & Permits', `${cfg.softCostPct}% soft costs`, est.breakdown.softCosts]
    ];

    const geoPillText = eco?.available && eco?.deposit_code
      ? `MRNF ${eco.deposit_code} (${geo?.bedrock_risk || 'low'} rock${eco.trench_deposit_code && eco.trench_deposit_code !== eco.deposit_code ? ` · trench ${eco.trench_deposit_code}` : ''})`
      : (geo ? `${geo.zone} (${geo.bedrock_risk} rock)` : 'Terrain zone pending');

    const wetlandPillText = wetlands
      ? (wetlands.available
        ? (wetlands.detected
          ? (wetlands.direct_conflict ? `Wetland conflict (${wetlands.conflict_targets.join(' & ')})` : `Wetland nearby (${wetlands.count})`)
          : 'No MELCCFP wetlands')
        : 'Wetlands API unavailable')
      : 'Checking wetlands...';

    const hydroPillText = hydro
      ? (hydro.available
        ? (hydro.stream_detected
          ? (hydro.direct_conflict ? `15m stream conflict (${hydro.conflict_targets.join(' & ')})` : `GRHQ stream nearby (${hydro.count})`)
          : 'No GRHQ streams')
        : 'GRHQ API unavailable')
      : 'Checking streams...';

    this.bodyEl.innerHTML = `
      ${!hasSystem ? `
        <div class="cost-empty-banner">
          Draw or load a solar array area to calculate a live Quebec cost estimate.
        </div>
      ` : `
        <div class="cost-kpi-grid">
          <div class="cost-kpi-card is-primary">
            <span class="cost-kpi-label">Est. Net Cost</span>
            <strong class="cost-kpi-value">${formatCad(est.netCost)}</strong>
            <span class="cost-kpi-sub">${est.costPerWattDc.toFixed(2)} $/W DC</span>
          </div>
          <div class="cost-kpi-card">
            <span class="cost-kpi-label">${est.yieldSource === 'simulated_12mo' ? '12-Mo LiDAR Yield' : 'Est. Annual Yield'}</span>
            <strong class="cost-kpi-value">${est.estimatedAnnualKwh.toLocaleString()} kWh</strong>
            <span class="cost-kpi-sub">${est.specificYield.toLocaleString()} kWh/kWp · ${formatCad(est.annualSavingsCad)}/yr</span>
          </div>
          <div class="cost-kpi-card">
            <span class="cost-kpi-label">Payback (Rate D)</span>
            <strong class="cost-kpi-value">${est.projection25Yr.escalatedPaybackYears ? `${est.projection25Yr.escalatedPaybackYears} yrs` : (est.paybackYears ? `${est.paybackYears} yrs` : '—')}</strong>
            <span class="cost-kpi-sub">${est.projection25Yr.netProfit25YrCad >= 0 ? `25-yr: +${formatCad(est.projection25Yr.netProfit25YrCad)}` : `25-yr: ${formatCad(est.projection25Yr.netProfit25YrCad)}`}</span>
          </div>
        </div>

        <!-- Stage 3: 12-Month Climatology Yield & 25-Year ROI -->
        <div class="cost-section cost-annual-section">
          <div class="cost-section-title">
            <span>12-Month Yield &amp; 25-Yr ROI</span>
            ${this.isLoadingAnnual
              ? '<span class="cost-loading-tag">Simulating 12 months...</span>'
              : (this.annualSimulation
                ? `<span class="cost-annual-badge">${escapeHtml(this.annualSimulation.climate_zone)}</span>`
                : `<button type="button" class="cost-retry-btn" id="cost-run-annual-btn">Run 12-Mo Sim</button>`)}
          </div>
          <div class="cost-annual-controls">
            ${this.context.deploymentMode !== 'rooftop' ? `
              <div class="cost-segmented">
                <button type="button" class="cost-seg-btn ${cfg.tiltStrategy === 'fixed_annual' ? 'active' : ''}" data-cfg="tiltStrategy" data-val="fixed_annual">Fixed${this.annualSimulation ? ` (${this.annualSimulation.fixed_tilt_deg}°)` : ''}</button>
                <button type="button" class="cost-seg-btn ${cfg.tiltStrategy === 'seasonal_monthly' ? 'active' : ''}" data-cfg="tiltStrategy" data-val="seasonal_monthly">Seasonal Tilt</button>
              </div>
            ` : ''}
            <div class="cost-segmented">
              <button type="button" class="cost-seg-btn ${cfg.snowLossMode === 'natural' ? 'active' : ''}" data-cfg="snowLossMode" data-val="natural">Natural Snow</button>
              <button type="button" class="cost-seg-btn ${cfg.snowLossMode === 'cleared' ? 'active' : ''}" data-cfg="snowLossMode" data-val="cleared">Snow Cleared</button>
            </div>
          </div>
          ${est.monthlyProfile.length === 12 ? `
            <div class="cost-chart-wrap">
              ${this._renderMonthlyChartSvg(est)}
              <div class="cost-chart-legend">
                <span><i class="cost-swatch-solar"></i>Simulated Solar (kWh)</span>
                <span><i class="cost-swatch-load"></i>Est. QC Demand (${est.selfSufficiencyPct}% offset)</span>
              </div>
            </div>
            <div class="cost-roi-strip">
              <div class="cost-roi-cell">
                <span>Site Shade Loss</span>
                <strong>${est.annualShadeLossPct.toFixed(1)}%</strong>
              </div>
              <div class="cost-roi-cell">
                <span>Winter Snow Loss</span>
                <strong>${est.annualSnowLossKwh.toLocaleString()} kWh</strong>
              </div>
              <div class="cost-roi-cell">
                <span>25-Yr Savings (${cfg.rateEscalationPct}%/yr)</span>
                <strong>${formatCad(est.projection25Yr.savings25YrCad)}</strong>
              </div>
            </div>
          ` : (this.annualError ? `
            <div class="cost-annual-note">12-month simulation unavailable (${escapeHtml(this.annualError)}). Showing regional estimate.</div>
          ` : `
            <div class="cost-annual-note">Computing 12-month 3D HRDEM LiDAR terrain, canopy phenology &amp; Quebec cloud/snow yield...</div>
          `)}
        </div>
      `}

      <!-- Home Tie-In & Trench Routing -->
      <div class="cost-section">
        <div class="cost-section-title">Home Tie-In &amp; Trench Run</div>
        <div class="cost-home-row">
          <button type="button" class="btn btn-sm ${this.isPickingHome ? 'active' : ''}" id="cost-pick-home-btn">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path d="M3 9.5L12 3l9 6.5V20a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5z"></path>
            </svg>
            <span>${this.isPickingHome ? 'Click Map...' : (this.homePoint ? 'Move Home' : 'Set Home Pin')}</span>
          </button>
          ${autoHomeCandidate ? `<button type="button" class="btn btn-sm" id="cost-autodetect-home-btn" title="Place Home pin at your Geology-marked house">Use Geology</button>` : ''}
          ${this.homePoint ? `<button type="button" class="btn btn-sm ${this.isPickingWaypoint ? 'active' : ''}" id="cost-add-bend-btn" title="Add a bend to route trench around wetlands or rock">${this.isPickingWaypoint ? 'Click Bend...' : '+ Bend'}</button>` : ''}
          ${this.trenchWaypoints.length > 0 ? `<button type="button" class="btn btn-sm" id="cost-clear-bends-btn" title="Remove all trench bends">Clear Bends</button>` : ''}
          ${this.homePoint ? `<button type="button" class="btn btn-sm" id="cost-clear-home-btn" title="Remove Home pin">Clear</button>` : ''}
          <span class="cost-trench-badge">
            ${this.homePoint
              ? `${Math.round(est.trenchMeters)} m · ${escapeHtml(est.feederSizing.gaugeLabel)}`
              : 'No trench run set'}
          </span>
        </div>
        ${this.homePoint && this.context.panelPolygons.length > 1 ? `
          <div class="cost-inline-control">
            <span>Multi-array trench:</span>
            <div class="cost-segmented">
              <button type="button" class="cost-seg-btn ${cfg.trenchTopology === 'shared' ? 'active' : ''}" data-cfg="trenchTopology" data-val="shared">Shared Trunk</button>
              <button type="button" class="cost-seg-btn ${cfg.trenchTopology === 'separate' ? 'active' : ''}" data-cfg="trenchTopology" data-val="separate">Separate Runs</button>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Quebec Open Data Site Intelligence -->
      <div class="cost-section">
        <div class="cost-section-title">
          <span>Québec Open Data Site Check</span>
          ${this.isLoadingConstraints
            ? '<span class="cost-loading-tag">Querying Données Québec...</span>'
            : ((wetlands?.detected || hydro?.stream_detected)
              ? `<label class="cost-overlay-toggle"><input type="checkbox" id="cost-overlay-toggle" ${this.showConstraintsOverlay ? 'checked' : ''} /><span>Show on map</span></label>`
              : '')}
        </div>
        <div class="cost-opendata-pills">
          <span class="cost-data-pill ${(geo?.bedrock_risk === 'high' || geo?.trench_bedrock_risk === 'high') ? 'is-warn' : 'is-ok'}" title="${escapeHtml(geo?.note || '')}">
            🪨 ${escapeHtml(geoPillText)}
          </span>
          ${eco?.available && eco?.cover_type ? `
            <span class="cost-data-pill">
              🌲 ${escapeHtml(eco.cover_type)}${eco.species_group ? ` · ${escapeHtml(eco.species_group)}` : ''}
            </span>
          ` : ''}
          ${terrain?.dem_available ? `
            <span class="cost-data-pill ${est.arrayAvgSlopeDeg >= 12 ? 'is-warn' : 'is-ok'}">
              ⛰️ ${est.arrayAvgSlopeDeg.toFixed(1)}° array slope${escapeHtml(elevDeltaStr)}
            </span>
          ` : ''}
          <span class="cost-data-pill ${wetlands?.direct_conflict ? 'is-warn' : (wetlands?.detected ? '' : 'is-ok')}">
            🌿 ${escapeHtml(wetlandPillText)}
          </span>
          <span class="cost-data-pill ${hydro?.direct_conflict ? 'is-warn' : (hydro?.stream_detected ? '' : 'is-ok')}">
            💧 ${escapeHtml(hydroPillText)}
          </span>
          ${this.siteConstraints?.cadastre?.detected ? `
            <span class="cost-data-pill is-ok" title="Official MRNF Cadastre du Québec (allégé) parcel detected at site">
              🏷️ Lot ${escapeHtml(this.siteConstraints.cadastre.lot_number || 'Detected')} · ${Math.round(this.siteConstraints.cadastre.area_m2 || 0).toLocaleString()} m²
            </span>
          ` : ''}
          <a class="cost-data-pill cost-infolot-link" href="https://appli.foncier.gouv.qc.ca/Infolot/" target="_blank" rel="noopener noreferrer" title="Verify official Cadastre du Québec lot boundaries & municipal setbacks on MRNF Infolot">
            📐 Cadastre (Infolot ↗)
          </a>
        </div>
      </div>

      <!-- Quebec Tree-Cutting & Solar Permit Readiness -->
      ${this._renderPermitReadinessSection(est)}

      <!-- Primary System Options -->
      <div class="cost-section">
        <div class="cost-section-title">System &amp; Incentives</div>
        <div class="cost-controls-grid">
          <label class="cost-field">
            <span>Architecture</span>
            <select id="cost-system-type">
              <option value="grid_tied" ${cfg.systemType === 'grid_tied' ? 'selected' : ''}>Grid-Tied (Net Metering)</option>
              <option value="off_grid" ${cfg.systemType === 'off_grid' ? 'selected' : ''}>Off-Grid (+ Battery)</option>
            </select>
          </label>
          <label class="cost-field">
            <span>Foundation</span>
            <select id="cost-foundation-type">
              <option value="auto" ${cfg.foundationType === 'auto' ? 'selected' : ''}>Auto (${escapeHtml(foundationLabels[est.resolvedFoundation])})</option>
              <option value="helical_piles" ${cfg.foundationType === 'helical_piles' ? 'selected' : ''}>Helical Piles</option>
              <option value="concrete_piers" ${cfg.foundationType === 'concrete_piers' ? 'selected' : ''}>Concrete Piers</option>
              <option value="rock_anchors" ${cfg.foundationType === 'rock_anchors' ? 'selected' : ''}>Rock Anchors</option>
            </select>
          </label>
          <label class="cost-field">
            <span>Feeder Cable</span>
            <select id="cost-feeder-combo">
              <option value="ac|aluminum" ${cfg.feederType === 'ac' && cfg.conductorMaterial === 'aluminum' ? 'selected' : ''}>AC · Aluminum</option>
              <option value="ac|copper" ${cfg.feederType === 'ac' && cfg.conductorMaterial === 'copper' ? 'selected' : ''}>AC · Copper</option>
              <option value="dc|aluminum" ${cfg.feederType === 'dc' && cfg.conductorMaterial === 'aluminum' ? 'selected' : ''}>DC 600V Strings · Al</option>
              <option value="dc|copper" ${cfg.feederType === 'dc' && cfg.conductorMaterial === 'copper' ? 'selected' : ''}>DC 600V Strings · Cu</option>
            </select>
          </label>
          <label class="cost-field">
            <span>Service Panel</span>
            <select id="cost-service-upgrade">
              <option value="auto" ${cfg.serviceUpgrade === 'auto' ? 'selected' : ''}>Auto (${escapeHtml(est.resolvedServiceUpgrade.toUpperCase())})</option>
              <option value="none" ${cfg.serviceUpgrade === 'none' ? 'selected' : ''}>No Upgrade</option>
              <option value="200a" ${cfg.serviceUpgrade === '200a' ? 'selected' : ''}>200A Upgrade ($4.5k)</option>
              <option value="400a" ${cfg.serviceUpgrade === '400a' ? 'selected' : ''}>400A / 3-Ph ($18.5k)</option>
            </select>
          </label>
          <label class="cost-field">
            <span>Annual Usage (kWh/yr)</span>
            <input type="number" id="cost-annual-usage" min="1000" max="500000" step="1000" value="${cfg.annualUsageKwh}" />
          </label>
          ${cfg.systemType === 'off_grid' ? `
            <label class="cost-field">
              <span>Battery Bank (kWh)</span>
              <input type="number" id="cost-battery-kwh" min="5" max="300" step="5" value="${cfg.batteryKwh}" />
            </label>
          ` : ''}
        </div>
        <div class="cost-checkbox-row">
          <label class="cost-checkbox">
            <input type="checkbox" id="cost-apply-logisvert" ${cfg.applyLogisVert ? 'checked' : ''} />
            <span>Hydro-Québec LogisVert ($1k/kW, max 40%)</span>
          </label>
          <label class="cost-checkbox">
            <input type="checkbox" id="cost-include-taxes" ${cfg.includeTaxes ? 'checked' : ''} />
            <span>GST + QST (14.975%)</span>
          </label>
        </div>
      </div>

      <!-- Itemized Breakdown -->
      ${hasSystem ? `
        <div class="cost-section">
          <div class="cost-section-title">Itemized Cost Breakdown</div>
          <div class="cost-table">
            ${rows.map(([label, sub, amt]) => `
              <div class="cost-row">
                <div class="cost-row-info">
                  <span class="cost-row-label">${escapeHtml(label)}</span>
                  <span class="cost-row-sub">${escapeHtml(sub)}</span>
                </div>
                <span class="cost-row-amt">${formatCad(amt)}</span>
              </div>
            `).join('')}
            <div class="cost-row is-divider">
              <span class="cost-row-label">Subtotal (Pre-Tax)</span>
              <span class="cost-row-amt">${formatCad(est.subtotalPreTax)}</span>
            </div>
            ${cfg.includeTaxes ? `
              <div class="cost-row">
                <span class="cost-row-label">GST + QST (14.975%)</span>
                <span class="cost-row-amt">${formatCad(est.taxesCost)}</span>
              </div>
            ` : ''}
            ${est.logisVertGrant > 0 ? `
              <div class="cost-row is-grant">
                <span class="cost-row-label">Hydro-Québec LogisVert Grant</span>
                <span class="cost-row-amt">${formatCad(-est.logisVertGrant)}</span>
              </div>
            ` : ''}
            <div class="cost-row is-total">
              <span class="cost-row-label">Estimated Net Cost</span>
              <span class="cost-row-amt">${formatCad(est.netCost)}</span>
            </div>
          </div>
        </div>
      ` : ''}

      <!-- Alerts -->
      ${est.alerts.length > 0 ? `
        <div class="cost-section">
          <div class="cost-section-title">Site &amp; Grid Considerations</div>
          <div class="cost-alerts">
            ${est.alerts.map((a) => `
              <div class="cost-alert is-${escapeHtml(a.level)}">
                <strong>${escapeHtml(a.title)}</strong>
                <span>${escapeHtml(a.detail)}</span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <!-- Advanced Editable Unit Rates -->
      <div class="cost-section">
        <button type="button" class="cost-advanced-toggle" id="cost-advanced-toggle">
          <span>Customize Unit Rates (CAD)</span>
          <span>${this.showAdvancedRates ? '▴' : '▾'}</span>
        </button>
        ${this.showAdvancedRates ? `
          <div class="cost-controls-grid cost-advanced-grid">
            <label class="cost-field">
              <span>Modules ($/W DC)</span>
              <input type="number" step="0.05" min="0.1" data-rate="moduleCostPerWatt" value="${cfg.moduleCostPerWatt}" />
            </label>
            <label class="cost-field">
              <span>Inverters ($/W AC)</span>
              <input type="number" step="0.05" min="0.05" data-rate="inverterCostPerWattAc" value="${cfg.inverterCostPerWattAc}" />
            </label>
            <label class="cost-field">
              <span>Ground Racking ($/panel)</span>
              <input type="number" step="10" min="50" data-rate="groundRackingPerPanel" value="${cfg.groundRackingPerPanel}" />
            </label>
            <label class="cost-field">
              <span>Soil Trench ($/m)</span>
              <input type="number" step="5" min="10" data-rate="trenchSoilPerMeter" value="${cfg.trenchSoilPerMeter}" />
            </label>
            <label class="cost-field">
              <span>Rock Trench ($/m)</span>
              <input type="number" step="10" min="50" data-rate="trenchRockPerMeter" value="${cfg.trenchRockPerMeter}" />
            </label>
            <label class="cost-field">
              <span>Tree Clearing ($/m²)</span>
              <input type="number" step="1" min="0" data-rate="clearingPerM2" value="${cfg.clearingPerM2}" />
            </label>
            <label class="cost-field">
              <span>Soft Costs (%)</span>
              <input type="number" step="1" min="0" max="60" data-rate="softCostPct" value="${cfg.softCostPct}" />
            </label>
            <label class="cost-field">
              <span>HQ Escalation (%/yr)</span>
              <input type="number" step="0.5" min="0" max="12" data-rate="rateEscalationPct" value="${cfg.rateEscalationPct}" />
            </label>
            <label class="cost-field">
              <span>Rate D Tier 1 ($/kWh)</span>
              <input type="number" step="0.002" min="0.01" max="0.5" data-rate="rateDTier1" value="${cfg.rateDTier1}" />
            </label>
            <label class="cost-field">
              <span>Rate D Tier 2 ($/kWh)</span>
              <input type="number" step="0.002" min="0.01" max="0.5" data-rate="rateDTier2" value="${cfg.rateDTier2}" />
            </label>
            <div class="cost-field cost-reset-wrap">
              <span>Defaults</span>
              <button type="button" class="btn btn-sm" id="cost-reset-rates-btn">Reset Rates</button>
            </div>
          </div>
        ` : ''}
      </div>
    `;

    this._bindBodyInputs();
  }

  _bindBodyInputs() {
    this.bodyEl.querySelector('#cost-run-annual-btn')?.addEventListener('click', () => {
      this._refreshAnnualIfNeeded(true);
    });
    this.bodyEl.querySelector('#cost-pick-home-btn')?.addEventListener('click', () => {
      this.startPickingHome();
    });
    this.bodyEl.querySelector('#cost-autodetect-home-btn')?.addEventListener('click', () => {
      const pt = this._findAutoDetectHomePoint();
      if (pt) {
        this.setHomePoint(pt);
        this.showToast('Home pin placed on your Geology-marked structure', 'success', 3000);
      }
    });
    this.bodyEl.querySelector('#cost-add-bend-btn')?.addEventListener('click', () => {
      this.startPickingWaypoint();
    });
    this.bodyEl.querySelector('#cost-clear-bends-btn')?.addEventListener('click', () => {
      this.setTrenchWaypoints([]);
    });
    this.bodyEl.querySelector('#cost-clear-home-btn')?.addEventListener('click', () => {
      this.setHomePoint(null);
    });
    this.bodyEl.querySelector('#cost-overlay-toggle')?.addEventListener('change', (e) => {
      this.showConstraintsOverlay = e.target.checked;
      this._updateConstraintsGeoJSON();
    });
    this.bodyEl.querySelectorAll('.cost-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-cfg');
        const val = btn.getAttribute('data-val');
        if (key && val) this._updateConfig({ [key]: val });
      });
    });
    this.bodyEl.querySelector('#cost-system-type')?.addEventListener('change', (e) => {
      this._updateConfig({ systemType: e.target.value });
    });
    this.bodyEl.querySelector('#cost-foundation-type')?.addEventListener('change', (e) => {
      this._updateConfig({ foundationType: e.target.value });
    });
    this.bodyEl.querySelector('#cost-feeder-combo')?.addEventListener('change', (e) => {
      const [feederType, conductorMaterial] = e.target.value.split('|');
      this._updateConfig({ feederType, conductorMaterial });
    });
    this.bodyEl.querySelector('#cost-service-upgrade')?.addEventListener('change', (e) => {
      this._updateConfig({ serviceUpgrade: e.target.value });
    });
    this.bodyEl.querySelector('#cost-annual-usage')?.addEventListener('change', (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val > 0) this._updateConfig({ annualUsageKwh: val });
    });
    this.bodyEl.querySelector('#cost-battery-kwh')?.addEventListener('change', (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val > 0) this._updateConfig({ batteryKwh: val });
    });
    this.bodyEl.querySelector('#cost-apply-logisvert')?.addEventListener('change', (e) => {
      this._updateConfig({ applyLogisVert: e.target.checked });
    });
    this.bodyEl.querySelector('#cost-include-taxes')?.addEventListener('change', (e) => {
      this._updateConfig({ includeTaxes: e.target.checked });
    });
    this.bodyEl.querySelector('#cost-advanced-toggle')?.addEventListener('click', () => {
      this.showAdvancedRates = !this.showAdvancedRates;
      this.recomputeAndRender();
    });
    this.bodyEl.querySelectorAll('[data-rate]').forEach((input) => {
      input.addEventListener('change', (e) => {
        const key = e.target.getAttribute('data-rate');
        const val = Number(e.target.value);
        if (key && Number.isFinite(val) && val >= 0) {
          this._updateConfig({ [key]: val });
        }
      });
    });
    this.bodyEl.querySelector('#cost-reset-rates-btn')?.addEventListener('click', () => {
      this._updateConfig({ ...DEFAULT_COST_CONFIG });
    });
    this.bodyEl.querySelector('#cost-print-permit-btn')?.addEventListener('click', () => {
      this._openPrintablePermitSummary(this.latestEstimate);
    });
  }

  _renderPermitReadinessSection(est) {
    const pr = est?.permitReadiness;
    if (!pr || (pr.clearingAreaM2 <= 0 && pr.lotAreaM2 <= 0)) {
      return '';
    }

    const statusMap = {
      straightforward: { cls: 'is-ok', label: 'Routine Approval Likely' },
      review_needed: { cls: 'is-warn', label: 'Review Conditions' },
      permit_blocker: { cls: 'is-warn', label: 'Action / Relocate Needed' },
      no_clearing: { cls: '', label: 'No Tree Clearing' }
    };
    const st = statusMap[pr.readinessStatus] || statusMap.no_clearing;
    const lotText = pr.lotAreaM2 > 0
      ? `${pr.lotAreaM2.toLocaleString()} m² (${pr.lotAreaFt2.toLocaleString()} ft²)`
      : 'Draw Shadow Box for lot %';
    const clearingText = pr.clearingAreaM2 > 0
      ? `${pr.clearingAreaM2.toLocaleString()} m²${pr.lotAreaM2 > 0 ? ` (${pr.clearingPctOfLot}% of lot)` : ''}`
      : '0 m²';
    const setbackText = pr.minClearingSetbackM !== null || pr.minPanelSetbackM !== null
      ? `Setbacks: ${pr.minPanelSetbackM !== null ? `${pr.minPanelSetbackM}m panels` : '—'} · ${pr.minClearingSetbackM !== null ? `${pr.minClearingSetbackM}m clearing` : '—'}`
      : null;

    const riparianBreakdownParts = [];
    if (pr.clearingWetlandOverlapM2 > 0) {
      riparianBreakdownParts.push(`Wetland buffer: ${formatExactM2(pr.clearingWetlandOverlapM2)}`);
    }
    if (pr.clearingStreamOverlapM2 > 0) {
      riparianBreakdownParts.push(`Stream buffer: ${formatExactM2(pr.clearingStreamOverlapM2)}`);
    }
    const riparianDetailTitle = riparianBreakdownParts.length > 0
      ? `${riparianBreakdownParts.join(' · ')} (highlighted in red on map)`
      : 'Clearing overlaps 15 m riparian/wetland buffer';

    const lotLabel = pr.lotSource === 'cadastre' && pr.lotNumber
      ? `Cadastre Lot (${pr.lotNumber})`
      : 'Assumed Lot (Shadow Box)';

    return `
      <div class="cost-section cost-permit-section">
        <div class="cost-section-title">
          <span>Tree-Cutting &amp; Solar Permit Check</span>
          <span class="cost-permit-badge ${st.cls}">${escapeHtml(st.label)}</span>
        </div>
        <div class="cost-permit-grid">
          <div class="cost-permit-stat">
            <span>${escapeHtml(lotLabel)}</span>
            <strong>${escapeHtml(lotText)}</strong>
          </div>
          <div class="cost-permit-stat">
            <span>Solar Corridor Clearing</span>
            <strong>${escapeHtml(clearingText)}</strong>
          </div>
        </div>
        <div class="cost-opendata-pills">
          ${pr.clearingAreaM2 > 0 ? `
            <span class="cost-data-pill ${pr.exceeds1HaThreshold ? 'is-warn' : 'is-ok'}">
              ${pr.exceeds1HaThreshold ? '⚠ >1 ha: Forestry engineer (Prescription sylvicole) req.' : '✓ Under 1 ha MRC cap (No forestry engineer)'}
            </span>
            <span class="cost-data-pill ${pr.riparianClear ? 'is-ok' : 'is-warn'}" title="${escapeHtml(pr.riparianClear ? 'Clearing is outside 15 m GRHQ watercourse & MELCCFP wetland buffers' : riparianDetailTitle)}">
              ${pr.riparianClear
                ? '✓ Clear of 15 m stream & wetland buffers'
                : `⚠ Clearing overlaps 15 m buffer${pr.clearingRiparianOverlapM2 > 0 ? `: ${formatExactM2(pr.clearingRiparianOverlapM2)}` : ''}`}
            </span>
            ${pr.panelRiparianOverlapM2 > 0 ? `
              <span class="cost-data-pill is-warn" title="Solar array footprint intersecting 15 m riparian/wetland buffer (highlighted in red on map)">
                ⚠ Panels in 15 m buffer: ${formatExactM2(pr.panelRiparianOverlapM2)}
              </span>
            ` : ''}
            <span class="cost-data-pill ${pr.hasSteepSlopeRisk ? 'is-warn' : 'is-ok'}">
              ${pr.hasSteepSlopeRisk ? `⚠ Steep clearing slope (${pr.maxSlopePct.toFixed(0)}% max, ${pr.steepAreaPct.toFixed(0)}% >30%)` : `✓ Clearing grade OK (${pr.maxSlopePct.toFixed(0)}% max vs 30% limit)`}
            </span>
            ${pr.roadEdgeCount > 0 ? `
              <span class="cost-data-pill ${pr.frontBufferConflict ? 'is-warn' : 'is-ok'}">
                ${pr.frontBufferConflict ? '⚠ Intrudes into 15 m front wooded buffer' : `✓ Behind 15 m front wooded buffer (${pr.roadEdgeCount} road edge${pr.roadEdgeCount > 1 ? 's' : ''})`}
              </span>
            ` : `
              <span class="cost-data-pill" title="Set road edges from the Edit menu → Road Edges">
                Road edges not set
              </span>
            `}
            ${pr.likelyMatureDbh ? `
              <span class="cost-data-pill">
                🪵 Canopy ≥5 m (≥10 cm DHP): Certificat d'autorisation req.
              </span>
            ` : ''}
          ` : ''}
          ${setbackText ? `<span class="cost-data-pill">${escapeHtml(setbackText)}</span>` : ''}
        </div>
        <div class="cost-permit-actions">
          <button type="button" class="btn btn-sm" id="cost-print-permit-btn" title="Open printable solar & tree-cutting permit summary package">
            📄 Permit Summary
          </button>
        </div>
      </div>
    `;
  }

  _openPrintablePermitSummary(est) {
    if (!est || typeof window === 'undefined') return;
    const pr = est.permitReadiness || {};
    const geo = this.siteConstraints?.geology_estimate || {};
    const eco = this.siteConstraints?.ecoforestry || {};
    const win = window.open('', '_blank', 'width=860,height=780');
    if (!win) {
      this.showToast('Popup blocked — allow popups to open the printable Permit Summary.', 'warning', 3500);
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>LuxTerra Solar &amp; Tree-Clearing Permit Summary</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #18181b; max-width: 780px; margin: 28px auto; padding: 0 20px; line-height: 1.45; }
    h1 { font-size: 1.35rem; margin: 0 0 4px; color: #0f172a; }
    .sub { color: #64748b; font-size: 0.85rem; margin-bottom: 18px; }
    .toolbar { display: flex; gap: 10px; margin-bottom: 18px; }
    button { background: #ea580c; color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0 20px; font-size: 0.88rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; }
    th { background: #f8fafc; color: #475569; font-weight: 600; width: 42%; }
    .note { background: #fff7ed; border: 1px solid #fed7aa; border-radius: 8px; padding: 10px 12px; font-size: 0.83rem; color: #7c2d12; }
    @media print { .toolbar { display: none; } body { margin: 0; } }
  </style>
</head>
<body>
  <div class="toolbar">
    <button onclick="window.print()">Print / Save PDF</button>
  </div>
  <h1>Solar Array &amp; Tree-Cutting Permit Summary (Québec)</h1>
  <div class="sub">Generated by LuxTerra · ${escapeHtml(today)} · Intended for joint municipal <em>Certificat d'autorisation</em> &amp; solar equipment submission</div>

  <table>
    ${this.selectedLocation ? `<tr><th>Property Address / Location</th><td>${escapeHtml(this.selectedLocation.name)}${this.selectedLocation.region && this.selectedLocation.region !== 'Québec' ? `, ${escapeHtml(this.selectedLocation.region)}` : ''}</td></tr>` : ''}
    ${pr.lotNumber ? `<tr><th>Official Cadastre Lot (NO_LOT)</th><td><strong>${escapeHtml(pr.lotNumber)}</strong> (MRNF Cadastre du Québec allégé)</td></tr>` : ''}
    <tr><th>System Capacity</th><td>${this.context.panelCount} modules · ${this.context.installedDcKw.toFixed(1)} kWp DC / ${this.context.acCapacityKw.toFixed(1)} kW AC (${escapeHtml(this.context.deploymentMode)})</td></tr>
    <tr><th>Simulated Annual Production</th><td>${est.estimatedAnnualKwh.toLocaleString()} kWh/yr (${est.specificYield.toLocaleString()} kWh/kWp · ${est.yieldSource === 'simulated_12mo' ? '12-Month 3D HRDEM LiDAR' : 'Regional Estimate'})</td></tr>
    <tr><th>${pr.lotSource === 'cadastre' ? 'Cadastral Lot Area' : 'Assumed Lot Area (Shadow Box)'}</th><td>${pr.lotAreaM2 ? `${pr.lotAreaM2.toLocaleString()} m² (${pr.lotAreaFt2.toLocaleString()} ft² / ${(pr.lotAreaM2 / 10000).toFixed(2)} ha)` : 'Not specified'}</td></tr>
    <tr><th>Proposed Clearing (Déboisement)</th><td>${pr.clearingAreaM2.toLocaleString()} m² (${pr.clearingAreaFt2.toLocaleString()} ft²)${pr.lotAreaM2 > 0 ? ` — <strong>${pr.clearingPctOfLot}% of lot</strong>` : ''}</td></tr>
    <tr><th>MRC 1 ha Forestry Engineer Threshold</th><td>${pr.exceeds1HaThreshold ? 'Exceeds 10,000 m² — Licensed forestry engineer (Prescription sylvicole) likely required' : 'Pass — Under 10,000 m² (1 ha); no Prescription sylvicole required'}</td></tr>
    <tr><th>15 m Riparian &amp; Wetland Buffers</th><td>${pr.riparianClear
      ? 'Pass — Clearing outside 15 m GRHQ watercourse &amp; MELCCFP wetland buffers'
      : `Conflict detected — ${formatExactM2(pr.clearingRiparianOverlapM2)} of clearing overlaps 15 m buffer` +
        `${pr.clearingWetlandOverlapM2 > 0 ? ` (Wetland: ${formatExactM2(pr.clearingWetlandOverlapM2)})` : ''}` +
        `${pr.clearingStreamOverlapM2 > 0 ? ` (Stream: ${formatExactM2(pr.clearingStreamOverlapM2)})` : ''}` +
        `${pr.panelRiparianOverlapM2 > 0 ? ` · Panels in buffer: ${formatExactM2(pr.panelRiparianOverlapM2)}` : ''}`
    }</td></tr>
    <tr><th>HRDEM LiDAR Clearing Grade (&gt;30% limit)</th><td>${pr.maxSlopePct.toFixed(1)}% max slope (${pr.steepAreaPct.toFixed(1)}% of clearing &gt; 30% grade)</td></tr>
    <tr><th>Front Wooded Buffer (Bande boisée avant)</th><td>${pr.roadEdgeCount > 0 ? (pr.frontBufferConflict ? 'Conflict — Clearing intrudes into 15 m front buffer' : 'Pass — Clearing positioned behind 15 m front buffer') : 'Road edges not set'}</td></tr>
    <tr><th>Minimum Lot-Line Setbacks</th><td>Panels: ${pr.minPanelSetbackM !== null ? `${pr.minPanelSetbackM} m` : 'N/A'} · Clearing: ${pr.minClearingSetbackM !== null ? `${pr.minClearingSetbackM} m` : 'N/A'}</td></tr>
    <tr><th>Surficial Geology &amp; Forest Stand</th><td>${escapeHtml(geo.zone || 'Quebec')}${eco.deposit_code ? ` · MRNF ${escapeHtml(eco.deposit_code)}` : ''}${eco.cover_type ? ` · ${escapeHtml(eco.cover_type)}` : ''}</td></tr>
  </table>

  <div class="note">
    <strong>Municipal Submission Note:</strong> Submit this engineered solar layout alongside your tree-cutting application (<em>Certificat d'autorisation</em>) to demonstrate that all clearing is strictly proportional to the authorized solar array and its sun-exposure corridor.
  </div>
</body>
</html>`;
    win.document.open();
    win.document.write(html);
    win.document.close();
  }
}
