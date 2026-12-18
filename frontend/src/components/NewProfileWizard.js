/**
 * NewProfileWizard Component
 * Enforces a guided 6-step sequence for creating a new site profile:
 *   1. Pick a spot on the map (with 40px sunny wave ripple)
 *   2. Shadow region (Cadastre lot dull preview Yes/No, or manual draw) + pause while building shadows & solar potential
 *   3. Site Selections hub (drill into Mark Buildings, Already Cleared, Clear Canopy, and Add Solar Panels in any order,
 *      inspecting/adding/removing selections per type, then click Done)
 *   4. Pin house receiving power
 *   5. Frame camera view
 *   6. Name & save location
 */

import { CLOUD_LEVELS, getCloudLevelInfo } from '../utils/cloudModel.js';

const WIZARD_CADASTRE_SOURCE_ID = 'luxterra-wizard-cadastre-preview';
const WIZARD_CADASTRE_FILL_ID = 'luxterra-wizard-cadastre-preview-fill';
const WIZARD_CADASTRE_LINE_ID = 'luxterra-wizard-cadastre-preview-line';
const TOTAL_STEPS = 6;

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAreaBadge(areaM2) {
  if (!Number.isFinite(areaM2) || areaM2 <= 0) return '';
  return `${Math.round(areaM2).toLocaleString('en-US')} m²`;
}

export class NewProfileWizard {
  constructor(options = {}) {
    this.map = options.map;
    this.container = options.container;
    this.boxDrawer = options.boxDrawer;
    this.onStartOverrideDraw = options.onStartOverrideDraw || (() => {});
    this.onStartOverrideWand = options.onStartOverrideWand || (() => {});
    this.onStartSimulateBuilding = options.onStartSimulateBuilding || (() => {});
    this.onEditBuilding = options.onEditBuilding || (() => {});
    this.onCloseWandAdjuster = options.onCloseWandAdjuster || (() => {});
    this.onStartPanelDraw = options.onStartPanelDraw || (() => {});
    this.onGetPanelCount = options.onGetPanelCount || (() => 0);
    this.onGetPanelAreas = options.onGetPanelAreas || (() => []);
    this.onDeletePanelArea = options.onDeletePanelArea || (() => {});
    this.onGetOverridesByType = options.onGetOverridesByType || (() => []);
    this.onDeleteOverride = options.onDeleteOverride || (() => {});
    this.onSetOverlays = options.onSetOverlays || (() => {});
    this.onEnsureSatelliteBase = options.onEnsureSatelliteBase || (() => {});
    this.onRunSimulationAndWait = options.onRunSimulationAndWait || (async () => {});
    this.onGetDate = options.onGetDate || (() => '2026-06-21');
    this.onSetDate = options.onSetDate || (async () => {});
    this.onGetCloudCover = options.onGetCloudCover || (() => 0);
    this.onSetCloudCover = options.onSetCloudCover || (() => {});
    this.onSetHomePoint = options.onSetHomePoint || (() => {});
    this.onGetHomePoint = options.onGetHomePoint || (() => null);
    this.onGetRoadEdges = options.onGetRoadEdges || (() => []);
    this.onAutoDetectRoadEdges = options.onAutoDetectRoadEdges || (async () => ({ detected: false, count: 0 }));
    this.onStartRoadEdgeDraw = options.onStartRoadEdgeDraw || (() => {});
    this.onStopRoadEdgeDraw = options.onStopRoadEdgeDraw || (() => {});
    this.onIsDrawingRoadEdge = options.onIsDrawingRoadEdge || (() => false);
    this.onIsDetectingRoadEdges = options.onIsDetectingRoadEdges || (() => false);
    this.onRemoveRoadEdge = options.onRemoveRoadEdge || (() => {});
    this.onSetRoadOverlayVisible = options.onSetRoadOverlayVisible || (() => {});
    this.onSetHoveredRoadEdge = options.onSetHoveredRoadEdge || (() => {});
    this.onGetOverrideCounts = options.onGetOverrideCounts || (() => ({ geology: 0, alreadyCleared: 0, canopy: 0 }));
    this.onGetSuggestedName = options.onGetSuggestedName || (() => '');
    this.onSaveProfile = options.onSaveProfile || (() => {});
    this.onCancel = options.onCancel || (() => {});
    this.showToast = options.showToast || (() => {});

    this.isActive = false;
    this.step = 1; // 1..6
    this.subMode = 'cadastre_prompt'; // for step 2: 'cadastre_prompt' | 'manual_draw'
    this.selectionSubView = null; // for step 3: null | 'to_geology' | 'already_cleared' | 'remove_canopy' | 'panels'
    this.isCheckingCadastre = false;
    this.isBuildingSim = false;
    this.pickedPoint = null;
    this.cadastreData = null;
    this.geologyViewMode = 'canopy'; // 'canopy' | 'satellite'
    this.buildingViewMode = 'satellite'; // 'satellite' | 'canopy'
    this.clearedViewMode = 'canopy'; // 'canopy' | 'satellite'
    this.canopyViewMode = 'potential'; // 'potential' | 'canopy'
    this.panelsViewMode = 'potential'; // 'potential' | 'shadows'
    this.homePinPlaced = false;
    this.mobileGifOpen = false;
    this._mobileGifStepKey = '';
    this._pauseOverlayEl = null;

    this._onMapClick = this._onMapClick.bind(this);
  }

