/**
 * CostEstimatorPanel Component
 * Interactive Quebec solar cost estimator with:
 * - Draggable "Home / Tie-In" pin on MapLibre & dashed trench route visualization
 * - Live Government of Quebec open-data checks (MELCCFP wetlands, MRNF GRHQ streams, bedrock/snow zone)
 * - CEC voltage-drop wire sizing, tree-clearing cost from Removed canopy polygons,
 *   Hydro-Québec LogisVert grant, GST+QST, and Rate D payback estimate.
 */

import maplibregl from 'maplibre-gl';
import {
  DEFAULT_COST_CONFIG,
  computeTrenchRoutes,
  estimateSystemCost
} from '../utils/costEstimator.js';
import { fetchSiteConstraints } from '../services/api.js';

const COST_CONFIG_STORAGE_KEY = 'luxterra_cost_config_v1';
const HOME_POINT_STORAGE_KEY = 'luxterra_home_point_v1';

const TRENCH_SOURCE_ID = 'luxterra-trench-source';
const TRENCH_LAYER_ID = 'luxterra-trench-line';
const WETLANDS_SOURCE_ID = 'luxterra-wetlands-source';
const WETLANDS_FILL_LAYER_ID = 'luxterra-wetlands-fill';
const WETLANDS_STROKE_LAYER_ID = 'luxterra-wetlands-stroke';
const STREAMS_SOURCE_ID = 'luxterra-streams-source';
const STREAMS_BUFFER_LAYER_ID = 'luxterra-streams-buffer';
const STREAMS_LINE_LAYER_ID = 'luxterra-streams-line';

