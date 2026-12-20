/**
 * LuxTerra - Main Application Entrypoint
 * Orchestrates MapLibre viewer, real-time GPU shadow projection, interactive box drawing,
 * 24-hour timeline scrubbing, and real-time PV generation telemetry.
 */

import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';
import { initMap } from './components/MapViewer.js';
import { LayerToggle } from './components/LayerToggle.js';
import { TownSearch } from './components/TownSearch.js';
import { CostEstimatorPanel } from './components/CostEstimatorPanel.js';
import { isQuebecCoordinate } from './services/quebecGeocoder.js';
import { BoxDrawer } from './components/BoxDrawer.js';
import { ShapeToolbar } from './components/ShapeToolbar.js';
import { ShadowCanvasLayer } from './components/ShadowCanvasLayer.js';
import { ShadowRenderer } from './components/ShadowRenderer.js';
import { DateSelector } from './components/DateSelector.js';
import { TimeScrubber } from './components/TimeScrubber.js';
import { PlaybackEngine } from './components/PlaybackEngine.js';
import { PVConfigPanel } from './components/PVConfigPanel.js';
import { SolarDashboard } from './components/SolarDashboard.js';
import { SolarPanel3DLayer } from './components/SolarPanel3DLayer.js';
import { Building3DLayer } from './components/Building3DLayer.js';
import { detectDeploymentModeForPolygons } from './utils/buildingGeometry.js';
import { rasterizePanelShadowMask, base64ToBytes, decodeBitmask } from './utils/maskDecoder.js';
import { computePolygonDimensions, normalizeBboxCoords as normalizeBboxKey, normalizePolygonCoords as normalizePolygonKey } from './utils/geometry.js';
import { runSimulation } from './services/api.js';
import { initTelemetry, recordClientAction, recordFrameRenderMs, recordSimCacheLookup } from './utils/telemetry.js';
import {
  applyCloudCoverToSimulation,
  cloudDirectTransmittance,
  computeCloudWeightedSolarPotential
} from './utils/cloudModel.js';
import { captureSatelliteBaseCanvas, compositeOverlayOnSatellite } from './utils/shapePreview.js';
import {
  loadAppState,
  updateMapState,
  updateLayerState,
  updateSelectionState,
  updateShadeOverridesState,
  updateDateState,
  updateCloudCoverState,
  updateSatelliteLabelsState
} from './utils/stateStorage.js';

void initTelemetry();