  start() {
    this.cleanup();
    this.isActive = true;
    this.step = 1;
    this.subMode = 'cadastre_prompt';
    this.selectionSubView = null;
    this.isCheckingCadastre = false;
    this.isBuildingSim = false;
    this.pickedPoint = null;
    this.cadastreData = null;
    this.geologyViewMode = 'canopy';
    this.clearedViewMode = 'canopy';
    this.canopyViewMode = 'potential';
    this.panelsViewMode = 'potential';
    this.homePinPlaced = false;

    this.onSetHomePoint(null);
    this.onEnsureSatelliteBase();
    this.onSetCloudCover(0);
    void this.onSetDate('2026-12-21');
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.add('wizard-active');
    }
    this._clearCadastrePreview();
    this._attachMapClick();
    this._setMapCursor('crosshair');
    this.render();
  }

  cancel() {
    this.cleanup();
    this.onCancel();
  }

  cleanup() {
    this.isActive = false;
    this.selectionSubView = null;
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('wizard-active', 'wizard-step-1');
    }
    this._detachMapClick();
    this._setMapCursor('');
    this._clearCadastrePreview();
    this._hidePauseOverlay();
    this.onCloseWandAdjuster();
    this.boxDrawer?.setVisibleOverrideType?.(null);
    this.boxDrawer?.setHoveredOverrideId?.(null);
    this.boxDrawer?.setHoveredSelectionType?.(null);
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
  }

  refresh() {
    if (!this.isActive) return;
    this.render();
  }

  _setMapCursor(cursor) {
    try {
      const canvas = this.map?.getCanvas?.();
      if (canvas) canvas.style.cursor = cursor;
    } catch (_) {}
  }

  _attachMapClick() {
    this._detachMapClick();
    if (this.map && typeof this.map.on === 'function') {
      this.map.on('click', this._onMapClick);
    }
  }

  _detachMapClick() {
    if (this.map && typeof this.map.off === 'function') {
      this.map.off('click', this._onMapClick);
    }
  }

  _spawnSunnyClickWave(point) {
    if (!point || !this.map || typeof this.map.getContainer !== 'function') return;
    const mapContainer = this.map.getContainer();
    if (!mapContainer) return;

    const wave = document.createElement('div');
    wave.className = 'wizard-sunny-wave';
    wave.style.left = `${point.x}px`;
    wave.style.top = `${point.y}px`;
    mapContainer.appendChild(wave);
    setTimeout(() => wave.remove(), 700);
  }

  async _onMapClick(e) {
    if (!this.isActive || !e?.lngLat) return;

    if (this.step === 1 && !this.isCheckingCadastre) {
      this._spawnSunnyClickWave(e.point);
      const lon = Number(e.lngLat.lng.toFixed(6));
      const lat = Number(e.lngLat.lat.toFixed(6));
      this.pickedPoint = [lon, lat];
      this.isCheckingCadastre = true;
      this._detachMapClick();
      this._setMapCursor('');
      this.render();

      let cadastre = null;
      try {
        const res = await fetch(`/api/site/cadastre?lon=${encodeURIComponent(lon)}&lat=${encodeURIComponent(lat)}`);
        if (res.ok) {
          const data = await res.json();
          if (data?.detected && Array.isArray(data.simplified_polygon) && data.simplified_polygon.length >= 4) {
            cadastre = data;
          }
        }
      } catch (_) {
        cadastre = null;
      }

      if (!this.isActive) return;
      this.isCheckingCadastre = false;
      this.cadastreData = cadastre;
      this.step = 2;

      if (cadastre) {
        this.subMode = 'cadastre_prompt';
        this._showCadastrePreview(cadastre.geojson);
        this.render();
      } else {
        this.subMode = 'manual_draw';
        this.render();
        this._beginManualShadowDraw();
      }
      return;
    }

    if (this.step === 4) {
      this._spawnSunnyClickWave(e.point);
      const pt = [Number(e.lngLat.lng.toFixed(6)), Number(e.lngLat.lat.toFixed(6))];
      this.onSetHomePoint(pt);
      this.homePinPlaced = true;
      this._detachMapClick();
      this._setMapCursor('');
      this.render();
    }
  }

  _showCadastrePreview(geojson) {
    if (!this.map || !geojson || typeof this.map.getSource !== 'function') return;
    try {
      if (!this.map.getSource(WIZARD_CADASTRE_SOURCE_ID)) {
        this.map.addSource(WIZARD_CADASTRE_SOURCE_ID, {
          type: 'geojson',
          data: geojson
        });
      } else {
        this.map.getSource(WIZARD_CADASTRE_SOURCE_ID).setData(geojson);
      }
      if (!this.map.getLayer(WIZARD_CADASTRE_FILL_ID)) {
        this.map.addLayer({
          id: WIZARD_CADASTRE_FILL_ID,
          type: 'fill',
          source: WIZARD_CADASTRE_SOURCE_ID,
          paint: {
            'fill-color': '#94a3b8',
            'fill-opacity': 0.22
          }
        });
      }
      if (!this.map.getLayer(WIZARD_CADASTRE_LINE_ID)) {
        this.map.addLayer({
          id: WIZARD_CADASTRE_LINE_ID,
          type: 'line',
          source: WIZARD_CADASTRE_SOURCE_ID,
          paint: {
            'line-color': '#cbd5e1',
            'line-width': 2,
            'line-dasharray': [4, 3],
            'line-opacity': 0.8
          }
        });
      }
    } catch (_) {}
  }

  _clearCadastrePreview() {
    if (!this.map || typeof this.map.getSource !== 'function') return;
    try {
      const src = this.map.getSource(WIZARD_CADASTRE_SOURCE_ID);
      if (src) {
        src.setData({ type: 'FeatureCollection', features: [] });
      }
    } catch (_) {}
  }

  _beginManualShadowDraw() {
    this._clearCadastrePreview();
    if (!this.boxDrawer || typeof this.boxDrawer.startPolygonOverride !== 'function') return;
    this.boxDrawer.startPolygonOverride('shadow_region', ({ polygon }) => {
      if (!this.isActive || !Array.isArray(polygon) || polygon.length < 3) return;
      this._commitShadowRegionAndBuild(polygon);
    });
  }

  async _commitShadowRegionAndBuild(polygon) {
    this._clearCadastrePreview();
    this.isBuildingSim = true;
    this._showPauseOverlay();
    this.render();

    try {
      this.boxDrawer?.setContextPolygon?.(polygon, true);
      await this.onRunSimulationAndWait();
    } finally {
      this.isBuildingSim = false;
      this._hidePauseOverlay();
    }

    if (!this.isActive) return;
    this._enterStep3SelectionsHub();
  }

  _showPauseOverlay() {
    if (this._pauseOverlayEl) return;
    const el = document.createElement('div');
    el.className = 'wizard-sim-pause-overlay';
    el.innerHTML = `
      <div class="glass-panel wizard-sim-pause-card">
        <span class="spinner"></span>
        <div>
          <strong>Building Shadows &amp; Solar Potential</strong>
          <div class="wizard-pause-sub">Calculating terrain, tree canopy, and sun exposure…</div>
        </div>
      </div>
    `;
    document.body.appendChild(el);
    this._pauseOverlayEl = el;
  }

  _hidePauseOverlay() {
    if (this._pauseOverlayEl) {
      this._pauseOverlayEl.remove();
      this._pauseOverlayEl = null;
    }
  }

  _stopActiveSelectionTools() {
    this.onCloseWandAdjuster();
    this.onStopRoadEdgeDraw();
    this.onSetHoveredRoadEdge(null);
    this.onSetRoadOverlayVisible(false);
    this.boxDrawer?.setHoveredOverrideId?.(null);
    this.boxDrawer?.setHoveredSelectionType?.(null);
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
  }

  _enterStep3SelectionsHub() {
    this._stopActiveSelectionTools();
    this.step = 3;
    this.selectionSubView = null;
    this.boxDrawer?.setVisibleOverrideType?.(null);
    this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    this.render();
  }

  _openSelectionSubView(subView) {
    this._stopActiveSelectionTools();
    this.step = 3;
    this.selectionSubView = subView;

    if (subView === 'to_geology') {
      this.geologyViewMode = 'canopy';
      this.boxDrawer?.setVisibleOverrideType?.('to_geology');
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    } else if (subView === 'building') {
      this.buildingViewMode = 'satellite';
      this.boxDrawer?.setVisibleOverrideType?.('building');
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    } else if (subView === 'already_cleared') {
      this.clearedViewMode = 'canopy';
      this.boxDrawer?.setVisibleOverrideType?.('already_cleared');
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    } else if (subView === 'remove_canopy') {
      this.canopyViewMode = 'potential';
      this.boxDrawer?.setVisibleOverrideType?.('remove_canopy');
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    } else if (subView === 'panels') {
      this.panelsViewMode = 'potential';
      this.boxDrawer?.setVisibleOverrideType?.(null);
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    } else if (subView === 'road_edges') {
      this.boxDrawer?.setVisibleOverrideType?.(null);
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
      this.onSetRoadOverlayVisible(true);
    } else {
      this.selectionSubView = null;
      this.boxDrawer?.setVisibleOverrideType?.(null);
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    }

    this.render();
  }

  _setGeologyViewMode(mode) {
    this.geologyViewMode = mode;
    if (mode === 'satellite') {
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    } else {
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    }
    this.render();
  }

  _setBuildingViewMode(mode) {
    this.buildingViewMode = mode;
    if (mode === 'canopy') {
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    } else {
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    }
    this.render();
  }

  _setClearedViewMode(mode) {
    this.clearedViewMode = mode;
    if (mode === 'satellite') {
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    } else {
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    }
    this.render();
  }

  _setCanopyViewMode(mode) {
    this.canopyViewMode = mode;
    if (mode === 'canopy') {
      this.onSetOverlays({ canopy: true, potential: false, shadows: false, geology: false });
    } else {
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    }
    this.render();
  }

  _setPanelsViewMode(mode) {
    this.panelsViewMode = mode;
    if (mode === 'shadows') {
      this.onSetOverlays({ shadows: true, potential: false, canopy: false, geology: false });
    } else {
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    }
    this.render();
  }

  _enterStep4HomePin() {
    this._stopActiveSelectionTools();
    this.selectionSubView = null;
    this.boxDrawer?.setVisibleOverrideType?.(null);
    this.step = 4;
    this.homePinPlaced = Boolean(this.onGetHomePoint());
    this.onSetOverlays({ shadows: true, potential: false, canopy: false, geology: false });
    if (!this.homePinPlaced) {
      this._attachMapClick();
      this._setMapCursor('crosshair');
    }
    this.render();
  }

  _enterStep5ZoomView() {
    this._detachMapClick();
    this._setMapCursor('');
    this.step = 5;
    this.render();
  }

  _enterStep6NameSave() {
    this.step = 6;
    this.render();
    const input = this.container?.querySelector('.wizard-name-input');
    if (input) {
      setTimeout(() => input.focus(), 40);
    }
  }

  _renderSelectionItemsHtml(subView) {
    if (subView === 'panels') {
      const items = this.onGetPanelAreas() || [];
      if (items.length === 0) {
        return '<div class="subscreen-empty">No panel areas placed yet.</div>';
      }
      return `
        <div class="override-list subscreen-item-list">
          ${items.map((item) => {
            const areaText = formatAreaBadge(item.areaM2);
            return `
              <div class="override-item panel-area-item" data-wizard-panel-idx="${item.index}">
                <button type="button" class="btn btn-sm btn-square-icon btn-delete-override wizard-btn-del-panel" data-del-panel-idx="${item.index}" title="Remove panel area">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                  </svg>
                </button>
                <div class="override-item-title">
                  <span>${escapeHtml(item.title)}</span>
                  ${areaText ? `<span class="subscreen-item-area">${areaText}</span>` : ''}
                </div>
                <div class="view-item-thumb ${item.thumbnail ? '' : 'is-placeholder'}">
                  ${item.thumbnail ? `<img src="${item.thumbnail}" alt="${escapeHtml(item.title)}" />` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    const items = this.onGetOverridesByType(subView) || [];
    if (items.length === 0) {
      return '<div class="subscreen-empty">No areas selected yet.</div>';
    }
    return `
      <div class="override-list subscreen-item-list">
        ${items.map((ov, i) => {
          const areaText = formatAreaBadge(ov.areaM2);
          const subText = ov.subtitle ? ` · ${escapeHtml(ov.subtitle)}` : '';
          const itemTitle = subView === 'building'
            ? (ov.label || 'Building')
            : `${ov.label || 'Area'}${items.length > 1 ? ` ${i + 1}` : ''}`;
          return `
            <div class="override-item" data-wizard-ov-id="${escapeHtml(ov.id)}">
              <button type="button" class="btn btn-sm btn-square-icon btn-delete-override wizard-btn-del-ov" data-del-ov-id="${escapeHtml(ov.id)}" title="Remove selection">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
              </button>
              ${ov.isSimulatedBuilding ? `
                <button type="button" class="btn btn-sm btn-square-icon btn-edit-building-3d wizard-btn-edit-building" data-edit-building-id="${escapeHtml(ov.id)}" title="Edit 3D building">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M12 20h9"></path>
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
                  </svg>
                </button>
              ` : ''}
              <div class="override-item-title">
                <span>${escapeHtml(itemTitle)}</span>
                ${areaText ? `<span class="subscreen-item-area">${areaText}${subText}</span>` : ''}
              </div>
              <div class="view-item-thumb ${ov.thumbnail ? '' : 'is-placeholder'}">
                ${ov.thumbnail ? `<img src="${ov.thumbnail}" alt="${escapeHtml(itemTitle)}" />` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  _renderStep3Html(counts) {
    const panelCount = this.onGetPanelCount();

    if (!this.selectionSubView) {
      const renderHubBtn = (key, title, subtitle, count, iconSvg) => `
        <button type="button" class="selection-hub-btn" data-open-subview="${key}">
          <span class="selection-hub-icon">${iconSvg}</span>
          <span class="selection-hub-text">
            <span class="selection-hub-title">${title}</span>
            <span class="selection-hub-sub">${subtitle}</span>
          </span>
          ${count > 0 ? `<span class="selection-hub-badge">${count}</span>` : ''}
          <svg class="selection-hub-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
        </button>
      `;

      return `
        <div class="wizard-title">Site Selections</div>
        <div class="wizard-desc">Modify geology, cleared trees, canopy removal, and solar panels in any order.</div>
        <div class="selection-hub-list">
          ${renderHubBtn(
            'to_geology',
            'Mark Geology',
            'Canopy ↔ Geology',
            counts.geology || 0,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle><path d="M8 15l3-5 2 3 2-2 2 4z"></path></svg>`
          )}
          ${renderHubBtn(
            'building',
            'Add Buildings',
            'Simulate 3D or convert canopy',
            counts.buildings || 0,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10.5L12 3l9 7.5"></path><path d="M5 9.5V20h14V9.5"></path></svg>`
          )}
          ${renderHubBtn(
            'already_cleared',
            'Already Cleared',
            'Cut since LiDAR scan',
            counts.alreadyCleared || 0,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle><polyline points="8.5 12.5 11 15 16 9.5"></polyline></svg>`
          )}
          ${renderHubBtn(
            'remove_canopy',
            'Clear Canopy',
            'Remove trees for sun',
            counts.canopy || 0,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle><line x1="9" y1="9" x2="15" y2="15"></line><line x1="15" y1="9" x2="9" y2="15"></line></svg>`
          )}
          ${renderHubBtn(
            'panels',
            'Add Solar Panels',
            'Draw panel areas',
            panelCount || 0,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><line x1="12" y1="15" x2="12" y2="21"></line><line x1="9" y1="18" x2="15" y2="18"></line></svg>`
          )}
          ${renderHubBtn(
            'road_edges',
            'Road Edges',
            'Auto-detect or draw frontage',
            (this.onGetRoadEdges() || []).length,
            `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19L8 5"></path><path d="M20 19L16 5"></path><line x1="12" y1="6" x2="12" y2="9"></line><line x1="12" y1="12" x2="12" y2="15"></line><line x1="12" y1="18" x2="12" y2="20"></line></svg>`
          )}
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step3-done">Done →</button>
        </div>
      `;
    }

    const backHeader = (title) => `
      <div class="subscreen-header">
        <button type="button" class="btn btn-sm subscreen-back-btn wizard-btn-subscreen-back" title="Back to Site Selections">← Back</button>
        <div class="subscreen-title">${title}</div>
      </div>
    `;

    if (this.selectionSubView === 'to_geology') {
      return `
        ${backHeader('Mark Geology')}
        <div class="wizard-desc">Select any canopy that is actually rock, cliff, or opaque terrain.</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step3-geology-loop.gif" alt="Mark geology with Magic Wand or Shape Builder" />
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.geologyViewMode === 'canopy' ? 'active' : ''}" data-geo-view="canopy">Canopy</button>
          <button type="button" class="wizard-switch-btn ${this.geologyViewMode === 'satellite' ? 'active' : ''}" data-geo-view="satellite">Satellite</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-geo-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-geo-shape">Shape Builder</button>
        </div>
        ${this._renderSelectionItemsHtml('to_geology')}
      `;
    }

    if (this.selectionSubView === 'building') {
      return `
        ${backHeader('Add Buildings')}
        <div class="wizard-desc">Simulate a 3D house from a ground footprint, or convert a scanned roof from LiDAR canopy.</div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.buildingViewMode === 'satellite' ? 'active' : ''}" data-building-view="satellite">Satellite</button>
          <button type="button" class="wizard-switch-btn ${this.buildingViewMode === 'canopy' ? 'active' : ''}" data-building-view="canopy">Canopy</button>
        </div>
        <div class="wizard-actions-col">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-sim-building">Simulate 3D Building</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-bld-wand">Convert: Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-bld-shape">Convert: Shape</button>
        </div>
        ${this._renderSelectionItemsHtml('building')}
      `;
    }

    if (this.selectionSubView === 'already_cleared') {
      return `
        ${backHeader('Already Cleared')}
        <div class="wizard-desc">Mark trees already cut since the LiDAR scan (excluded from clearing costs &amp; permits).</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step4-already-cleared-loop.gif" alt="Mark already-cleared areas with Magic Wand or Shape Builder" />
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.clearedViewMode === 'canopy' ? 'active' : ''}" data-cleared-view="canopy">Canopy</button>
          <button type="button" class="wizard-switch-btn ${this.clearedViewMode === 'satellite' ? 'active' : ''}" data-cleared-view="satellite">Satellite</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-cleared-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-cleared-shape">Shape Builder</button>
        </div>
        ${this._renderSelectionItemsHtml('already_cleared')}
      `;
    }

    if (this.selectionSubView === 'remove_canopy') {
      const activeDate = this.onGetDate();
      const activeCloud = this.onGetCloudCover();
      const activeCloudInfo = getCloudLevelInfo(activeCloud);
      return `
        ${backHeader('Clear Canopy')}
        <div class="wizard-desc">Remove trees to see how clearing boosts solar potential.</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step4-canopy-loop.gif" alt="Remove canopy with Magic Wand or Shape Builder" />
        </div>
        <div class="wizard-env-row">
          <div class="wizard-view-switcher wizard-solstice-switcher" role="group" aria-label="Solstice date">
            <button type="button" class="wizard-switch-btn ${activeDate === '2026-06-21' ? 'active' : ''}" data-wizard-date="2026-06-21" title="Summer Solstice (Jun 21)">☀ Summer</button>
            <button type="button" class="wizard-switch-btn ${activeDate === '2026-12-21' ? 'active' : ''}" data-wizard-date="2026-12-21" title="Winter Solstice (Dec 21)">❄ Winter</button>
          </div>
          <div class="cloud-indicators wizard-cloud-switcher" role="group" aria-label="Sunny / cloud cover level">
            ${CLOUD_LEVELS.map((lvl) => `
              <button type="button" class="cloud-indicator-btn ${lvl.pct === activeCloudInfo.pct ? 'active' : ''}" data-wizard-cloud="${lvl.pct}" title="${lvl.label} (${lvl.pct}%)" aria-label="${lvl.label} (${lvl.pct}%)">
                ${lvl.icon}
              </button>
            `).join('')}
          </div>
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.canopyViewMode === 'canopy' ? 'active' : ''}" data-canopy-view="canopy">Canopy</button>
          <button type="button" class="wizard-switch-btn ${this.canopyViewMode === 'potential' ? 'active' : ''}" data-canopy-view="potential">Solar Potential</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-can-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-can-shape">Shape Builder</button>
        </div>
        ${this._renderSelectionItemsHtml('remove_canopy')}
      `;
    }

    if (this.selectionSubView === 'road_edges') {
      const edges = this.onGetRoadEdges() || [];
      const detecting = Boolean(this.onIsDetectingRoadEdges());
      const drawing = Boolean(this.onIsDrawingRoadEdge());
      const listHtml = edges.length === 0
        ? '<div class="subscreen-empty">No road edges marked yet.</div>'
        : `<div class="wizard-items-list">${edges.map((re) => {
            const parts = [re.source === 'auto' ? 'QC RQRR' : 'Manual'];
            if (Number.isFinite(re.lengthM) && re.lengthM > 0) parts.push(`${re.lengthM} m`);
            if (Number.isFinite(re.distanceM)) parts.push(`${re.distanceM} m from lot`);
            return `
              <div class="override-item" data-wizard-road-id="${escapeHtml(re.id)}">
                <button type="button" class="btn btn-sm btn-square-icon btn-delete-override wizard-btn-del-road" data-del-road-id="${escapeHtml(re.id)}" title="Remove road edge">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                  </svg>
                </button>
                <div class="override-item-title">
                  <span class="override-item-name">${escapeHtml(re.name || 'Road Edge')}</span>
                  <span class="subscreen-item-area">${escapeHtml(parts.join(' · '))}</span>
                </div>
              </div>
            `;
          }).join('')}</div>`;
      return `
        ${backHeader('Road Edges')}
        <div class="wizard-desc">Detect nearby roads from Quebec's official RQRR network or draw road edges manually to check the 15 m front wooded buffer.</div>
        <div class="wizard-actions-col">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-road-auto" ${detecting ? 'disabled' : ''}>${detecting ? 'Detecting roads…' : 'Auto-Detect (QC Roads)'}</button>
          <button type="button" class="btn btn-sm ${drawing ? 'active btn-accent' : ''} wizard-btn-road-draw">${drawing ? 'Drawing… (Esc to cancel)' : 'Draw Road Edge'}</button>
        </div>
        ${listHtml}
      `;
    }

    // subView === 'panels'
    return `
      ${backHeader('Add Solar Panels')}
      <div class="wizard-desc">Draw one or more solar panel areas in a sunny spot.</div>
      <div class="wizard-gif-frame">
        <img src="/wizard/step5-add-panels.gif" alt="Draw a solar panel area in a sunny spot" />
      </div>
      <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
        <button type="button" class="wizard-switch-btn ${this.panelsViewMode === 'potential' ? 'active' : ''}" data-panels-view="potential">Solar Potential</button>
        <button type="button" class="wizard-switch-btn ${this.panelsViewMode === 'shadows' ? 'active' : ''}" data-panels-view="shadows">Shadows</button>
      </div>
      <div class="wizard-actions-col">
        <button type="button" class="btn btn-sm btn-accent wizard-btn-draw-panels">${panelCount > 0 ? 'Add Another Panel Area' : 'Draw Panel Area'}</button>
      </div>
      ${this._renderSelectionItemsHtml('panels')}
    `;
  }

  render() {
    if (!this.container) return;

    const counts = this.onGetOverrideCounts();
    let bodyHtml = '';

    if (this.step === 1) {
      bodyHtml = `
        <div class="wizard-title">Pick a Spot</div>
        <div class="wizard-desc">
          ${this.isCheckingCadastre
            ? '<span class="wizard-inline-status"><span class="spinner"></span> Checking Quebec Cadastre lot…</span>'
            : 'Search a town or address, then click your property on the map.'}
        </div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step1-spot.gif" alt="Search a town and click your property" />
        </div>
      `;
    } else if (this.step === 2) {
      const desc = 'A shadow region defines where sun, terrain, and tree shadows are simulated.';
      if (this.subMode === 'cadastre_prompt' && this.cadastreData) {
        const lotStr = this.cadastreData.lot_number ? `Lot ${escapeHtml(this.cadastreData.lot_number)}` : 'this parcel';
        const areaStr = this.cadastreData.area_m2 > 0 ? ` (${Math.round(this.cadastreData.area_m2).toLocaleString()} m²)` : '';
        bodyHtml = `
          <div class="wizard-title">Shadow Region</div>
          <div class="wizard-desc">${desc}</div>
          <div class="wizard-prompt-box">
            Use official Cadastre <strong>${lotStr}</strong>${areaStr} as your shadow region?
          </div>
          <div class="wizard-actions-col">
            <button type="button" class="btn btn-sm btn-accent wizard-btn-use-cadastre">Yes, Use Cadastre Lot</button>
            <button type="button" class="btn btn-sm wizard-btn-draw-manual">No, Draw Manually</button>
          </div>
        `;
      } else {
        bodyHtml = `
          <div class="wizard-title">Draw Shadow Region</div>
          <div class="wizard-desc">${desc}</div>
          <div class="wizard-gif-frame">
            <img src="/wizard/step2-shadow-draw.gif" alt="Draw a shadow region polygon" />
          </div>
          <div class="wizard-actions-row">
            <button type="button" class="btn btn-sm wizard-btn-restart-draw">Redraw</button>
          </div>
        `;
      }
    } else if (this.step === 3) {
      bodyHtml = this._renderStep3Html(counts);
    } else if (this.step === 4) {
      bodyHtml = `
        <div class="wizard-title">Pin Your House</div>
        <div class="wizard-desc">
          ${this.homePinPlaced
            ? '<strong>✓ House pin placed.</strong> Click Next or reposition it.'
            : 'Click the house that will receive solar power.'}
        </div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step5-home-pin.gif" alt="Place pin on house receiving power" />
        </div>
        <div class="wizard-actions-row">
          ${this.homePinPlaced ? '<button type="button" class="btn btn-sm wizard-btn-repick-pin">Move Pin</button>' : ''}
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step4-next" ${this.homePinPlaced ? '' : 'disabled'}>Next →</button>
        </div>
      `;
    } else if (this.step === 5) {
      bodyHtml = `
        <div class="wizard-title">Frame Your View</div>
        <div class="wizard-desc">Pan and zoom the map to a view that fits this location.</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step6-zoom-view.gif" alt="Zoom and frame your site view" />
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step5-next">Next →</button>
        </div>
      `;
    } else if (this.step === 6) {
      const suggested = this.onGetSuggestedName() || '';
      bodyHtml = `
        <div class="wizard-title">Name This Location</div>
        <div class="wizard-desc">Give your new site profile a name to save it.</div>
        <input type="text" class="wizard-name-input" placeholder="e.g., Gore Homestead" value="${escapeHtml(suggested)}" />
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-save">Save Profile</button>
        </div>
      `;
    }

    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('wizard-step-1', Boolean(this.isActive && this.step === 1));
    }

    const stepKey = `${this.step}:${this.subMode || ''}:${this.selectionSubView || ''}`;
    if (this._mobileGifStepKey !== stepKey) {
      this._mobileGifStepKey = stepKey;
      this.mobileGifOpen = false;
    }
    const hasGif = bodyHtml.includes('wizard-gif-frame');

    this.container.innerHTML = `
      <div class="wizard-card-body ${this.mobileGifOpen ? 'mobile-gif-open' : ''}">
        <div class="wizard-header">
          <span class="wizard-step-pill">Step ${this.step} of ${TOTAL_STEPS}</span>
          <div class="wizard-header-actions">
            ${hasGif ? `<button type="button" class="wizard-gif-toggle-btn" title="Toggle tutorial animation">${this.mobileGifOpen ? 'Hide tip' : '? How-to'}</button>` : ''}
            <button type="button" class="wizard-cancel-btn" title="Cancel new profile">Cancel</button>
          </div>
        </div>
        ${bodyHtml}
      </div>
    `;

    this._bindStepEvents();
  }

  _bindStepEvents() {
    const gifToggleBtn = this.container.querySelector('.wizard-gif-toggle-btn');
    if (gifToggleBtn) {
      gifToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.mobileGifOpen = !this.mobileGifOpen;
        this.render();
      });
    }

    const cancelBtn = this.container.querySelector('.wizard-cancel-btn');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.cancel();
      });
    }

    const useCadBtn = this.container.querySelector('.wizard-btn-use-cadastre');
    if (useCadBtn) {
      useCadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.cadastreData?.simplified_polygon) {
          this._commitShadowRegionAndBuild(this.cadastreData.simplified_polygon);
        }
      });
    }

    const drawManualBtn = this.container.querySelector('.wizard-btn-draw-manual');
    if (drawManualBtn) {
      drawManualBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.subMode = 'manual_draw';
        this.render();
        this._beginManualShadowDraw();
      });
    }

    const restartDrawBtn = this.container.querySelector('.wizard-btn-restart-draw');
    if (restartDrawBtn) {
      restartDrawBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._beginManualShadowDraw();
      });
    }

    // Step 3 Hub navigation buttons
    this.container.querySelectorAll('[data-open-subview]').forEach((btn) => {
      const subView = btn.getAttribute('data-open-subview');
      btn.addEventListener('mouseenter', () => {
        if (subView === 'road_edges') {
          this.onSetRoadOverlayVisible(true);
        } else if (subView) {
          this.boxDrawer?.setHoveredSelectionType?.(subView);
        }
      });
      btn.addEventListener('mouseleave', () => {
        if (subView === 'road_edges') {
          this.onSetRoadOverlayVisible(this.selectionSubView === 'road_edges');
        } else {
          this.boxDrawer?.setHoveredSelectionType?.(null);
        }
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.boxDrawer?.setHoveredSelectionType?.(null);
        if (subView) {
          this._openSelectionSubView(subView);
        }
      });
    });

    const step3Done = this.container.querySelector('.wizard-btn-step3-done');
    if (step3Done) {
      step3Done.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep4HomePin();
      });
    }

    // Step 3 Sub-screen Back button
    const subBackBtn = this.container.querySelector('.wizard-btn-subscreen-back');
    if (subBackBtn) {
      subBackBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep3SelectionsHub();
      });
    }

    // Geology sub-screen
    this.container.querySelectorAll('[data-geo-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-geo-view');
        if (mode === 'canopy' || mode === 'satellite') {
          this._setGeologyViewMode(mode);
        }
      });
    });

    const geoWandBtn = this.container.querySelector('.wizard-btn-geo-wand');
    if (geoWandBtn) {
      geoWandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideWand('to_geology');
      });
    }

    const geoShapeBtn = this.container.querySelector('.wizard-btn-geo-shape');
    if (geoShapeBtn) {
      geoShapeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideDraw('to_geology');
      });
    }

    // Buildings sub-screen
    this.container.querySelectorAll('[data-building-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-building-view');
        if (mode === 'satellite' || mode === 'canopy') {
          this._setBuildingViewMode(mode);
        }
      });
    });

    const simBuildingBtn = this.container.querySelector('.wizard-btn-sim-building');
    if (simBuildingBtn) {
      simBuildingBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartSimulateBuilding();
      });
    }

    const bldWandBtn = this.container.querySelector('.wizard-btn-bld-wand');
    if (bldWandBtn) {
      bldWandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideWand('building');
      });
    }

    const bldShapeBtn = this.container.querySelector('.wizard-btn-bld-shape');
    if (bldShapeBtn) {
      bldShapeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideDraw('building');
      });
    }

    // Already Cleared sub-screen
    this.container.querySelectorAll('[data-cleared-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-cleared-view');
        if (mode === 'canopy' || mode === 'satellite') {
          this._setClearedViewMode(mode);
        }
      });
    });

    const clearedWandBtn = this.container.querySelector('.wizard-btn-cleared-wand');
    if (clearedWandBtn) {
      clearedWandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideWand('already_cleared');
      });
    }

    const clearedShapeBtn = this.container.querySelector('.wizard-btn-cleared-shape');
    if (clearedShapeBtn) {
      clearedShapeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onStartOverrideDraw('already_cleared');
      });
    }

    // Clear Canopy sub-screen
    const canWandBtn = this.container.querySelector('.wizard-btn-can-wand');
    if (canWandBtn) {
      canWandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._setCanopyViewMode('canopy');
        this.onStartOverrideWand('remove_canopy');
      });
    }

    const canShapeBtn = this.container.querySelector('.wizard-btn-can-shape');
    if (canShapeBtn) {
      canShapeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._setCanopyViewMode('canopy');
        this.onStartOverrideDraw('remove_canopy');
      });
    }

    this.container.querySelectorAll('[data-wizard-date]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const dateStr = btn.getAttribute('data-wizard-date');
        if (!dateStr) return;
        this.render();
        await this.onSetDate(dateStr);
        if (this.isActive) this.render();
      });
    });

    this.container.querySelectorAll('[data-wizard-cloud]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pct = parseInt(btn.getAttribute('data-wizard-cloud'), 10);
        if (Number.isFinite(pct)) {
          this.onSetCloudCover(pct / 100);
          this.render();
        }
      });
    });

    this.container.querySelectorAll('[data-canopy-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-canopy-view');
        if (mode === 'canopy' || mode === 'potential') {
          this._setCanopyViewMode(mode);
        }
      });
    });

    // Road Edges sub-screen
    const roadAutoBtn = this.container.querySelector('.wizard-btn-road-auto');
    if (roadAutoBtn) {
      roadAutoBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ctxPoly = this.boxDrawer?.getSelection?.()?.contextPolygon || null;
        await this.onAutoDetectRoadEdges(ctxPoly);
        if (this.isActive) this.render();
      });
    }
    const roadDrawBtn = this.container.querySelector('.wizard-btn-road-draw');
    if (roadDrawBtn) {
      roadDrawBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ctxPoly = this.boxDrawer?.getSelection?.()?.contextPolygon || null;
        this.onStartRoadEdgeDraw(ctxPoly);
        if (this.isActive) this.render();
      });
    }
    this.container.querySelectorAll('[data-wizard-road-id]').forEach((row) => {
      const roadId = row.getAttribute('data-wizard-road-id');
      row.addEventListener('mouseenter', () => this.onSetHoveredRoadEdge(roadId));
      row.addEventListener('mouseleave', () => this.onSetHoveredRoadEdge(null));
    });
    this.container.querySelectorAll('.wizard-btn-del-road').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const roadId = btn.getAttribute('data-del-road-id');
        if (roadId) {
          this.onRemoveRoadEdge(roadId);
          if (this.isActive) this.render();
        }
      });
    });

    // Panels sub-screen
    this.container.querySelectorAll('[data-panels-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-panels-view');
        if (mode === 'potential' || mode === 'shadows') {
          this._setPanelsViewMode(mode);
        }
      });
    });

    const drawPanelsBtn = this.container.querySelector('.wizard-btn-draw-panels');
    if (drawPanelsBtn) {
      drawPanelsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const panelCount = this.onGetPanelCount();
        this.onStartPanelDraw(panelCount > 0);
      });
    }

    // Existing items list inside sub-screens (hover/tap highlight + delete)
    let selectedWizardOvId = null;
    this.container.querySelectorAll('[data-wizard-ov-id]').forEach((row) => {
      const ovId = row.getAttribute('data-wizard-ov-id');
      row.addEventListener('mouseenter', () => {
        this.boxDrawer?.setHoveredOverrideId?.(ovId);
      });
      row.addEventListener('mouseleave', () => {
        this.boxDrawer?.setHoveredOverrideId?.(selectedWizardOvId);
      });
      row.addEventListener('click', (e) => {
        if (e.target.closest('.wizard-btn-del-ov')) return;
        e.stopPropagation();
        const isSame = selectedWizardOvId === ovId;
        selectedWizardOvId = isSame ? null : ovId;
        this.container.querySelectorAll('[data-wizard-ov-id]').forEach((r) => {
          r.classList.toggle('is-selected-highlight', r.getAttribute('data-wizard-ov-id') === selectedWizardOvId);
        });
        this.boxDrawer?.setHoveredOverrideId?.(selectedWizardOvId);
      });
    });

    this.container.querySelectorAll('.wizard-btn-del-ov').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ovId = btn.getAttribute('data-del-ov-id');
        if (ovId) {
          this.onDeleteOverride(ovId);
        }
      });
    });

    this.container.querySelectorAll('.wizard-btn-edit-building').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ovId = btn.getAttribute('data-edit-building-id');
        if (ovId) {
          this.onEditBuilding(ovId);
        }
      });
    });

    this.container.querySelectorAll('.wizard-btn-del-panel').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-del-panel-idx'), 10);
        if (Number.isFinite(idx)) {
          this.onDeletePanelArea(idx);
        }
      });
    });

    // Step 4: Home Pin
    const repickBtn = this.container.querySelector('.wizard-btn-repick-pin');
    if (repickBtn) {
      repickBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.homePinPlaced = false;
        this._attachMapClick();
        this._setMapCursor('crosshair');
        this.render();
      });
    }

    const step4Next = this.container.querySelector('.wizard-btn-step4-next');
    if (step4Next) {
      step4Next.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep5ZoomView();
      });
    }

    // Step 5: Zoom View
    const step5Next = this.container.querySelector('.wizard-btn-step5-next');
    if (step5Next) {
      step5Next.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep6NameSave();
      });
    }

    // Step 6: Name & Save
    const saveBtn = this.container.querySelector('.wizard-btn-save');
    const nameInput = this.container.querySelector('.wizard-name-input');
    const doSave = () => {
      const name = (nameInput?.value || '').trim();
      this.cleanup();
      this.onSaveProfile(name);
    };
    if (saveBtn) {
      saveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        doSave();
      });
    }
    if (nameInput) {
      nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          doSave();
        }
      });
    }
  }
}