function formatCad(amount) {
  const n = Math.round(Number(amount) || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toLocaleString('en-CA')}`;
}

export class CostEstimatorPanel {
  constructor(map, options = {}) {
    this.map = map;
    this.showToast = options.showToast || (() => {});
    this.onCostUpdated = options.onCostUpdated || (() => {});

    this.config = this._loadConfig();
    this.homePoint = this._loadHomePoint();
    this.isOpen = false;
    this.isPickingHome = false;
    this.showAdvancedRates = false;
    this.showConstraintsOverlay = true;

    this.context = {
      panelCount: 0,
      installedDcKw: 0,
      acCapacityKw: 0,
      deploymentMode: 'ground_mount',
      panelPolygons: [],
      bbox: null,
      shadeOverrides: [],
      dailyEnergyKwh: 0
    };

    this.siteConstraints = null;
    this.isLoadingConstraints = false;
    this._constraintsAbort = null;
    this._lastConstraintsKey = null;
    this.homeMarker = null;
    this.latestEstimate = null;

    this._onMapClickPickHome = this._onMapClickPickHome.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);

    this.renderShell();
    this._bindEvents();
    this._ensureMapLayers();
    this._syncHomeMarkerAndTrench();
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
  }

  _onKeyDown(e) {
    if (e.key === 'Escape') {
      if (this.isPickingHome) {
        this.stopPickingHome();
      } else if (this.isOpen) {
        this.close();
      }
    }
  }

  open() {
    this.isOpen = true;
    this.el.classList.remove('hidden');
    this._syncHomeMarkerAndTrench();
    this._updateConstraintsGeoJSON();
    this._refreshConstraintsIfNeeded();
    this.recomputeAndRender();
  }

  close() {
    this.isOpen = false;
    this.stopPickingHome();
    this.el.classList.add('hidden');
    this._updateConstraintsGeoJSON();
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  setSimulationContext(nextContext = {}) {
    this.context = { ...this.context, ...nextContext };
    this._syncHomeMarkerAndTrench();
    if (this.isOpen) {
      this._refreshConstraintsIfNeeded();
    }
    this.recomputeAndRender();
  }

  setHomePoint(point) {
    if (Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
      this.homePoint = [Number(point[0]), Number(point[1])];
    } else {
      this.homePoint = null;
    }
    this._saveHomePoint();
    this._syncHomeMarkerAndTrench();
    this._refreshConstraintsIfNeeded(true);
    this.recomputeAndRender();
  }

  startPickingHome() {
    if (this.isPickingHome) {
      this.stopPickingHome();
      return;
    }
    this.isPickingHome = true;
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = 'crosshair';
    }
    this.map.on('click', this._onMapClickPickHome);
    this.showToast('Click the map to place your Home / electrical tie-in point (Esc to cancel)', 'info', 4000);
    this.recomputeAndRender();
  }

  stopPickingHome() {
    if (!this.isPickingHome) return;
    this.isPickingHome = false;
    if (this.map?.getCanvas) {
      this.map.getCanvas().style.cursor = '';
    }
    this.map.off('click', this._onMapClickPickHome);
    this.recomputeAndRender();
  }

  _onMapClickPickHome(e) {
    if (!this.isPickingHome || !e?.lngLat) return;
    this.stopPickingHome();
    this.setHomePoint([e.lngLat.lng, e.lngLat.lat]);
    this.showToast('Home tie-in pin placed — drag pin anytime to adjust trench route', 'success', 3500);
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

    const routes = computeTrenchRoutes(this.homePoint, this.context.panelPolygons, this.config.trenchTopology);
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
          this._updateTrenchGeoJSON();
          this.recomputeAndRender();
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

    this._ensureMapLayers();
    this._updateTrenchGeoJSON();
  }

  async _refreshConstraintsIfNeeded(force = false) {
    const bbox = this.context.bbox;
    if (!Array.isArray(bbox) || bbox.length < 4) return;
    const clearingPolygons = (this.context.shadeOverrides || [])
      .filter((ov) => ov?.type === 'remove_canopy' && Array.isArray(ov.polygon) && ov.polygon.length >= 3)
      .map((ov) => ov.polygon);
    const key = JSON.stringify({
      bbox: bbox.map((v) => Number(v).toFixed(4)),
      home: this.homePoint ? this.homePoint.map((v) => Number(v).toFixed(4)) : null,
      clearingCount: clearingPolygons.length
    });
    if (!force && key === this._lastConstraintsKey) return;
    this._lastConstraintsKey = key;

    if (this._constraintsAbort) {
      this._constraintsAbort.abort();
    }
    this._constraintsAbort = new AbortController();
    this.isLoadingConstraints = true;
    this.recomputeAndRender();

    try {
      const data = await fetchSiteConstraints(
        {
          bbox,
          home_point: this.homePoint || undefined,
          panel_polygons: this.context.panelPolygons?.length ? this.context.panelPolygons : undefined,
          clearing_polygons: clearingPolygons.length ? clearingPolygons : undefined
        },
        this._constraintsAbort.signal
      );
      this.siteConstraints = data;
      this._updateConstraintsGeoJSON();
    } catch (err) {
      if (err?.name === 'AbortError') return;
    } finally {
      this.isLoadingConstraints = false;
      this.recomputeAndRender();
    }
  }

  recomputeAndRender() {
    this.latestEstimate = estimateSystemCost({
      ...this.context,
      homePoint: this.homePoint,
      siteConstraints: this.siteConstraints,
      config: this.config
    });

    this.onCostUpdated(this.latestEstimate);
    if (!this.isOpen) return;
    this._renderBody(this.latestEstimate);
  }

  _updateConfig(patch) {
    this.config = { ...this.config, ...patch };
    this._saveConfig();
    this._updateTrenchGeoJSON();
    this.recomputeAndRender();
  }

  _renderBody(est) {
    const hasSystem = this.context.installedDcKw > 0 && this.context.panelCount > 0;
    const geo = this.siteConstraints?.geology_estimate || null;
    const eco = this.siteConstraints?.ecoforestry || null;
    const wetlands = this.siteConstraints?.wetlands || null;
    const hydro = this.siteConstraints?.hydrography || null;
    const terrain = this.siteConstraints?.terrain || null;
    const cfg = this.config;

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

    const rows = [
      ['Solar Modules', `${this.context.panelCount} panels · ${this.context.installedDcKw.toFixed(1)} kWp`, est.breakdown.modules],
      ['Inverters & BOS', `${this.context.acCapacityKw.toFixed(1)} kW AC`, est.breakdown.inverters],
      ['Snow-Rated Racking', rackingSub, est.breakdown.racking],
      ...(est.breakdown.foundations > 0 ? [['Foundations', foundationLabels[est.resolvedFoundation] || est.resolvedFoundation, est.breakdown.foundations]] : []),
      ...(est.breakdown.battery > 0 ? [['Off-Grid Battery Bank', `${cfg.batteryKwh} kWh LiFePO₄`, est.breakdown.battery]] : []),
      ...(est.clearingAreaM2 > 0 ? [['Tree Clearing (Removed)', clearingSub, est.breakdown.treeClearing]] : []),
      ...(est.trenchMeters > 0 ? [
        ['Trenching & Conduit', `${Math.round(est.trenchMeters)} m 3D (${cfg.trenchTopology}${elevDeltaStr})`, est.breakdown.trenching],
        ['Feeder Wire & Combiner', `${est.feederSizing.gaugeLabel} · ${est.feederSizing.voltageV}V (${est.feederSizing.actualDropPct}% drop)`, est.breakdown.feederWire]
      ] : []),
      ...(est.breakdown.serviceUpgrade > 0 ? [['Service Panel Upgrade', est.resolvedServiceUpgrade.toUpperCase(), est.breakdown.serviceUpgrade]] : []),
      ['Labour, CMEQ & Permits', `${cfg.softCostPct}% soft costs`, est.breakdown.softCosts]
    ];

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
            <span class="cost-kpi-label">Est. Annual Yield</span>
            <strong class="cost-kpi-value">${est.estimatedAnnualKwh.toLocaleString()} kWh</strong>
            <span class="cost-kpi-sub">Save ~${formatCad(est.annualSavingsCad)}/yr</span>
          </div>
          <div class="cost-kpi-card">
            <span class="cost-kpi-label">Simple Payback</span>
            <strong class="cost-kpi-value">${est.paybackYears ? `${est.paybackYears} yrs` : '—'}</strong>
            <span class="cost-kpi-sub">Hydro-Québec Rate D</span>
          </div>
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
            <span>${this.isPickingHome ? 'Click Map to Place...' : (this.homePoint ? 'Move Home Pin' : 'Set Home Pin')}</span>
          </button>
          ${this.homePoint ? `<button type="button" class="btn btn-sm" id="cost-clear-home-btn" title="Remove Home pin">Clear</button>` : ''}
          <span class="cost-trench-badge">
            ${this.homePoint
              ? `${Math.round(est.trenchMeters)} m · ${est.feederSizing.gaugeLabel}`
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
          <span class="cost-data-pill ${geo?.bedrock_risk === 'high' ? 'is-warn' : 'is-ok'}" title="${geo?.note || ''}">
            🪨 ${eco?.available && eco?.deposit_code ? `MRNF ${eco.deposit_code} (${geo?.bedrock_risk} rock)` : (geo ? `${geo.zone} (${geo.bedrock_risk} rock)` : 'Terrain zone pending')}
          </span>
          ${eco?.available && eco?.cover_type ? `
            <span class="cost-data-pill">
              🌲 ${eco.cover_type}${eco.species_group ? ` · ${eco.species_group}` : ''}
            </span>
          ` : ''}
          ${terrain?.dem_available ? `
            <span class="cost-data-pill ${est.arrayAvgSlopeDeg >= 12 ? 'is-warn' : 'is-ok'}">
              ⛰️ ${est.arrayAvgSlopeDeg.toFixed(1)}° array slope${elevDeltaStr}
            </span>
          ` : ''}
          <span class="cost-data-pill ${wetlands?.detected ? 'is-warn' : 'is-ok'}">
            🌿 ${wetlands ? (wetlands.available ? (wetlands.detected ? `Wetland: ${wetlands.count} zone(s)` : 'No MELCCFP wetlands') : 'Wetlands API unavailable') : 'Checking wetlands...'}
          </span>
          <span class="cost-data-pill ${hydro?.stream_detected ? 'is-warn' : 'is-ok'}">
            💧 ${hydro ? (hydro.available ? (hydro.stream_detected ? `GRHQ stream (${hydro.count})` : 'No GRHQ streams') : 'GRHQ API unavailable') : 'Checking streams...'}
          </span>
        </div>
      </div>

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
              <option value="auto" ${cfg.foundationType === 'auto' ? 'selected' : ''}>Auto (${foundationLabels[est.resolvedFoundation]})</option>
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
              <option value="dc|aluminum" ${cfg.feederType === 'dc' && cfg.conductorMaterial === 'aluminum' ? 'selected' : ''}>DC 600V · Aluminum</option>
              <option value="dc|copper" ${cfg.feederType === 'dc' && cfg.conductorMaterial === 'copper' ? 'selected' : ''}>DC 600V · Copper</option>
            </select>
          </label>
          <label class="cost-field">
            <span>Service Panel</span>
            <select id="cost-service-upgrade">
              <option value="auto" ${cfg.serviceUpgrade === 'auto' ? 'selected' : ''}>Auto (${est.resolvedServiceUpgrade.toUpperCase()})</option>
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
                  <span class="cost-row-label">${label}</span>
                  <span class="cost-row-sub">${sub}</span>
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
              <div class="cost-alert is-${a.level}">
                <strong>${a.title}</strong>
                <span>${a.detail}</span>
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
    this.bodyEl.querySelector('#cost-pick-home-btn')?.addEventListener('click', () => {
      this.startPickingHome();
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
  }
}