const appContainer = document.getElementById('app');
if (appContainer) {
  // Load persisted application state (orientation, zoom, satellite/map, rectangle location)
  const savedState = loadAppState();
  appContainer.innerHTML = `
    <div id="map"></div>
    <div class="top-bar">
      <div class="top-left-column">
        <div class="glass-panel top-command-bar">
          <div class="brand-badge-inline">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <defs>
                <clipPath id="luxterra-brand-clip">
                  <rect x="0.5" y="0.5" width="23" height="23" rx="5.5" />
                </clipPath>
                <linearGradient id="luxterra-brand-sun" x1="0" y1="1" x2="1" y2="0">
                  <stop offset="0%" stop-color="#ea580c" />
                  <stop offset="100%" stop-color="#f59e0b" />
                </linearGradient>
                <linearGradient id="luxterra-brand-lit" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#52525b" />
                  <stop offset="100%" stop-color="#27272a" />
                </linearGradient>
              </defs>
              <rect x="0.5" y="0.5" width="23" height="23" rx="5.5" fill="#fcfbf8" stroke="#d4d4d8" stroke-width="0.9" />
              <g clip-path="url(#luxterra-brand-clip)">
                <circle cx="11.5" cy="9.6" r="5.3" fill="url(#luxterra-brand-sun)" />
                <polygon points="0,24 0,20.5 13,9.2 20,16.5 24,12.5 24,24" fill="#18181b" />
                <polygon points="0,24 0,20.5 13,9.2 12.6,24" fill="url(#luxterra-brand-lit)" />
              </g>
            </svg>
            <span>LuxTerra</span>
          </div>
          <div class="command-divider"></div>
          <div id="shape-toolbar-primary-mount"></div>
          <div class="command-divider"></div>
          <button id="mobile-search-toggle-btn" class="command-nav-btn command-icon-btn mobile-search-toggle-btn" type="button" title="Search Quebec address or town" aria-label="Search">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
          </button>
          <button id="cost-estimator-btn" class="command-nav-btn command-icon-btn" title="System Cost Estimator (Québec CAD)" aria-label="System Cost Estimator">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="1" x2="12" y2="23"></line>
              <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
            </svg>
          </button>
          <button id="settings-cog-btn" class="command-nav-btn command-icon-btn" title="PV System Configuration" aria-label="Settings">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
            </svg>
          </button>
          <div class="account-menu-wrap" id="account-menu-wrap">
            <button id="account-menu-btn" class="command-nav-btn account-menu-btn" type="button" title="Account" aria-label="Account" aria-expanded="false">
              <span class="account-avatar" id="account-avatar">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                  <circle cx="12" cy="7" r="4"></circle>
                </svg>
              </span>
              <span class="account-email-short" id="account-email-short"></span>
            </button>
            <div id="account-menu-popover" class="glass-panel account-menu-popover" hidden>
              <div class="account-popover-header">
                <span class="account-popover-label">Signed in as</span>
                <span class="account-popover-email" id="account-popover-email">Local session</span>
              </div>
              <button id="account-disconnect-btn" class="account-disconnect-btn" type="button" hidden>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
                  <polyline points="16 17 21 12 16 7"></polyline>
                  <line x1="21" y1="12" x2="9" y2="12"></line>
                </svg>
                <span>Disconnect</span>
              </button>
            </div>
          </div>
        </div>
        <div id="shape-toolbar-mount"></div>
      </div>
      <div class="town-search-mount" id="town-search-mount"></div>
      <div class="top-right-controls" id="top-right-controls"></div>
    </div>

    <!-- Notification Toasts -->
    <div class="toast-container" id="toast-container"></div>

    <!-- Bottom Timeline Dock -->
    <div class="bottom-dock" id="bottom-dock">
      <div class="mobile-dock-header" id="mobile-dock-header">
        <div class="mobile-dock-handle" aria-hidden="true"></div>
        <div class="mobile-dock-summary-row">
          <div class="mobile-kpi-group">
            <span class="mobile-kpi-item">AC: <strong id="mobile-kpi-ac" class="mobile-kpi-ac">0.0 kW</strong></span>
            <span class="mobile-kpi-sep">|</span>
            <span class="mobile-kpi-item">Daily: <strong id="mobile-kpi-daily" class="mobile-kpi-daily">0.0 kWh</strong></span>
          </div>
          <div class="mobile-dock-actions">
            <button id="mobile-date-pill-btn" class="btn btn-sm mobile-date-pill" type="button" title="Select Simulation Date">Jun 21 ▾</button>
            <button id="mobile-dock-expand-btn" class="btn btn-sm mobile-dock-expand-btn" type="button" aria-expanded="false" title="Expand Telemetry & Power Curve">⌃</button>
          </div>
        </div>
      </div>
      <div class="timeline-cluster" id="timeline-cluster">
        <div class="energy-metrics-mount" id="energy-metrics-mount"></div>
        <div id="timeline-scrubber-mount" style="width: 100%; display: flex; justify-content: center;"></div>
      </div>
      <div id="date-selector-mount"></div>
    </div>
  `;

  let map;
  try {
    map = initMap('map', {
      center: savedState.map.center,
      zoom: savedState.map.zoom,
      pitch: savedState.map.pitch,
      bearing: savedState.map.bearing,
      activeLayer: savedState.layer,
      satelliteLabels: savedState.satelliteLabels
    });
  } catch (err) {
    console.error('Failed to initialize map:', err);
    const mapEl = document.getElementById('map');
    if (mapEl) {
      mapEl.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:center;height:100%;color:#e2e8f0;font-family:var(--font-sans,sans-serif);padding:24px;text-align:center;">
          <div class="glass-panel" style="padding:20px 24px;max-width:440px;">
            <div style="font-weight:600;margin-bottom:8px;">Map failed to initialize (WebGL unavailable)</div>
            <div id="map-init-error-msg" style="font-size:0.875rem;color:#94a3b8;"></div>
          </div>
        </div>
      `;
      const msgEl = mapEl.querySelector('#map-init-error-msg');
      if (msgEl) {
        msgEl.textContent = err?.message || 'Please enable hardware acceleration / WebGL or reload the browser.';
      }
    }
    throw err;
  }
  const shapeToolbarMount = document.getElementById('shape-toolbar-mount');
  const townSearchMount = document.getElementById('town-search-mount');
  const topRightControls = document.getElementById('top-right-controls');
  const dateSelectorMount = document.getElementById('date-selector-mount');
  const timelineScrubberMount = document.getElementById('timeline-scrubber-mount');
  const energyMetricsMount = document.getElementById('energy-metrics-mount');

  const costEstimatorBtn = document.getElementById('cost-estimator-btn');
  const settingsCogBtn = document.getElementById('settings-cog-btn');
  const accountMenuWrap = document.getElementById('account-menu-wrap');
  const accountMenuBtn = document.getElementById('account-menu-btn');
  const accountMenuPopover = document.getElementById('account-menu-popover');
  const accountAvatarEl = document.getElementById('account-avatar');
  const accountEmailShortEl = document.getElementById('account-email-short');
  const accountPopoverEmailEl = document.getElementById('account-popover-email');
  const accountDisconnectBtn = document.getElementById('account-disconnect-btn');

  const updateAccountMenu = ({ email } = {}) => {
    const isAuthenticated = Boolean(email && email !== 'local@localhost');
    if (accountAvatarEl) {
      if (isAuthenticated) {
        accountAvatarEl.textContent = email.trim().charAt(0).toUpperCase();
        accountAvatarEl.classList.add('is-authenticated');
      } else {
        accountAvatarEl.classList.remove('is-authenticated');
      }
    }
    if (accountEmailShortEl) {
      accountEmailShortEl.textContent = isAuthenticated ? email.split('@')[0] : '';
    }
    if (accountMenuBtn) {
      accountMenuBtn.title = isAuthenticated ? `Signed in as ${email}` : 'Local session';
    }
    if (accountPopoverEmailEl) {
      accountPopoverEmailEl.textContent = isAuthenticated ? email : 'Local session (not signed in)';
    }
    if (accountDisconnectBtn) {
      accountDisconnectBtn.hidden = !isAuthenticated;
    }
  };

  if (accountMenuBtn && accountMenuPopover) {
    const setPopoverOpen = (open) => {
      accountMenuPopover.hidden = !open;
      accountMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      accountMenuBtn.classList.toggle('active', open);
    };
    accountMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setPopoverOpen(accountMenuPopover.hidden);
    });
    document.addEventListener('click', (e) => {
      if (!accountMenuPopover.hidden && accountMenuWrap && !accountMenuWrap.contains(e.target)) {
        setPopoverOpen(false);
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !accountMenuPopover.hidden) {
        setPopoverOpen(false);
      }
    });
  }

  if (accountDisconnectBtn) {
    accountDisconnectBtn.addEventListener('click', () => {
      try {
        localStorage.removeItem('luxterra_saved_views');
        localStorage.removeItem('luxterra_active_view_id');
        localStorage.removeItem('luxterra_app_state');
      } catch (e) {
        // Ignore storage errors
      }
      window.location.assign('/oauth2/sign_out?rd=/');
    });
  }
  let costEstimatorPanel = null;
  const settingsMount = document.createElement('div');
  settingsMount.className = 'settings-card-mount';

  const shadowCanvasLayer = new ShadowCanvasLayer(map);
  const solarPanel3DLayer = new SolarPanel3DLayer();
  const building3DLayer = new Building3DLayer();
  shadowCanvasLayer.setOnOverlayChange((info) => {
    building3DLayer.setOverlaySource(info);
  });

  let isReordering3DLayers = false;
  const addSolarPanelLayer = () => {
    if (isReordering3DLayers) return;
    isReordering3DLayers = true;
    try {
      const beforeId = map.getLayer('draw-box-stroke') ? 'draw-box-stroke' : undefined;
      if (!map.getLayer(building3DLayer.id)) {
        try {
          map.addLayer(building3DLayer, beforeId);
        } catch (err) {
          console.warn('Failed to add Building3DLayer:', err);
        }
      } else if (typeof map.moveLayer === 'function') {
        try { map.moveLayer(building3DLayer.id, beforeId); } catch (_) {}
      }
      if (!map.getLayer(solarPanel3DLayer.id)) {
        try {
          map.addLayer(solarPanel3DLayer, beforeId);
        } catch (err) {
          console.warn('Failed to add SolarPanel3DLayer:', err);
        }
      } else if (typeof map.moveLayer === 'function') {
        try { map.moveLayer(solarPanel3DLayer.id, beforeId); } catch (_) {}
      }
    } finally {
      isReordering3DLayers = false;
    }
  };

  if (map.isStyleLoaded()) {
    addSolarPanelLayer();
  } else {
    map.once('load', addSolarPanelLayer);
  }
  map.on('styledata', addSolarPanelLayer);
  map.on('style.load', addSolarPanelLayer);

  let currentBbox = null;
  let currentPolygon = null;
  let currentPolygons = null;
  let currentContextBbox = null;
  let currentContextPolygon = null;
  let rawSimulationData = null;
  let currentSimulationData = null;
  let dateSelector = null;
  let currentCloudCover = savedState.cloudCover || 0.0;
  let currentChmBytes = null;
  let currentGeologyBytes = null;
  let currentOutsideMaskBytes = null;
  let activeBaseLayer = savedState.layer === 'esri' ? 'esri' : 'osm';
  let baseSimulationConfig = {
    gcr: 1.0,
    moduleEfficiency: 0.20,
    systemDerate: 0.80
  };

  let playbackEngine = null;
  let solarDashboard = null;
  let pendingRenderRafId = null;
  let latestScrubMetric = null;
  let layerToggle = null;
  let layerOverlays = {
    geology: false,
    canopy: false,
    shadows: true,
    potential: false
  };
  let isSolarPotentialMode = false;
  let currentPotentialScale = 'colorblind';
  let potentialLegendEl = null;
  const previewShadowRenderer = new ShadowRenderer();
  let cachedTileBases = { key: null, osm: null, esri: null };
  let thumbPreviewSeq = 0;

  const refreshLayerPreviewThumbnails = async () => {
    if (!layerToggle) return;
    if (!rawSimulationData || !rawSimulationData.metadata?.patch_bounds_wgs84) {
      layerToggle.setOverlayThumbnails({});
      layerToggle.setPrimaryThumbnail(null);
      return;
    }

    const seq = ++thumbPreviewSeq;
    const meta = rawSimulationData.metadata;
    const bounds = meta.patch_bounds_wgs84;
    const key = bounds.map((v) => Number(v).toFixed(5)).join(',');

    if (cachedTileBases.key !== key) {
      cachedTileBases = { key, osm: null, esri: null };
    }

    const curLayer = activeBaseLayer === 'esri' ? 'esri' : 'osm';
    const altLayer = curLayer === 'esri' ? 'osm' : 'esri';

    const [baseCur, baseAlt] = await Promise.all([
      cachedTileBases[curLayer] || captureSatelliteBaseCanvas(bounds, 88, 1.15, curLayer),
      cachedTileBases[altLayer] || captureSatelliteBaseCanvas(bounds, 88, 1.15, altLayer)
    ]);
    if (seq !== thumbPreviewSeq) return;
    if (baseCur) cachedTileBases[curLayer] = baseCur;
    if (baseAlt) cachedTileBases[altLayer] = baseAlt;

    const rows = meta.grid_rows;
    const cols = meta.grid_cols;
    const thumbs = { geology: null, canopy: null, shadows: null, potential: null };

    const ts = rawSimulationData.timeseries || [];
    const activeMetric = (latestScrubMetric && latestScrubMetric.is_daylight && latestScrubMetric.mask_index !== null)
      ? latestScrubMetric
      : ts.find((m) => m.is_daylight && m.mask_index !== null && new Date(m.timestamp).getHours() >= 11) || ts.find((m) => m.is_daylight && m.mask_index !== null);

    let shadowMaskStr = null;
    let shadowCanopyStr = null;
    let shadowShadeStr = null;
    if (activeMetric && rawSimulationData.masks) {
      const mIdx = activeMetric.mask_index;
      shadowMaskStr = (curLayer === 'esri' && rawSimulationData.visual_masks?.[mIdx]) || rawSimulationData.masks[mIdx];
      shadowCanopyStr = (curLayer === 'esri' && rawSimulationData.visual_canopy_masks?.[mIdx])
        || (rawSimulationData.canopy_masks ? rawSimulationData.canopy_masks[mIdx] : null);
      shadowShadeStr = (curLayer === 'esri'
        ? rawSimulationData.canopy_shade_levels?.[mIdx]
        : (rawSimulationData.ground_canopy_shade_levels?.[mIdx] || rawSimulationData.canopy_shade_levels?.[mIdx])) || null;
    }

    const effShadowOpacity = cloudDirectTransmittance(currentCloudCover);

    if (baseCur) {
      if (currentGeologyBytes) {
        const cGeo = previewShadowRenderer.renderComposite({ rows, cols, geologyBytes: currentGeologyBytes });
        thumbs.geology = compositeOverlayOnSatellite(baseCur, cGeo, bounds, 1.0);
      }

      if (currentChmBytes) {
        const cCanopy = previewShadowRenderer.renderComposite({ rows, cols, chmBytes: currentChmBytes });
        thumbs.canopy = compositeOverlayOnSatellite(baseCur, cCanopy, bounds, 1.0);
      }

      if (shadowMaskStr) {
        const cShadow = previewShadowRenderer.renderMask(shadowMaskStr, rows, cols, shadowCanopyStr, null, shadowShadeStr);
        thumbs.shadows = compositeOverlayOnSatellite(baseCur, cShadow, bounds, effShadowOpacity);
      }

      if (currentContextBbox && rawSimulationData.solar_potential) {
        const potBytes = computeCloudWeightedSolarPotential(rawSimulationData.solar_potential, currentCloudCover);
        const cPot = previewShadowRenderer.renderSolarPotential(potBytes, rows, cols, currentPotentialScale);
        thumbs.potential = compositeOverlayOnSatellite(baseCur, cPot, bounds, 1.0);
      }
    }

    let primaryUrl = null;
    if (baseAlt) {
      const showPotential = Boolean(isSolarPotentialMode && currentContextBbox && rawSimulationData.solar_potential);
      const showGeology = Boolean(!showPotential && layerOverlays.geology && currentGeologyBytes);
      const showCanopy = Boolean(!showPotential && layerOverlays.canopy && currentChmBytes);
      const showShadows = Boolean(!showPotential && layerOverlays.shadows && shadowMaskStr);

      if (showPotential) {
        const potBytes = computeCloudWeightedSolarPotential(rawSimulationData.solar_potential, currentCloudCover);
        const cPot = previewShadowRenderer.renderSolarPotential(potBytes, rows, cols, currentPotentialScale);
        primaryUrl = compositeOverlayOnSatellite(baseAlt, cPot, bounds, 1.0);
      } else if (showGeology || showCanopy || showShadows) {
        const altMaskStr = activeMetric && rawSimulationData.masks
          ? ((altLayer === 'esri' && rawSimulationData.visual_masks?.[activeMetric.mask_index]) || rawSimulationData.masks[activeMetric.mask_index])
          : null;
        const altCanopyStr = activeMetric && rawSimulationData.canopy_masks
          ? ((altLayer === 'esri' && rawSimulationData.visual_canopy_masks?.[activeMetric.mask_index]) || rawSimulationData.canopy_masks[activeMetric.mask_index])
          : null;
        const altShadeStr = activeMetric
          ? (altLayer === 'esri'
              ? rawSimulationData.canopy_shade_levels?.[activeMetric.mask_index]
              : (rawSimulationData.ground_canopy_shade_levels?.[activeMetric.mask_index] || rawSimulationData.canopy_shade_levels?.[activeMetric.mask_index]))
          : null;
        const cAlt = previewShadowRenderer.renderComposite({
          rows,
          cols,
          geologyBytes: showGeology ? currentGeologyBytes : null,
          chmBytes: showCanopy ? currentChmBytes : null,
          shadowBase64: showShadows ? altMaskStr : null,
          canopyBase64: showShadows ? altCanopyStr : null,
          canopyShadeBase64: showShadows ? altShadeStr : null,
          shadowOpacity: showShadows ? effShadowOpacity : 0.0
        });
        primaryUrl = compositeOverlayOnSatellite(baseAlt, cAlt, bounds, (showGeology || showCanopy) ? 1.0 : effShadowOpacity);
      } else {
        primaryUrl = compositeOverlayOnSatellite(baseAlt, null, bounds, 1.0);
      }
    }

    if (seq === thumbPreviewSeq) {
      layerToggle.setOverlayThumbnails(thumbs);
      layerToggle.setPrimaryThumbnail(primaryUrl);
    }
  };

  const setPotentialLegendVisible = (visible) => {
    if (!visible) {
      if (potentialLegendEl) {
        potentialLegendEl.style.display = 'none';
      }
      return;
    }
    if (!potentialLegendEl) {
      const el = document.createElement('div');
      el.className = 'glass-panel solar-potential-legend';
      el.innerHTML = `
        <span class="potential-legend-title">Daily Solar Potential</span>
        <span class="potential-legend-val">0</span>
        <div class="potential-legend-bar" title="0 = fully shaded & 0% diffuse sky; 100 = unshaded & 100% diffuse sky"></div>
        <span class="potential-legend-val">100</span>
      `;
      document.body.appendChild(el);
      potentialLegendEl = el;
    }
    const bar = potentialLegendEl.querySelector('.potential-legend-bar');
    if (bar) {
      bar.classList.toggle('is-rainbow', currentPotentialScale === 'rainbow');
    }
    potentialLegendEl.style.display = 'flex';
  };

  const syncLayerAvailability = () => {
    const hasSim = Boolean(rawSimulationData);
    const hasPotential = Boolean(currentContextBbox && rawSimulationData && rawSimulationData.solar_potential);
    if (!hasPotential) {
      isSolarPotentialMode = false;
    }
    if (layerToggle && typeof layerToggle.setOverlayAvailability === 'function') {
      layerToggle.setOverlayAvailability({
        hasSim,
        hasContextBox: Boolean(currentContextBbox),
        hasCanopy: Boolean(currentChmBytes),
        hasGeology: Boolean(currentGeologyBytes),
        hasPotential
      });
      layerOverlays = layerToggle.getOverlays();
      isSolarPotentialMode = Boolean(layerOverlays.potential && hasPotential);
    }
    setPotentialLegendVisible(isSolarPotentialMode);
  };

  const renderScrubFrame = () => {
    pendingRenderRafId = null;
    const renderStartMs = performance.now();
    if (overrideViewMode === 'canopy') {
      shadowCanvasLayer.setShadowOpacity(1.0);
      renderCanopyOnlyFrame();
      recordFrameRenderMs(performance.now() - renderStartMs, 'canopy');
      return;
    }
    const metric = latestScrubMetric;
    if (!metric || !currentSimulationData) return;

    const meta = currentSimulationData.metadata;
    const showPotential = Boolean(isSolarPotentialMode && rawSimulationData?.solar_potential);
    const showGeology = Boolean(!showPotential && layerOverlays.geology && currentGeologyBytes);
    const showCanopy = Boolean(!showPotential && layerOverlays.canopy && currentChmBytes);
    const showShadows = Boolean(!showPotential && layerOverlays.shadows);
    const hasUnderlay = showGeology || showCanopy;

    if (metric.is_daylight && metric.mask_index !== null && currentSimulationData.masks) {
      const effShadowOpacity = cloudDirectTransmittance(currentCloudCover);
      const isSatellite = activeBaseLayer === 'esri';
      const maskStr = isSatellite
        ? ((currentSimulationData.visual_masks && currentSimulationData.visual_masks[metric.mask_index]) || currentSimulationData.masks[metric.mask_index])
        : currentSimulationData.masks[metric.mask_index];
      const canopyMaskStr = isSatellite
        ? ((currentSimulationData.visual_canopy_masks && currentSimulationData.visual_canopy_masks[metric.mask_index]) || (currentSimulationData.canopy_masks ? currentSimulationData.canopy_masks[metric.mask_index] : null))
        : (currentSimulationData.canopy_masks ? currentSimulationData.canopy_masks[metric.mask_index] : null);

      const canopyShadeStr = isSatellite
        ? (currentSimulationData.canopy_shade_levels ? currentSimulationData.canopy_shade_levels[metric.mask_index] : null)
        : ((currentSimulationData.ground_canopy_shade_levels && currentSimulationData.ground_canopy_shade_levels[metric.mask_index])
          || (currentSimulationData.canopy_shade_levels ? currentSimulationData.canopy_shade_levels[metric.mask_index] : null));

      let panelShadowBytes = null;
      if (!showPotential && showShadows && hasUserPanelArea() && solarPanel3DLayer.isVisible() && currentSimulationData.layout) {
        const needed = meta.grid_rows * meta.grid_cols;
        if (!scratchPanelShadowBytes || scratchPanelShadowBytes.length !== needed) {
          scratchPanelShadowBytes = new Uint8Array(needed);
        }
        panelShadowBytes = rasterizePanelShadowMask(
          currentSimulationData.layout,
          metric.solar_azimuth_deg,
          metric.solar_elevation_deg,
          meta.patch_bounds_wgs84,
          meta.grid_rows,
          meta.grid_cols,
          isSatellite ? currentChmBytes : null,
          currentOutsideMaskBytes,
          scratchPanelShadowBytes
        );
      }

      if (!showPotential) {
        if (!hasUnderlay && !showShadows) {
          shadowCanvasLayer.setVisible(false);
        } else {
          shadowCanvasLayer.setVisible(true);
          if (hasUnderlay) {
            shadowCanvasLayer.setShadowOpacity(1.0);
            shadowCanvasLayer.renderComposite({
              rows: meta.grid_rows,
              cols: meta.grid_cols,
              geologyBytes: showGeology ? currentGeologyBytes : null,
              chmBytes: showCanopy ? currentChmBytes : null,
              shadowBase64: showShadows ? maskStr : null,
              canopyBase64: showShadows ? canopyMaskStr : null,
              panelShadowBytes: showShadows ? panelShadowBytes : null,
              canopyShadeBase64: showShadows ? canopyShadeStr : null,
              shadowOpacity: showShadows ? effShadowOpacity : 0.0
            });
          } else {
            shadowCanvasLayer.setShadowOpacity(effShadowOpacity);
            shadowCanvasLayer.renderFrame(maskStr, meta.grid_rows, meta.grid_cols, canopyMaskStr, panelShadowBytes, canopyShadeStr);
          }
        }
      }

      solarPanel3DLayer.updateSunPosition(
        metric.solar_azimuth_deg,
        metric.solar_elevation_deg,
        true,
        maskStr,
        canopyMaskStr,
        meta.patch_bounds_wgs84,
        meta.grid_rows,
        meta.grid_cols,
        metric,
        currentSimulationData.canopy_transmittance !== undefined ? currentSimulationData.canopy_transmittance : (meta.canopy_transmittance || 0.15),
        (!showPotential && showShadows) ? shadowCanvasLayer.getLastDecodedMasks() : null,
        canopyShadeStr
      );
    } else if (currentSimulationData.night_mask) {
      if (!showPotential) {
        if (!hasUnderlay && !showShadows) {
          shadowCanvasLayer.setVisible(false);
        } else {
          shadowCanvasLayer.setVisible(true);
          shadowCanvasLayer.setShadowOpacity(1.0);
          if (hasUnderlay) {
            shadowCanvasLayer.renderComposite({
              rows: meta.grid_rows,
              cols: meta.grid_cols,
              geologyBytes: showGeology ? currentGeologyBytes : null,
              chmBytes: showCanopy ? currentChmBytes : null,
              shadowBase64: showShadows ? currentSimulationData.night_mask : null,
              canopyBase64: showShadows ? currentSimulationData.night_canopy_mask : null,
              shadowOpacity: showShadows ? 1.0 : 0.0
            });
          } else {
            shadowCanvasLayer.renderFrame(
              currentSimulationData.night_mask,
              meta.grid_rows,
              meta.grid_cols,
              currentSimulationData.night_canopy_mask
            );
          }
        }
      }
      solarPanel3DLayer.updateSunPosition(
        metric.solar_azimuth_deg,
        metric.solar_elevation_deg,
        false,
        null,
        null,
        null,
        0,
        0,
        metric
      );
    } else {
      if (!showPotential) {
        if (!hasUnderlay && !showShadows) {
          shadowCanvasLayer.setVisible(false);
        } else {
          shadowCanvasLayer.setVisible(true);
          shadowCanvasLayer.setShadowOpacity(1.0);
          if (hasUnderlay) {
            shadowCanvasLayer.renderComposite({
              rows: meta.grid_rows,
              cols: meta.grid_cols,
              geologyBytes: showGeology ? currentGeologyBytes : null,
              chmBytes: showCanopy ? currentChmBytes : null,
              isFullShade: showShadows,
              shadowOpacity: showShadows ? 1.0 : 0.0,
              polygonCoords: currentPolygon,
              patchBounds: meta.patch_bounds_wgs84
            });
          } else {
            shadowCanvasLayer.renderFullShade(meta.grid_rows, meta.grid_cols, currentPolygon, meta.patch_bounds_wgs84);
          }
        }
      }
      solarPanel3DLayer.updateSunPosition(
        metric.solar_azimuth_deg,
        metric.solar_elevation_deg,
        false,
        null,
        null,
        null,
        0,
        0,
        metric
      );
    }

    if (showPotential) {
      shadowCanvasLayer.setVisible(true);
      shadowCanvasLayer.setShadowOpacity(1.0);
      const potBytes = computeCloudWeightedSolarPotential(rawSimulationData.solar_potential, currentCloudCover);
      shadowCanvasLayer.renderSolarPotential(potBytes, meta.grid_rows, meta.grid_cols, currentPotentialScale);
    }
    recordFrameRenderMs(performance.now() - renderStartMs, showPotential ? 'solar_potential' : (metric.is_daylight ? 'daylight' : 'night'));
  };

  const bottomDock = document.getElementById('bottom-dock');
  const mobileKpiAc = document.getElementById('mobile-kpi-ac');
  const mobileKpiDaily = document.getElementById('mobile-kpi-daily');
  const mobileDatePillBtn = document.getElementById('mobile-date-pill-btn');
  const mobileDockExpandBtn = document.getElementById('mobile-dock-expand-btn');
  const mobileDockHeader = document.getElementById('mobile-dock-header');
  const toggleMobileDock = () => {
    if (!bottomDock) return;
    const expanded = bottomDock.classList.toggle('mobile-expanded');
    if (mobileDockExpandBtn) {
      mobileDockExpandBtn.setAttribute('aria-expanded', String(expanded));
      mobileDockExpandBtn.textContent = expanded ? '⌄' : '⌃';
    }
  };
  if (mobileDockHeader && bottomDock) {
    mobileDockHeader.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      toggleMobileDock();
    });
  }

  const syncMobileKpis = () => {
    if (!solarDashboard) return;
    if (mobileKpiAc && solarDashboard.subAcPowerVal) {
      mobileKpiAc.textContent = solarDashboard.subAcPowerVal.textContent || '0.0 kW';
    }
    if (mobileKpiDaily && solarDashboard.kwhTotal) {
      const kwh = solarDashboard.kwhTotal.textContent || '0.0';
      mobileKpiDaily.textContent = `${kwh} kWh`;
    }
  };

  if (mobileDockExpandBtn && bottomDock) {
    mobileDockExpandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMobileDock();
    });
  }

  function hasUserPanelArea() {
    return Boolean(
      currentBbox || currentPolygon || (Array.isArray(currentPolygons) && currentPolygons.length > 0)
    );
  }

  let isPowerCardOpen = false;

  function syncPowerCurveVisibility() {
    const hasSim = Boolean(currentSimulationData?.timeseries?.length) && !activeSimulationAbort;
    const showCurve = hasUserPanelArea() && hasSim;
    timeScrubber?.setCardEnabled?.(hasSim);
    playbackEngine?.setEnabled?.(hasSim);
    timeScrubber?.setPowerCurveEnabled?.(showCurve);
    if (!hasSim) {
      dateSelector?.closePopover?.();
    }
    const curveMount = timeScrubber?.getPowerCurveMount?.();
    if (curveMount) {
      curveMount.style.display = showCurve ? '' : 'none';
    }
    const powerBtn = timeScrubber?.getPowerButton?.();
    if (powerBtn) {
      powerBtn.classList.toggle('active', Boolean(showCurve && isPowerCardOpen));
      powerBtn.setAttribute('aria-pressed', String(Boolean(showCurve && isPowerCardOpen)));
      powerBtn.disabled = !showCurve;
    }
    if (energyMetricsMount) {
      energyMetricsMount.style.display = showCurve && isPowerCardOpen ? 'flex' : 'none';
    }
  }

  const applyCloudCoverUpdate = (cloudCover) => {
    currentCloudCover = cloudCover;
    if (!rawSimulationData) return;
    const effectiveData = applyCloudCoverToSimulation(rawSimulationData, currentCloudCover);
    currentSimulationData = effectiveData;
    const hasPanels = hasUserPanelArea();
    if (effectiveData.layout && hasPanels) {
      solarPanel3DLayer.setLayout(effectiveData.layout);
    } else {
      solarPanel3DLayer.clear();
    }
    syncPowerCurveVisibility();
    const scaleFactor = solarDashboard ? (solarDashboard.currentScaleFactor || 1.0) : 1.0;
    if (solarDashboard) {
      solarDashboard.setSimulationData(hasPanels ? effectiveData : null, scaleFactor);
    }
    timeScrubber.updateTimeseriesInPlace(
      effectiveData.timeseries,
      effectiveData.daily_summary,
      rawSimulationData?.timeseries || null
    );
    const stepIdx = timeScrubber.currentIndex;
    const activeMetric = effectiveData.timeseries[stepIdx];
    if (activeMetric) {
      if (solarDashboard) {
        solarDashboard.updateTelemetry(activeMetric, stepIdx);
        syncMobileKpis();
      }
      timeScrubber.setPowerValue((activeMetric.power_kw || 0) * scaleFactor);
      latestScrubMetric = activeMetric;
      if (pendingRenderRafId === null) {
        pendingRenderRafId = requestAnimationFrame(renderScrubFrame);
      }
    }
    void refreshLayerPreviewThumbnails();
  };

  const timeScrubber = new TimeScrubber(timelineScrubberMount, (index, metric) => {
    if (playbackEngine) {
      playbackEngine.setCurrentStep(index);
    }
    if (solarDashboard) {
      solarDashboard.updateTelemetry(metric, index);
      syncMobileKpis();
      timeScrubber.setPowerValue((metric?.power_kw || 0) * (solarDashboard.currentScaleFactor || 1.0));
    }

    if (currentSimulationData) {
      latestScrubMetric = metric;
      if (pendingRenderRafId === null) {
        pendingRenderRafId = requestAnimationFrame(renderScrubFrame);
      }
    } else {
      if (pendingRenderRafId !== null) {
        cancelAnimationFrame(pendingRenderRafId);
        pendingRenderRafId = null;
      }
      shadowCanvasLayer.clear();
    }
  }, {
    initialCloudCover: currentCloudCover,
    onCloudCoverChange: (cloudCover) => {
      applyCloudCoverUpdate(cloudCover);
    },
    onCloudCoverCommit: (cloudCover) => {
      updateCloudCoverState(cloudCover);
      recordClientAction('cloud_cover_change', { cloud_cover_pct: Math.round(cloudCover * 100) });
    }
  });

  const dailyEnergyMount = document.createElement('div');
  dailyEnergyMount.className = 'daily-energy-mount';

  solarDashboard = new SolarDashboard(energyMetricsMount, (seekIndex) => {
    timeScrubber.setStep(seekIndex);
  }, {
    chartContainer: timeScrubber.getPowerCurveMount(),
    dailyEnergyContainer: dailyEnergyMount
  });
  timeScrubber.getPowerButton()?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!hasUserPanelArea()) return;
    isPowerCardOpen = !isPowerCardOpen;
    syncPowerCurveVisibility();
  });
  syncPowerCurveVisibility();

  solarPanel3DLayer.setOnPanelHover((panel, breakdown) => {
    if (panel && breakdown) {
      solarDashboard.showPanelTelemetry(panel, breakdown);
    } else {
      solarDashboard.clearPanelTelemetry();
    }
  });

  let hoverRafId = null;
  let pendingHoverPoint = null;
  map.on('mousemove', (e) => {
    if (!solarPanel3DLayer || !solarPanel3DLayer.isVisible()) return;
    if (costEstimatorPanel && (costEstimatorPanel.isPickingHome || costEstimatorPanel.isPickingWaypoint)) {
      return;
    }
    if (map.isMoving() || (boxDrawer && (boxDrawer.isDrawingActive || boxDrawer.isResizing))) {
      pendingHoverPoint = null;
      solarPanel3DLayer.setHoveredPanel(null);
      return;
    }
    pendingHoverPoint = e.point;
    if (hoverRafId !== null) return;
    hoverRafId = requestAnimationFrame(() => {
      hoverRafId = null;
      const pt = pendingHoverPoint;
      if (!pt || !solarPanel3DLayer || !solarPanel3DLayer.isVisible()) return;
      const canvas = map.getCanvas();
      if (!canvas) return;
      const panel = solarPanel3DLayer.findPanelAtPoint(pt.x, pt.y, canvas.clientWidth, canvas.clientHeight);
      solarPanel3DLayer.setHoveredPanel(panel);
    });
  });

  map.on('mouseout', () => {
    if (solarPanel3DLayer) {
      solarPanel3DLayer.setHoveredPanel(null);
    }
  });

  playbackEngine = new PlaybackEngine(
    timeScrubber.getPlaybackMount(),
    (stepIndex) => {
      timeScrubber.setStep(stepIndex);
    },
    {
      speedContainer: timeScrubber.getSpeedMount(),
      onVisualProgress: (fracStep) => {
        timeScrubber.setVisualStep(fracStep);
      }
    }
  );

  const mobileEditBtn = timeScrubber.getMobileEditButton();
  if (mobileEditBtn) {
    mobileEditBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      shapeToolbar?.toggleMobileEdit?.();
    });
  }

  const syncMapRotatedClass = () => {
    const rotated = Math.abs(map.getBearing?.() || 0) > 0.5 || (map.getPitch?.() || 0) > 1;
    document.body.classList.toggle('map-is-rotated', rotated);
  };
  map.on('rotate', syncMapRotatedClass);
  map.on('pitch', syncMapRotatedClass);
  syncMapRotatedClass();

  const pvConfigPanel = new PVConfigPanel(settingsMount, (newConfig) => {
    if (newConfig.potentialScale && newConfig.potentialScale !== currentPotentialScale) {
      currentPotentialScale = newConfig.potentialScale;
      void refreshLayerPreviewThumbnails();
      if (isSolarPotentialMode) {
        setPotentialLegendVisible(true);
        if (latestScrubMetric && currentSimulationData) {
          renderScrubFrame();
        }
      }
      if (
        !currentSimulationData ||
        !baseSimulationConfig ||
        (
          newConfig.deploymentMode === baseSimulationConfig.deploymentMode &&
          newConfig.includeTreeCanopy === baseSimulationConfig.includeTreeCanopy &&
          newConfig.canopyMode === baseSimulationConfig.canopyMode &&
          newConfig.gcr === baseSimulationConfig.gcr &&
          newConfig.moduleEfficiency === baseSimulationConfig.moduleEfficiency &&
          newConfig.systemDerate === baseSimulationConfig.systemDerate
        )
      ) {
        return;
      }
    }
    if (!currentSimulationData || !baseSimulationConfig) return;

    // If deployment mode or canopy settings changed, trigger a fresh simulation
    if (
      newConfig.deploymentMode !== baseSimulationConfig.deploymentMode ||
      newConfig.includeTreeCanopy !== baseSimulationConfig.includeTreeCanopy ||
      newConfig.canopyMode !== baseSimulationConfig.canopyMode
    ) {
      scheduleSimulation(250);
      return;
    }

    // Real-time instantaneous local power recalculation without server roundtrip for slider changes
    const gcrRatio = newConfig.gcr / baseSimulationConfig.gcr;
    const effRatio = newConfig.moduleEfficiency / baseSimulationConfig.moduleEfficiency;
    const prRatio = newConfig.systemDerate / baseSimulationConfig.systemDerate;
    const scaleFactor = gcrRatio * effRatio * prRatio;

    solarDashboard.setScaleFactor(scaleFactor);
    syncMobileKpis();
    syncCostEstimatorContext();
  }, { isModal: true });
  currentPotentialScale = pvConfigPanel.getConfig().potentialScale || 'colorblind';

  const toastContainer = document.getElementById('toast-container');

  function showToast(message, type = 'warning', durationMs = 5000) {
    if (!toastContainer) return;
    const msgStr = (typeof message === 'object' && message !== null)
      ? (message.message || JSON.stringify(message))
      : String(message);

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="8" x2="12" y2="12"></line>
        <line x1="12" y1="16" x2="12.01" y2="16"></line>
      </svg>
      <span class="toast-msg"></span>
    `;
    toast.querySelector('.toast-msg').textContent = msgStr;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, durationMs);
  }

  let currentOverrides = Array.isArray(savedState.shadeOverrides) ? savedState.shadeOverrides : [];
  let lastSimulationKey = null;
  let activeSimulationAbort = null;
  let inFlightSimulationKey = null;
  let scratchPanelShadowBytes = null;
  let latestSimulationSeqId = 0;
  const MAX_SIM_CACHE_SIZE = 24;
  const simulationCache = new Map();

  function getCachedSimulation(key) {
    if (!simulationCache.has(key)) return null;
    const cached = simulationCache.get(key);
    simulationCache.delete(key);
    simulationCache.set(key, cached);
    return cached;
  }

  function setCachedSimulation(key, data) {
    if (simulationCache.has(key)) {
      simulationCache.delete(key);
    }
    simulationCache.set(key, data);
    if (simulationCache.size > MAX_SIM_CACHE_SIZE) {
      const oldestKey = simulationCache.keys().next().value;
      simulationCache.delete(oldestKey);
    }
  }

  function syncCostEstimatorContext(simData = currentSimulationData) {
    if (!costEstimatorPanel) return;
    const hasPanels = hasUserPanelArea();
    const layout = simData?.layout || null;
    const summary = simData?.daily_summary || null;
    const totalPanels = hasPanels ? (layout?.total_panels ?? summary?.total_panels ?? 0) : 0;
    const installedDcKw = hasPanels ? (layout?.installed_dc_kw ?? summary?.installed_dc_kw ?? 0) : 0;
    // Nominal AC inverter capacity (standard 1.25 DC/AC ratio), invariant to the active calendar date
    const acCapacityKw = installedDcKw > 0 ? Number((installedDcKw / 1.25).toFixed(2)) : 0;
    const panelPolygons = hasPanels
      ? (Array.isArray(currentPolygons) && currentPolygons.length > 0
          ? currentPolygons
          : (currentPolygon ? [currentPolygon] : []))
      : [];
    const pvCfg = pvConfigPanel?.getConfig?.() || {};
    costEstimatorPanel.setSimulationContext({
      panelCount: totalPanels,
      installedDcKw,
      acCapacityKw,
      deploymentMode: simData?.metadata?.deployment_mode || pvCfg.deploymentMode || 'ground_mount',
      panelPolygons,
      polygon: hasPanels ? (currentPolygon || null) : null,
      contextPolygon: currentContextPolygon || null,
      solarBbox: hasPanels ? (currentBbox || null) : null,
      bbox: currentContextBbox || (hasPanels ? currentBbox : null) || null,
      shadeOverrides: currentOverrides || [],
      dailyEnergyKwh: hasPanels ? (summary?.total_daily_kwh || summary?.total_energy_kwh || 0) : 0,
      pvConfig: {
        moduleEfficiency: simData?.metadata?.module_efficiency ?? pvCfg.moduleEfficiency,
        systemDerate: simData?.metadata?.system_derate ?? pvCfg.systemDerate,
        gcr: simData?.metadata?.effective_gcr ?? pvCfg.gcr,
        includeTreeCanopy: simData?.metadata?.include_tree_canopy ?? pvCfg.includeTreeCanopy ?? true,
        canopyMode: simData?.metadata?.canopy_mode ?? pvCfg.canopyMode ?? 'seasonal'
      }
    });
  }

  function clearSimulationLoadingUI() {
    const loadingPill = document.getElementById('sim-loading-pill');
    if (loadingPill) {
      loadingPill.remove();
    }
  }

  function applySimulationData(data, simKey) {
    rawSimulationData = data;
    const effectiveData = applyCloudCoverToSimulation(data, currentCloudCover);
    currentSimulationData = effectiveData;
    currentChmBytes = data.chm_base64 ? base64ToBytes(data.chm_base64) : null;
    currentGeologyBytes = data.geology_u8_b64 ? base64ToBytes(data.geology_u8_b64) : null;
    currentOutsideMaskBytes = (data.night_mask && !currentContextBbox)
      ? decodeBitmask(data.night_mask, data.metadata.grid_rows, data.metadata.grid_cols)
      : null;
    baseSimulationConfig = {
      deploymentMode: data.metadata.deployment_mode,
      gcr: data.metadata.effective_gcr,
      moduleEfficiency: data.metadata.module_efficiency,
      systemDerate: data.metadata.system_derate,
      includeTreeCanopy: data.metadata.include_tree_canopy,
      canopyMode: data.metadata.canopy_mode
    };

    shadowCanvasLayer.setPatchBounds(data.metadata.patch_bounds_wgs84);
    const hasPanels = hasUserPanelArea();
    if (hasPanels) {
      solarPanel3DLayer.setLayout(effectiveData.layout);
    } else {
      solarPanel3DLayer.clear();
    }
    syncPowerCurveVisibility();
    syncLayerAvailability();
    void refreshLayerPreviewThumbnails();
    if (!isSolarPotentialMode) {
      shadowCanvasLayer.setVisible(Boolean(layerOverlays.shadows || layerOverlays.geology || layerOverlays.canopy));
    }
    solarDashboard.setSimulationData(hasPanels ? effectiveData : null, 1.0);
    syncMobileKpis();
    syncCostEstimatorContext(effectiveData);
    timeScrubber.setTimeseries(
      effectiveData.timeseries,
      effectiveData.daily_summary,
      rawSimulationData?.timeseries || null
    );
    playbackEngine.setSimulationContext(
      effectiveData.timeseries.length,
      effectiveData.metadata.time_step_minutes,
      timeScrubber.windowStartIdx,
      timeScrubber.windowEndIdx
    );
    lastSimulationKey = simKey;
  }

  function getEffectiveSimulationBbox() {
    if (currentBbox) return currentBbox;
    if (!currentContextBbox) return null;
    const [w, s, e, n] = currentContextBbox;
    const cLon = (w + e) / 2;
    const cLat = (s + n) / 2;
    const dLon = Math.min(0.00006, Math.max(0.00001, (e - w) * 0.08));
    const dLat = Math.min(0.000045, Math.max(0.00001, (n - s) * 0.08));
    return [cLon - dLon, cLat - dLat, cLon + dLon, cLat + dLat];
  }

  function buildSimulationKey(effectiveBbox, date, pvConfig, overrides) {
    return JSON.stringify({
      bbox: normalizeBboxKey(effectiveBbox),
      polygon: normalizePolygonKey(currentPolygon),
      polygons: Array.isArray(currentPolygons) ? currentPolygons.map((p) => normalizePolygonKey(p)) : null,
      contextBbox: normalizeBboxKey(currentContextBbox),
      contextPolygon: normalizePolygonKey(currentContextPolygon),
      date: date,
      deployment_mode: pvConfig.deploymentMode,
      module_efficiency: pvConfig.moduleEfficiency,
      system_derate: pvConfig.systemDerate,
      gcr: pvConfig.gcr,
      include_tree_canopy: pvConfig.includeTreeCanopy,
      canopy_mode: pvConfig.canopyMode,
      shade_overrides: (overrides || []).map((ov) => ({
        type: ov.type,
        ...(ov.polygon ? { polygon: ov.polygon } : { center: ov.center, radius_m: ov.radius_m }),
        ...(ov.building ? { building: ov.building } : {})
      }))
    });
  }

  let pendingSimulationTimer = null;

  function cancelPendingSimulationTimer() {
    if (pendingSimulationTimer !== null) {
      clearTimeout(pendingSimulationTimer);
      pendingSimulationTimer = null;
    }
  }

  function scheduleSimulation(delayMs = 250) {
    const effectiveBbox = getEffectiveSimulationBbox();
    if (!effectiveBbox) return;

    const pvConfig = pvConfigPanel.getConfig();
    const date = dateSelector.getDate();
    const simKey = buildSimulationKey(effectiveBbox, date, pvConfig, currentOverrides);

    // Instant path for already-active or cached states (e.g. rapid Undo/Redo back to a cached snapshot)
    if ((lastSimulationKey === simKey && currentSimulationData) || getCachedSimulation(simKey)) {
      cancelPendingSimulationTimer();
      void triggerSimulation();
      return;
    }

    // Abort any older in-flight simulation immediately and coalesce rapid clicks
    if (activeSimulationAbort && inFlightSimulationKey !== simKey) {
      latestSimulationSeqId++;
      activeSimulationAbort.abort();
      activeSimulationAbort = null;
      inFlightSimulationKey = null;
    }
    cancelPendingSimulationTimer();
    pendingSimulationTimer = setTimeout(() => {
      pendingSimulationTimer = null;
      void triggerSimulation();
    }, delayMs);
  }

  async function triggerSimulation() {
    cancelPendingSimulationTimer();
    const effectiveBbox = getEffectiveSimulationBbox();
    if (!effectiveBbox) return;

    const pvConfig = pvConfigPanel.getConfig();
    const date = dateSelector.getDate();

    const simKey = buildSimulationKey(effectiveBbox, date, pvConfig, currentOverrides);

    if (lastSimulationKey === simKey && currentSimulationData) {
      // Cancel any in-flight request for a different shape (e.g. A -> B in-flight -> back to A)
      // so the stale B response cannot overwrite A when it resolves.
      if (activeSimulationAbort) {
        latestSimulationSeqId++;
        activeSimulationAbort.abort();
        activeSimulationAbort = null;
        inFlightSimulationKey = null;
      }
      clearSimulationLoadingUI();
      syncPowerCurveVisibility();
      return;
    }

    if (inFlightSimulationKey === simKey && activeSimulationAbort) {
      return;
    }

    const seqId = ++latestSimulationSeqId;

    // Cancel any different in-flight request so rapid Undo/Redo (e.g. A -> B -> A)
    // cannot let an older request overwrite the latest selection.
    if (activeSimulationAbort) {
      activeSimulationAbort.abort();
      activeSimulationAbort = null;
      inFlightSimulationKey = null;
    }

    const cachedData = getCachedSimulation(simKey);
    if (cachedData) {
      recordSimCacheLookup(true);
      clearSimulationLoadingUI();
      applySimulationData(cachedData, simKey);
      return;
    }
    recordSimCacheLookup(false);

    const abortController = new AbortController();
    activeSimulationAbort = abortController;
    inFlightSimulationKey = simKey;
    syncPowerCurveVisibility();

    let loadingPill = document.getElementById('sim-loading-pill');
    if (!loadingPill) {
      loadingPill = document.createElement('div');
      loadingPill.id = 'sim-loading-pill';
      loadingPill.className = 'sim-loading-pill';
      loadingPill.innerHTML = `<span class="spinner"></span> <span>Calculating GPU Terrain Shadows & Solar Power...</span>`;
      document.body.appendChild(loadingPill);
    } else {
      loadingPill.style.display = 'flex';
    }

    try {
      const payload = {
        bbox: {
          min_lon: effectiveBbox[0],
          min_lat: effectiveBbox[1],
          max_lon: effectiveBbox[2],
          max_lat: effectiveBbox[3]
        },
        context_bbox: currentContextBbox ? {
          min_lon: currentContextBbox[0],
          min_lat: currentContextBbox[1],
          max_lon: currentContextBbox[2],
          max_lat: currentContextBbox[3]
        } : undefined,
        context_polygon: currentContextPolygon || undefined,
        polygon: currentPolygon || undefined,
        polygons: (Array.isArray(currentPolygons) && currentPolygons.length > 0) ? currentPolygons : undefined,
        date: date,
        time_step_minutes: 1,
        deployment_mode: pvConfig.deploymentMode,
        module_efficiency: pvConfig.moduleEfficiency,
        system_derate: pvConfig.systemDerate,
        gcr: pvConfig.gcr,
        include_tree_canopy: pvConfig.includeTreeCanopy !== undefined ? pvConfig.includeTreeCanopy : true,
        canopy_mode: pvConfig.canopyMode || 'seasonal',
        shade_overrides: currentOverrides.map((ov) => ({
          type: ov.type,
          ...(ov.polygon ? { polygon: ov.polygon } : { center: ov.center, radius_m: ov.radius_m }),
          ...(ov.building ? { building: ov.building } : {})
        }))
      };

      const data = await runSimulation(payload, abortController.signal);
      if (abortController.signal.aborted || seqId !== latestSimulationSeqId) return;
      setCachedSimulation(simKey, data);
      applySimulationData(data, simKey);
    } catch (err) {
      if (err.name === 'AbortError' || seqId !== latestSimulationSeqId) return;
      console.warn('Simulation execution error:', err);
      showToast(err.message, 'warning');
    } finally {
      if (seqId === latestSimulationSeqId || activeSimulationAbort === abortController) {
        if (activeSimulationAbort === abortController) {
          activeSimulationAbort = null;
          inFlightSimulationKey = null;
        }
        if (seqId === latestSimulationSeqId) {
          clearSimulationLoadingUI();
          syncPowerCurveVisibility();
        }
      }
    }
  }

  // Map camera state persistence (orientation: pitch, bearing, center; zoom)
  let cameraSaveTimeout = null;
  const persistCamera = () => {
    try {
      const center = map.getCenter();
      const zoom = map.getZoom();
      const pitch = map.getPitch();
      const bearing = map.getBearing();
      updateMapState({
        center: [Number(center.lng.toFixed(6)), Number(center.lat.toFixed(6))],
        zoom: Number(zoom.toFixed(2)),
        pitch: Number(pitch.toFixed(1)),
        bearing: Number(bearing.toFixed(1))
      });
    } catch (e) {
      // Map may not be fully initialized or already destroyed
    }
  };

  map.on('moveend', persistCamera);
  map.on('rotateend', persistCamera);
  map.on('pitchend', persistCamera);

  map.on('move', () => {
    if (cameraSaveTimeout) clearTimeout(cameraSaveTimeout);
    cameraSaveTimeout = setTimeout(persistCamera, 400);
  });

  window.addEventListener('beforeunload', persistCamera);

  let overrideViewMode = null; // 'canopy' | 'shadow' | null
  let overrideSavedShadowsVisible = true;
  let overrideToggleEl = null;

  function renderCanopyOnlyFrame() {
    if (currentSimulationData && (currentChmBytes || currentGeologyBytes)) {
      const meta = currentSimulationData.metadata;
      const metric = latestScrubMetric;
      const isSatellite = activeBaseLayer === 'esri';
      const hasDaylightMasks = Boolean(metric?.is_daylight && metric.mask_index !== null && currentSimulationData.masks);
      const maskStr = hasDaylightMasks
        ? (isSatellite
          ? ((currentSimulationData.visual_masks && currentSimulationData.visual_masks[metric.mask_index]) || currentSimulationData.masks[metric.mask_index])
          : currentSimulationData.masks[metric.mask_index])
        : null;
      const canopyMaskStr = hasDaylightMasks
        ? (isSatellite
          ? ((currentSimulationData.visual_canopy_masks && currentSimulationData.visual_canopy_masks[metric.mask_index]) || (currentSimulationData.canopy_masks ? currentSimulationData.canopy_masks[metric.mask_index] : null))
          : (currentSimulationData.canopy_masks ? currentSimulationData.canopy_masks[metric.mask_index] : null))
        : null;
      const canopyShadeStr = hasDaylightMasks
        ? (isSatellite
          ? (currentSimulationData.canopy_shade_levels ? currentSimulationData.canopy_shade_levels[metric.mask_index] : null)
          : ((currentSimulationData.ground_canopy_shade_levels && currentSimulationData.ground_canopy_shade_levels[metric.mask_index])
            || (currentSimulationData.canopy_shade_levels ? currentSimulationData.canopy_shade_levels[metric.mask_index] : null)))
        : null;
      let panelShadowBytes = null;
      if (hasDaylightMasks && currentSimulationData.layout) {
        const needed = meta.grid_rows * meta.grid_cols;
        if (!scratchPanelShadowBytes || scratchPanelShadowBytes.length !== needed) {
          scratchPanelShadowBytes = new Uint8Array(needed);
        }
        panelShadowBytes = rasterizePanelShadowMask(
          currentSimulationData.layout,
          metric.solar_azimuth_deg,
          metric.solar_elevation_deg,
          meta.patch_bounds_wgs84,
          meta.grid_rows,
          meta.grid_cols,
          isSatellite ? currentChmBytes : null,
          currentOutsideMaskBytes,
          scratchPanelShadowBytes
        );
      }
      const effShadowOpacity = hasDaylightMasks ? cloudDirectTransmittance(currentCloudCover) : 0.0;

      shadowCanvasLayer.renderComposite({
        rows: meta.grid_rows,
        cols: meta.grid_cols,
        geologyBytes: currentGeologyBytes || null,
        chmBytes: currentChmBytes || null,
        shadowBase64: maskStr,
        canopyBase64: canopyMaskStr,
        panelShadowBytes,
        canopyShadeBase64: canopyShadeStr,
        shadowOpacity: effShadowOpacity
      });
    } else {
      shadowCanvasLayer.clear();
    }
  }

  function ensureOverrideToggleEl() {
    if (overrideToggleEl) return overrideToggleEl;
    const el = document.createElement('div');
    el.id = 'override-view-toggle';
    el.className = 'override-view-toggle';
    el.style.display = 'none';
    el.innerHTML = `
      <span class="override-view-badge"></span>
      <div class="override-view-segmented">
        <button type="button" class="override-view-btn" data-mode="canopy">All Elements</button>
        <button type="button" class="override-view-btn" data-mode="shadow">Shadow View</button>
      </div>
    `;
    el.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    el.querySelectorAll('.override-view-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-mode');
        if (overrideViewMode && mode) {
          applyOverrideViewMode(mode);
        }
      });
    });
    document.body.appendChild(el);
    overrideToggleEl = el;
    return el;
  }

  function applyOverrideViewMode(mode) {
    overrideViewMode = mode;
    if (mode === 'canopy') {
      solarPanel3DLayer.setVisible(true);
      shadowCanvasLayer.setVisible(true);
      boxDrawer.setShapeVisibility(true);
      boxDrawer.setHandlesVisible(false);
      boxDrawer.setFillVisible(false);
      renderCanopyOnlyFrame();
    } else {
      solarPanel3DLayer.setVisible(true);
      shadowCanvasLayer.setVisible(overrideSavedShadowsVisible);
      boxDrawer.setShapeVisibility(true);
      boxDrawer.setHandlesVisible(false);
      boxDrawer.setFillVisible(false);
      if (latestScrubMetric && currentSimulationData) {
        renderScrubFrame();
      } else {
        shadowCanvasLayer.clear();
      }
    }
    if (overrideToggleEl) {
      overrideToggleEl.querySelectorAll('.override-view-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
      });
    }
  }

  function setOverrideToggleVisible(visible, overrideType) {
    const el = ensureOverrideToggleEl();
    if (visible) {
      const badge = el.querySelector('.override-view-badge');
      if (badge) {
        badge.textContent = overrideType === 'to_geology'
          ? 'Mark Geology'
          : overrideType === 'already_cleared'
            ? 'Already Cleared'
            : overrideType === 'building'
              ? 'Add Building'
              : 'Remove Canopy';
        badge.classList.toggle('is-geology', overrideType === 'to_geology');
        badge.classList.toggle('is-cleared', overrideType === 'already_cleared');
        badge.classList.toggle('is-canopy', overrideType === 'remove_canopy');
        badge.classList.toggle('is-building', overrideType === 'building');
      }
      el.style.display = 'flex';
    } else {
      el.style.display = 'none';
    }
  }

  let shapeToolbar = null;
  dateSelector = new DateSelector(dateSelectorMount, savedState.date || '2026-06-21', () => {
    updateDateState(dateSelector.getDate());
    shapeToolbar?.refreshModificationState();
    scheduleSimulation(250);
  }, {
    onOpenChange: (isOpen) => {
      timeScrubber?.setHoverExpansionDisabled?.(isOpen);
    }
  });
  dateSelector.attachTriggerButton(timeScrubber.getDateButton(), timeScrubber.element);
  dateSelector.setMobilePillButton(mobileDatePillBtn);
  if (mobileDatePillBtn) {
    mobileDatePillBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dateSelector.toggleMobilePopover();
    });
  }

  const mobileSearchToggleBtn = document.getElementById('mobile-search-toggle-btn');
  const townSearchMountEl = document.getElementById('town-search-mount');
  if (mobileSearchToggleBtn && townSearchMountEl) {
    mobileSearchToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = document.body.classList.toggle('mobile-search-open');
      mobileSearchToggleBtn.classList.toggle('active', open);
      if (open) {
        townSearchMountEl.querySelector('input')?.focus?.();
      }
    });
    document.addEventListener('pointerdown', (e) => {
      if (!document.body.classList.contains('mobile-search-open')) return;
      if (!townSearchMountEl.contains(e.target) && !mobileSearchToggleBtn.contains(e.target)) {
        document.body.classList.remove('mobile-search-open');
        mobileSearchToggleBtn.classList.remove('active');
      }
    });
  }

  const boxDrawer = new BoxDrawer(map, null, (selection) => {
    if (selection && (selection.bbox || selection.contextBbox)) {
      document.body.classList.add('has-active-shape');
      document.body.classList.remove('mobile-search-open');
      mobileSearchToggleBtn?.classList.remove('active');
      currentBbox = selection.bbox || null;
      currentPolygon = selection.polygon || null;
      currentPolygons = selection.polygons || (selection.polygon ? [selection.polygon] : null);
      building3DLayer?.setRooftopPanelPolygons?.(currentPolygons || []);
      if (currentPolygons && currentPolygons.length > 0 && pvConfigPanel) {
        const autoMode = detectDeploymentModeForPolygons(currentPolygons, currentOverrides);
        pvConfigPanel.setMode(autoMode, { silent: true });
      }
      if (!currentPolygons || currentPolygons.length === 0) {
        solarPanel3DLayer.clear();
      }
      currentContextBbox = selection.contextBbox || null;
      currentContextPolygon = selection.contextPolygon || null;
      void costEstimatorPanel?.syncRoadEdgesForContextPolygon?.(currentContextPolygon);
      if (!currentContextBbox && isSolarPotentialMode) {
        isSolarPotentialMode = false;
        syncLayerAvailability();
      }
      updateSelectionState({
        bbox: selection.bbox || null,
        polygon: selection.polygon || null,
        polygons: currentPolygons,
        contextBbox: selection.contextBbox || null,
        contextPolygon: selection.contextPolygon || null,
        shapeType: 'polygon'
      });
      scheduleSimulation(250);
    } else {
      cancelPendingSimulationTimer();
      latestSimulationSeqId++;
      if (activeSimulationAbort) {
        activeSimulationAbort.abort();
        activeSimulationAbort = null;
        inFlightSimulationKey = null;
      }
      clearSimulationLoadingUI();
      if (playbackEngine) {
        playbackEngine.pause();
      }
      currentBbox = null;
      currentPolygon = null;
      currentPolygons = null;
      currentContextBbox = null;
      currentContextPolygon = null;
      void costEstimatorPanel?.syncRoadEdgesForContextPolygon?.(null);
      lastSimulationKey = null;
      document.body.classList.remove('has-active-shape');
      updateSelectionState(null);
      shadowCanvasLayer.clear();
      solarPanel3DLayer.clear();
      building3DLayer?.setRooftopPanelPolygons?.([]);
      rawSimulationData = null;
      currentSimulationData = null;
      currentChmBytes = null;
      currentGeologyBytes = null;
      currentOutsideMaskBytes = null;
      isSolarPotentialMode = false;
      syncLayerAvailability();
      void refreshLayerPreviewThumbnails();
      if (timeScrubber) {
        timeScrubber.setTimeseries([]);
      }
      solarDashboard.setSimulationData(null);
      syncPowerCurveVisibility();
      syncMobileKpis();
      syncCostEstimatorContext(null);
    }
  });

  boxDrawer.onHighlightRoofFace = (face) => {
    building3DLayer?.setHighlightedRoofFace?.(face);
  };
  boxDrawer.onHighlightRooftopPanels = (polygons) => {
    building3DLayer?.setHighlightedRooftopPanels?.(polygons);
  };
  boxDrawer.pick3DRoofFace = (screenPoint, roofFaces) =>
    building3DLayer?.pickRoofFaceAtScreenPoint?.(screenPoint, roofFaces) || null;
  boxDrawer.projectScreenTo3DRoofFace = (screenPoint, face) =>
    building3DLayer?.projectScreenPointToRoofFace?.(screenPoint, face) || null;
  boxDrawer.project3DRoofPointToScreen = (lngLat, face) =>
    building3DLayer?.projectRoofLngLatToScreen?.(lngLat, face) || null;
  boxDrawer.onRooftopDrawPreview = (preview) => {
    building3DLayer?.setRooftopDrawPreview?.(preview);
  };

  boxDrawer.onDeploymentModeDetected = (mode, face) => {
    if (!pvConfigPanel) return;
    const prev = pvConfigPanel.deploymentMode;
    pvConfigPanel.setMode(mode, { silent: true });
    if (prev !== mode) {
      if (mode === 'rooftop') {
        showToast(`Rooftop mode (${face?.label || 'Building roof'})`, 'info');
      } else {
        showToast('Ground-Mount mode', 'info');
      }
    }
  };

  boxDrawer.onOverrideModeChange = (active, type) => {
    if (typeof document !== 'undefined' && document.body?.classList?.contains('wizard-active')) {
      setOverrideToggleVisible(false, null);
      return;
    }
    if (active) {
      overrideSavedShadowsVisible = shadowCanvasLayer.isVisible();
      setOverrideToggleVisible(true, type);
      applyOverrideViewMode('canopy');
    } else {
      setOverrideToggleVisible(false, null);
      applyOverrideViewMode(null);
    }
  };

  // Restore saved rectangle/oblong shape on initial startup if persisted
  if (currentOverrides.length > 0) {
    boxDrawer.setShadeOverrides(currentOverrides);
    building3DLayer.setBuildingsFromOverrides(currentOverrides);
  }
  if (savedState.selection) {
    boxDrawer.setSelection(savedState.selection);
  }

  shapeToolbar = new ShapeToolbar({
    map,
    container: shapeToolbarMount,
    primaryContainer: document.getElementById('shape-toolbar-primary-mount'),
    dailyEnergyMount,
    settingsMount,
    settingsBtn: settingsCogBtn,
    boxDrawer,
    building3DLayer,
    dateSelector,
    initialOverrides: currentOverrides,
    onOverridesChange: (overrides) => {
      currentOverrides = Array.isArray(overrides) ? overrides : [];
      updateShadeOverridesState(currentOverrides);
      building3DLayer.setBuildingsFromOverrides(currentOverrides);
      if (currentBbox || currentContextBbox) {
        scheduleSimulation(250);
      }
    },
    getSiteLayoutExtras: () => costEstimatorPanel?.getPerViewState?.() || null,
    onSetOverlays: (overlays) => {
      if (layerToggle && typeof layerToggle.setOverlays === 'function') {
        layerToggle.setOverlays(overlays);
      }
    },
    onEnsureSatelliteBase: () => {
      if (layerToggle && typeof layerToggle.setLayer === 'function') {
        layerToggle.setLayer('esri');
      }
    },
    onRunSimulationAndWait: async () => {
      await triggerSimulation();
    },
    onSetDate: async (dateStr) => {
      if (dateSelector && dateStr) {
        dateSelector.setDate(dateStr, false);
        updateDateState(dateStr);
        shapeToolbar?.refreshModificationState();
        await triggerSimulation();
      }
    },
    onGetCloudCover: () => currentCloudCover,
    onSetCloudCover: (fraction) => {
      if (timeScrubber && typeof timeScrubber.setCloudCover === 'function') {
        timeScrubber.setCloudCover(fraction, true, true);
      } else {
        applyCloudCoverUpdate(fraction);
      }
    },
    onSetHomePoint: (pt) => {
      costEstimatorPanel?.setHomePoint?.(pt);
    },
    onGetHomePoint: () => costEstimatorPanel?.homePoint || null,
    onSetRoadOverlayVisible: (visible) => costEstimatorPanel?.setRoadOverlayVisible?.(visible),
    onCheckRoadBufferOverlap: (polygon) => costEstimatorPanel?.checkClearingRoadBufferOverlap?.(polygon) || { overlaps: false, roadName: null },
    onGenerateFullReport: () => void generateFullProfileReport(),
    onGetSuggestedName: () => costEstimatorPanel?.selectedLocation?.name || '',
    onVisualVisibilityChange: ({ hiddenPanelIndices, hiddenPanelPolygons }) => {
      solarPanel3DLayer?.setHiddenPanelPolygons?.(hiddenPanelPolygons || []);
      building3DLayer?.setHiddenPanelIndices?.(hiddenPanelIndices || []);
    },
    onRestoreView: (view) => {
      currentOverrides = Array.isArray(view.shadeOverrides) ? view.shadeOverrides : [];
      updateShadeOverridesState(currentOverrides);
      boxDrawer.setShadeOverrides(currentOverrides);
      building3DLayer.setBuildingsFromOverrides(currentOverrides);
      if (costEstimatorPanel) {
        const nextPanelPolygons = Array.isArray(view.polygons)
          ? view.polygons
          : (Array.isArray(view.polygon) ? [view.polygon] : []);
        costEstimatorPanel.applyViewState({
          homePoint: view.homePoint || null,
          trenchWaypoints: view.trenchWaypoints || [],
          frontEdgeIndex: view.frontEdgeIndex ?? null,
          roadEdges: Array.isArray(view.roadEdges) ? view.roadEdges : [],
          panelPolygons: nextPanelPolygons
        });
      }
      map.flyTo({
        center: view.center,
        zoom: view.zoom,
        pitch: view.pitch,
        bearing: view.bearing,
        essential: true,
        duration: 1200
      });

      if (view.date) {
        dateSelector.setDate(view.date, false);
        updateDateState(view.date);
      }

      if (view.polygons || view.polygon || view.bbox || view.contextPolygon || view.contextBbox) {
        boxDrawer.setSelection({
          bbox: view.bbox || null,
          polygon: view.polygon || null,
          polygons: view.polygons || null,
          contextBbox: view.contextBbox || null,
          contextPolygon: view.contextPolygon || null,
          shapeType: 'polygon'
        });
      } else {
        boxDrawer.clearSelection();
      }
    },
    onSessionUpdate: updateAccountMenu,
    showToast
  });
  boxDrawer.notifyState();

  layerToggle = new LayerToggle(map, topRightControls, {
    initialLayer: savedState.layer,
    satelliteLabels: savedState.satelliteLabels,
    initialOverlays: layerOverlays,
    onLayerChange: (layerId) => {
      activeBaseLayer = layerId;
      updateLayerState(layerId);
      if (timeScrubber && currentSimulationData) {
        const curIdx = timeScrubber.currentIndex !== undefined ? timeScrubber.currentIndex : 0;
        timeScrubber.setStep(curIdx);
      }
      void refreshLayerPreviewThumbnails();
    },
    onSatelliteLabelsChange: (enabled) => {
      updateSatelliteLabelsState(enabled);
      recordClientAction('toggle_satellite_labels', { enabled });
    },
    onOverlaysChange: (overlays) => {
      layerOverlays = { ...overlays };
      overrideSavedShadowsVisible = Boolean(overlays.shadows || overlays.geology || overlays.canopy);
      isSolarPotentialMode = Boolean(overlays.potential && currentContextBbox && rawSimulationData?.solar_potential);
      setPotentialLegendVisible(isSolarPotentialMode);
      if (latestScrubMetric && currentSimulationData) {
        renderScrubFrame();
      }
      void refreshLayerPreviewThumbnails();
      recordClientAction('toggle_layers_overlay', layerOverlays);
    }
  });
  syncLayerAvailability();

  let isGeneratingProfileReport = false;

  async function generateFullProfileReport() {
    if (isGeneratingProfileReport) return;
    const effectiveBbox = currentContextBbox || currentBbox;
    if (!effectiveBbox || !hasUserPanelArea()) {
      showToast('Select a profile or draw a solar panel area first to generate a report.', 'info', 3500);
      return;
    }

    const reportWin = window.open('', '_blank', 'width=1020,height=860');
    if (!reportWin) {
      showToast('Popup blocked — allow popups to open the Full Profile Report.', 'warning', 4000);
      return;
    }

    const setWinStatus = (msg) => {
      try {
        if (!reportWin.closed) {
          reportWin.document.open();
          reportWin.document.write(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Generating LuxTerra Report…</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}.card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 10px 30px rgba(15,23,42,.08)}h1{font-size:1.1rem;margin:0 0 8px}p{color:#475569;font-size:.9rem;margin:0}</style></head><body><div class="card"><h1>Generating Full Profile Report…</h1><p>${msg}</p></div></body></html>`);
          reportWin.document.close();
        }
      } catch (_) {}
    };
    setWinStatus('Loading 12-month HRDEM LiDAR simulation &amp; Québec GIS constraints…');

    isGeneratingProfileReport = true;
    if (playbackEngine) playbackEngine.pause();

    // Save current map & UI state so we restore cleanly afterwards
    const savedCam = {
      center: [map.getCenter().lng, map.getCenter().lat],
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing()
    };
    const savedBaseLayer = activeBaseLayer;
    const savedOverlays = { ...layerOverlays };
    const savedPotential = isSolarPotentialMode;
    const savedDate = dateSelector?.getDate?.() || '2026-06-21';
    const savedCloud = currentCloudCover;
    const savedStep = Number.isInteger(timeScrubber?.currentIndex) ? timeScrubber.currentIndex : null;
    const savedLastSimKey = lastSimulationKey;
    const savedVisibleOverrideType = boxDrawer?.visibleOverrideType ?? null;
    const savedRawSim = rawSimulationData;
    const savedSim = currentSimulationData;
    const savedChm = currentChmBytes;
    const savedGeo = currentGeologyBytes;
    const savedOutMask = currentOutsideMaskBytes;

    const waitForIdleAndCapture = async () => {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        const t = setTimeout(finish, 1800);
        map.once('idle', () => {
          clearTimeout(t);
          finish();
        });
        map.triggerRepaint();
      });
      // With preserveDrawingBuffer: false, WebGL clears the backbuffer after compositing,
      // so toDataURL() MUST run synchronously inside a 'render' callback (never in a bare setTimeout).
      return new Promise((resolve) => {
        let settled = false;
        const onRender = () => {
          if (settled) return;
          settled = true;
          clearTimeout(retryTimer);
          clearTimeout(hardTimeout);
          try {
            resolve(map.getCanvas().toDataURL('image/jpeg', 0.88));
          } catch (err) {
            console.warn('Report canvas capture failed:', err);
            resolve(null);
          }
        };
        const retryTimer = setTimeout(() => {
          if (!settled) map.triggerRepaint();
        }, 250);
        const hardTimeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            map.off('render', onRender);
            resolve(null);
          }
        }, 2000);
        map.once('render', onRender);
        map.triggerRepaint();
      });
    };

    const fetchDaySimulation = async (targetDate) => {
      if (savedRawSim && savedDate === targetDate) {
        return savedRawSim;
      }
      const pvConfig = pvConfigPanel.getConfig();
      const simKey = buildSimulationKey(effectiveBbox, targetDate, pvConfig, currentOverrides);
      const cached = getCachedSimulation(simKey);
      if (cached) return cached;
      const payload = {
        bbox: {
          min_lon: (currentBbox || effectiveBbox)[0],
          min_lat: (currentBbox || effectiveBbox)[1],
          max_lon: (currentBbox || effectiveBbox)[2],
          max_lat: (currentBbox || effectiveBbox)[3]
        },
        context_bbox: currentContextBbox ? {
          min_lon: currentContextBbox[0],
          min_lat: currentContextBbox[1],
          max_lon: currentContextBbox[2],
          max_lat: currentContextBbox[3]
        } : undefined,
        context_polygon: currentContextPolygon || undefined,
        polygon: currentPolygon || undefined,
        polygons: (Array.isArray(currentPolygons) && currentPolygons.length > 0) ? currentPolygons : undefined,
        date: targetDate,
        time_step_minutes: 1,
        deployment_mode: pvConfig.deploymentMode,
        module_efficiency: pvConfig.moduleEfficiency,
        system_derate: pvConfig.systemDerate,
        gcr: pvConfig.gcr,
        include_tree_canopy: pvConfig.includeTreeCanopy !== undefined ? pvConfig.includeTreeCanopy : true,
        canopy_mode: pvConfig.canopyMode || 'seasonal',
        shade_overrides: currentOverrides.map((ov) => ({
          type: ov.type,
          ...(ov.polygon ? { polygon: ov.polygon } : { center: ov.center, radius_m: ov.radius_m }),
          ...(ov.building ? { building: ov.building } : {})
        }))
      };
      const data = await runSimulation(payload);
      setCachedSimulation(simKey, data);
      return data;
    };

    const findStepClosestToHour = (timeseries, targetHour) => {
      if (!Array.isArray(timeseries) || timeseries.length === 0) return null;
      const targetMin = Math.round(targetHour * 60);
      let best = null;
      let bestDiff = Infinity;
      for (let i = 0; i < timeseries.length; i++) {
        const ts = timeseries[i]?.timestamp;
        if (!ts || String(ts).length < 16) continue;
        const hh = parseInt(String(ts).slice(11, 13), 10);
        const mm = parseInt(String(ts).slice(14, 16), 10);
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
        const diff = Math.abs(hh * 60 + mm - targetMin);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = { idx: i, pt: timeseries[i], timeStr: String(ts).slice(11, 16) };
        }
      }
      return best;
    };

    try {
      syncCostEstimatorContext();
      const reportData = await costEstimatorPanel.ensureReportDataLoaded();
      if (reportWin.closed) return;

      // Frame the site cleanly top-down on Esri satellite
      if (layerToggle && activeBaseLayer !== 'esri') {
        layerToggle.setLayer('esri');
      }
      map.fitBounds(
        [[effectiveBbox[0], effectiveBbox[1]], [effectiveBbox[2], effectiveBbox[3]]],
        { padding: 70, pitch: 0, bearing: 0, duration: 0, maxZoom: 18 }
      );
      boxDrawer.setHandlesVisible(false);
      boxDrawer.setFillVisible(false);

      const visuals = {
        siteOverview: null,
        winterSolarPotential: null,
        winterSolarPotentialRefKwhM2: null,
        summerSolarPotential: null,
        summerSolarPotentialRefKwhM2: null,
        potentialScale: currentPotentialScale || 'colorblind',
        canopyGeology: null,
        winterShadows: [],
        summerShadows: []
      };

      const getClearSkyRefKwhM2 = (simData) => {
        const sp = simData?.solar_potential;
        if (!sp) return null;
        const totalWh = (Number(sp.clear_sky_direct_wh_m2) || 0) + (Number(sp.clear_sky_diffuse_wh_m2) || 0);
        return totalWh > 0 ? totalWh / 1000 : null;
      };

      // 1. Site Overview & Constraints
      setWinStatus('Capturing Site Overview &amp; GIS Constraints…');
      boxDrawer.setVisibleOverrideType(null);
      layerToggle.setOverlays({ shadows: false, potential: false, canopy: false, geology: false });
      costEstimatorPanel.setConstraintsOverlayForced(true);
      visuals.siteOverview = await waitForIdleAndCapture();
      costEstimatorPanel.setConstraintsOverlayForced(false);

      // 2. LiDAR Canopy & Site Modifications
      setWinStatus('Capturing LiDAR Canopy &amp; Site Modifications…');
      boxDrawer.setVisibleOverrideType('__all__');
      layerToggle.setOverlays({ shadows: false, potential: false, canopy: true, geology: true });
      visuals.canopyGeology = await waitForIdleAndCapture();
      boxDrawer.setVisibleOverrideType(null);

      const findPeakSolarNoonStep = (timeseries) => {
        if (!Array.isArray(timeseries) || timeseries.length === 0) return null;
        let best = null;
        let bestEl = -Infinity;
        for (let i = 0; i < timeseries.length; i++) {
          const el = Number(timeseries[i]?.solar_elevation_deg);
          if (Number.isFinite(el) && el > bestEl) {
            bestEl = el;
            const ts = timeseries[i]?.timestamp;
            best = { idx: i, pt: timeseries[i], timeStr: ts ? String(ts).slice(11, 16) : '' };
          }
        }
        return best;
      };

      // 3. Winter Solstice (Dec 21, Clear Sky): Solar Potential + Shadows
      setWinStatus('Simulating &amp; capturing Winter Solstice (Dec 21) solar potential &amp; shadows…');
      let winterRaw = null;
      try {
        winterRaw = await fetchDaySimulation('2026-12-21');
      } catch (err) {
        console.warn('Winter solstice report simulation failed:', err);
      }
      if (winterRaw && !reportWin.closed) {
        currentCloudCover = 0;
        applySimulationData(winterRaw, '__report_winter__');
        if (winterRaw?.solar_potential || currentSimulationData?.solar_potential) {
          boxDrawer.setVisibleOverrideType('remove_canopy');
          layerToggle.setOverlays({ shadows: false, potential: true, canopy: false, geology: false });
          visuals.winterSolarPotential = await waitForIdleAndCapture();
          visuals.winterSolarPotentialRefKwhM2 = getClearSkyRefKwhM2(winterRaw || currentSimulationData);
          boxDrawer.setVisibleOverrideType(null);
        }
        layerToggle.setOverlays({ shadows: true, potential: false, canopy: false, geology: false });
        const winterSlots = [
          { hit: findStepClosestToHour(currentSimulationData?.timeseries, 9.5), label: 'Morning' },
          { hit: findPeakSolarNoonStep(currentSimulationData?.timeseries), label: 'Solar Noon' },
          { hit: findStepClosestToHour(currentSimulationData?.timeseries, 14.5), label: 'Afternoon' }
        ];
        for (const { hit, label } of winterSlots) {
          if (!hit) continue;
          latestScrubMetric = { ...hit.pt, step: hit.idx };
          renderScrubFrame();
          const dataUrl = await waitForIdleAndCapture();
          if (dataUrl) {
            const kw = Number(hit.pt.power_kw ?? hit.pt.ac_power_kw) || 0;
            visuals.winterShadows.push({
              dataUrl,
              label: `Winter Solstice (Dec 21) · ${label} (${hit.timeStr})`,
              caption: `AC Output: ${kw.toFixed(1)} kW · Sun elevation: ${(Number(hit.pt.solar_elevation_deg) || 0).toFixed(1)}°`
            });
          }
        }
      }

      // 4. Summer Solstice (Jun 21, Clear Sky): Solar Potential + Shadows
      setWinStatus('Simulating &amp; capturing Summer Solstice (Jun 21) solar potential &amp; shadows…');
      let summerRaw = null;
      try {
        summerRaw = await fetchDaySimulation('2026-06-21');
      } catch (err) {
        console.warn('Summer solstice report simulation failed:', err);
      }
      if (summerRaw && !reportWin.closed) {
        currentCloudCover = 0;
        applySimulationData(summerRaw, '__report_summer__');
        if (summerRaw?.solar_potential || currentSimulationData?.solar_potential) {
          boxDrawer.setVisibleOverrideType('remove_canopy');
          layerToggle.setOverlays({ shadows: false, potential: true, canopy: false, geology: false });
          visuals.summerSolarPotential = await waitForIdleAndCapture();
          visuals.summerSolarPotentialRefKwhM2 = getClearSkyRefKwhM2(summerRaw || currentSimulationData);
          boxDrawer.setVisibleOverrideType(null);
        }
        layerToggle.setOverlays({ shadows: true, potential: false, canopy: false, geology: false });
        const summerSlots = [
          { hit: findStepClosestToHour(currentSimulationData?.timeseries, 9.0), label: 'Morning' },
          { hit: findPeakSolarNoonStep(currentSimulationData?.timeseries), label: 'Solar Noon' },
          { hit: findStepClosestToHour(currentSimulationData?.timeseries, 15.5), label: 'Afternoon' }
        ];
        for (const { hit, label } of summerSlots) {
          if (!hit) continue;
          latestScrubMetric = { ...hit.pt, step: hit.idx };
          renderScrubFrame();
          const dataUrl = await waitForIdleAndCapture();
          if (dataUrl) {
            const kw = Number(hit.pt.power_kw ?? hit.pt.ac_power_kw) || 0;
            visuals.summerShadows.push({
              dataUrl,
              label: `Summer Solstice (Jun 21) · ${label} (${hit.timeStr})`,
              caption: `AC Output: ${kw.toFixed(1)} kW · Sun elevation: ${(Number(hit.pt.solar_elevation_deg) || 0).toFixed(1)}°`
            });
          }
        }
      }

      if (reportWin.closed) return;

      // Summarize overrides by type
      const ovTypes = [
        { type: 'to_geology', label: 'Mark Geology', color: '#f59e0b' },
        { type: 'building', label: 'Buildings', color: '#8b5cf6' },
        { type: 'already_cleared', label: 'Already Cleared', color: '#14b8a6' },
        { type: 'remove_canopy', label: 'Remove Canopy', color: '#ef4444' }
      ];
      const overridesSummary = ovTypes
        .map((meta) => {
          const items = (currentOverrides || []).filter((ov) => ov?.type === meta.type);
          const areaM2 = items.reduce((sum, ov) => {
            if (Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
              return sum + (computePolygonDimensions(ov.polygon)?.areaM2 || 0);
            }
            if (Number.isFinite(ov.radius_m) && ov.radius_m > 0) {
              return sum + Math.PI * ov.radius_m * ov.radius_m;
            }
            return sum;
          }, 0);
          return { ...meta, count: items.length, areaM2 };
        })
        .filter((row) => row.count > 0);

      const activeView = shapeToolbar?.savedViews?.find((v) => v.id === shapeToolbar?.activeViewId) || null;
      const profileName = activeView?.name || reportData.selectedLocation?.name || 'Solar Site Profile';
      const layout = savedSim?.layout || currentSimulationData?.layout || {};
      const dcKw = Number(layout.installed_dc_kw || costEstimatorPanel.context.installedDcKw) || 0;
      const acKw = Number(layout.ac_capacity_kw || costEstimatorPanel.context.acCapacityKw) || 0;

      const { buildProfileReportHtml } = await import('./utils/profileReport.js');
      const html = buildProfileReportHtml({
        profileName,
        location: reportData.selectedLocation,
        centerCoords: savedCam.center,
        system: {
          panelCount: Number(layout.total_panels ?? layout.panel_count ?? costEstimatorPanel.context.panelCount) || 0,
          installedDcKw: dcKw,
          acCapacityKw: acKw,
          dcAcRatio: acKw > 0 ? dcKw / acKw : 0,
          deploymentMode: costEstimatorPanel.context.deploymentMode || 'ground_mount'
        },
        estimate: reportData.estimate,
        siteConstraints: reportData.siteConstraints,
        overridesSummary,
        visuals,
        winterTimeseries: winterRaw?.timeseries || null,
        summerTimeseries: summerRaw?.timeseries || null
      });

      reportWin.document.open();
      reportWin.document.write(html);
      reportWin.document.close();
    } catch (err) {
      console.error('Full profile report generation failed:', err);
      showToast('Failed to generate full report. Please try again.', 'warning', 4000);
      try { if (!reportWin.closed) reportWin.close(); } catch (_) {}
    } finally {
      // Restore user's exact previous state
      costEstimatorPanel.setConstraintsOverlayForced(false);
      currentCloudCover = savedCloud;
      lastSimulationKey = savedLastSimKey;
      rawSimulationData = savedRawSim;
      currentSimulationData = savedSim;
      currentChmBytes = savedChm;
      currentGeologyBytes = savedGeo;
      currentOutsideMaskBytes = savedOutMask;
      if (savedSim) {
        shadowCanvasLayer.setPatchBounds(savedSim.metadata?.patch_bounds_wgs84);
        if (hasUserPanelArea()) {
          solarPanel3DLayer.setLayout(savedSim.layout);
        }
        timeScrubber?.setTimeseries?.(
          savedSim.timeseries || [],
          savedSim.daily_summary || null,
          savedRawSim?.timeseries || null
        );
      }
      boxDrawer.setVisibleOverrideType(savedVisibleOverrideType);
      if (layerToggle) {
        if (activeBaseLayer !== savedBaseLayer) layerToggle.setLayer(savedBaseLayer);
        layerToggle.setOverlays({ ...savedOverlays, potential: savedPotential });
      }
      if (savedStep !== null && savedSim?.timeseries?.[savedStep]) {
        timeScrubber?.setStep?.(savedStep);
        latestScrubMetric = savedSim.timeseries[savedStep];
        renderScrubFrame();
      }
      map.jumpTo(savedCam);
      syncCostEstimatorContext();
      isGeneratingProfileReport = false;
    }
  }

  costEstimatorPanel = new CostEstimatorPanel(map, {
    showToast,
    onGenerateFullReport: () => void generateFullProfileReport(),
    onCostUpdated: (est) => {
      if (costEstimatorBtn) {
        costEstimatorBtn.classList.toggle('active', Boolean(costEstimatorPanel?.isOpen));
        costEstimatorBtn.title = est && est.netCost > 0
          ? `System Cost Estimator (Est. $${est.netCost.toLocaleString('en-CA')} CAD net)`
          : 'System Cost Estimator (Québec CAD)';
      }
    }
  });
  if (costEstimatorBtn) {
    costEstimatorBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      syncCostEstimatorContext();
      costEstimatorPanel.toggle();
      costEstimatorBtn.classList.toggle('active', costEstimatorPanel.isOpen);
    });
  }
  if (currentContextPolygon) {
    void costEstimatorPanel.syncRoadEdgesForContextPolygon(currentContextPolygon);
  }

  if (townSearchMount) {
    let userLocationMarker = null;
    const townSearch = new TownSearch(townSearchMount, {
      onSelectTown: (place) => {
        map.flyTo({
          center: [place.lon, place.lat],
          zoom: place.zoom || 12,
          duration: 1400,
          essential: true
        });
        costEstimatorPanel?.setSelectedLocation?.(place);
        recordClientAction('town_search.select', { town: place.name, region: place.region });
      },
      onLocateMe: () => {
        if (typeof navigator === 'undefined' || !navigator.geolocation) {
          showToast('Geolocation is not supported by your browser.', 'warning');
          return;
        }
        townSearch.setLocating(true);
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            townSearch.setLocating(false);
            const lon = pos?.coords?.longitude;
            const lat = pos?.coords?.latitude;
            if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
              showToast('Unable to read your current coordinates.', 'warning');
              return;
            }
            if (!userLocationMarker) {
              const dotEl = document.createElement('div');
              dotEl.className = 'user-location-dot';
              dotEl.title = 'Your current location';
              userLocationMarker = new maplibregl.Marker({ element: dotEl })
                .setLngLat([lon, lat])
                .addTo(map);
            } else {
              userLocationMarker.setLngLat([lon, lat]);
            }
            map.flyTo({
              center: [lon, lat],
              zoom: 15,
              duration: 1400,
              essential: true
            });
            const inQuebec = isQuebecCoordinate(lon, lat);
            if (!inQuebec) {
              showToast('Zoomed to your location (note: LuxTerra terrain data covers Quebec only).', 'warning', 5500);
            }
            recordClientAction('town_search.locate_me', { inQuebec });
          },
          (err) => {
            townSearch.setLocating(false);
            const msg = err?.code === 1
              ? 'Location permission denied. Please allow location access in your browser.'
              : err?.code === 3
                ? 'Location request timed out. Please try again.'
                : 'Unable to determine your current location.';
            showToast(msg, 'warning');
          },
          { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
        );
      }
    });
  }

  // Link & merge device profiles with the user's email-backed session
  void shapeToolbar.syncEmailSession(savedState);
}
