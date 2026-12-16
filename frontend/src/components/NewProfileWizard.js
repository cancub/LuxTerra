/**
 * NewProfileWizard Component
 * Enforces a guided, bare-minimum 8-step sequence for creating a new site profile:
 *   1. Pick a spot on the map (with 40px sunny wave ripple)
 *   2. Shadow region (Cadastre lot dull preview Yes/No, or manual draw) + pause while building shadows & solar potential
 *   3. Mark buildings (geology override via Shape Builder or Magic Wand + slider, Canopy/Satellite toggle)
 *   4. Clear canopy (solar potential view + Solstice/Sunny controls + Canopy/Solar Potential switcher)
 *   5. Add solar panels (draw panel area + Solar Potential/Shadows toggle)
 *   6. Pin house receiving power
 *   7. Frame camera view
 *   8. Name & save location
 */

import { CLOUD_LEVELS, getCloudLevelInfo } from '../utils/cloudModel.js';

const WIZARD_CADASTRE_SOURCE_ID = 'luxterra-wizard-cadastre-preview';
const WIZARD_CADASTRE_FILL_ID = 'luxterra-wizard-cadastre-preview-fill';
const WIZARD_CADASTRE_LINE_ID = 'luxterra-wizard-cadastre-preview-line';

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class NewProfileWizard {
  /**
   * @param {{
   *   map: any,
   *   container: HTMLElement,
   *   boxDrawer: any,
   *   onStartOverrideDraw: (type: string) => void,
   *   onStartOverrideWand: (type: string) => void,
   *   onCloseWandAdjuster: () => void,
   *   onSetOverlays: (overlays: { shadows?: boolean, geology?: boolean, canopy?: boolean, potential?: boolean }) => void,
   *   onRunSimulationAndWait: () => Promise<void>,
   *   onSetHomePoint: (pt: [number, number] | null) => void,
   *   onGetHomePoint: () => [number, number] | null,
   *   onGetOverrideCounts: () => { geology: number, canopy: number },
   *   onGetSuggestedName: () => string,
   *   onSaveProfile: (name: string) => void,
   *   onCancel: () => void,
   *   showToast?: (msg: string, type?: string) => void
   * }} options
   */
  constructor(options = {}) {
    this.map = options.map;
    this.container = options.container;
    this.boxDrawer = options.boxDrawer;
    this.onStartOverrideDraw = options.onStartOverrideDraw || (() => {});
    this.onStartOverrideWand = options.onStartOverrideWand || (() => {});
    this.onCloseWandAdjuster = options.onCloseWandAdjuster || (() => {});
    this.onStartPanelDraw = options.onStartPanelDraw || (() => {});
    this.onGetPanelCount = options.onGetPanelCount || (() => 0);
    this.onSetOverlays = options.onSetOverlays || (() => {});
    this.onEnsureSatelliteBase = options.onEnsureSatelliteBase || (() => {});
    this.onRunSimulationAndWait = options.onRunSimulationAndWait || (async () => {});
    this.onGetDate = options.onGetDate || (() => '2026-06-21');
    this.onSetDate = options.onSetDate || (async () => {});
    this.onGetCloudCover = options.onGetCloudCover || (() => 0);
    this.onSetCloudCover = options.onSetCloudCover || (() => {});
    this.onSetHomePoint = options.onSetHomePoint || (() => {});
    this.onGetHomePoint = options.onGetHomePoint || (() => null);
    this.onGetOverrideCounts = options.onGetOverrideCounts || (() => ({ geology: 0, canopy: 0 }));
    this.onGetSuggestedName = options.onGetSuggestedName || (() => '');
    this.onSaveProfile = options.onSaveProfile || (() => {});
    this.onCancel = options.onCancel || (() => {});
    this.showToast = options.showToast || (() => {});

    this.isActive = false;
    this.step = 1; // 1..9
    this.subMode = 'cadastre_prompt'; // for step 2: 'cadastre_prompt' | 'manual_draw'
    this.isCheckingCadastre = false;
    this.isBuildingSim = false;
    this.pickedPoint = null;
    this.cadastreData = null;
    this.step3ViewMode = 'canopy'; // 'canopy' | 'satellite'
    this.step4ClearedViewMode = 'canopy'; // 'canopy' | 'satellite'
    this.step5CanopyViewMode = 'potential'; // 'potential' | 'canopy'
    this.step5ShowSwitcher = false;
    this.step6PanelsViewMode = 'potential'; // 'potential' | 'shadows'
    this.homePinPlaced = false;
    this._pauseOverlayEl = null;

    this._onMapClick = this._onMapClick.bind(this);
  }

  start() {
    this.cleanup();
    this.isActive = true;
    this.step = 1;
    this.subMode = 'cadastre_prompt';
    this.isCheckingCadastre = false;
    this.isBuildingSim = false;
    this.pickedPoint = null;
    this.cadastreData = null;
    this.step3ViewMode = 'canopy';
    this.step4ClearedViewMode = 'canopy';
    this.step5CanopyViewMode = 'potential';
    this.step5ShowSwitcher = false;
    this.step6PanelsViewMode = 'potential';
    this.homePinPlaced = false;

    this.onSetHomePoint(null);
    this.onEnsureSatelliteBase();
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
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('wizard-active');
    }
    this._detachMapClick();
    this._setMapCursor('');
    this._clearCadastrePreview();
    this._hidePauseOverlay();
    this.onCloseWandAdjuster();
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

    if (this.step === 7) {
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
    this._enterStep3Geology();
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

  _enterStep3Geology() {
    this.step = 3;
    this.step3ViewMode = 'canopy';
    this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    this.render();
  }

  _setStep3ViewMode(mode) {
    this.step3ViewMode = mode;
    if (mode === 'satellite') {
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    } else {
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    }
    this.render();
  }

  _enterStep4AlreadyCleared() {
    this.onCloseWandAdjuster();
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
    this.step = 4;
    this.step4ClearedViewMode = 'canopy';
    this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    this.render();
  }

  _setStep4ClearedViewMode(mode) {
    this.step4ClearedViewMode = mode;
    if (mode === 'satellite') {
      this.onSetOverlays({ canopy: false, geology: false, shadows: false, potential: false });
    } else {
      this.onSetOverlays({ canopy: true, geology: true, shadows: false, potential: false });
    }
    this.render();
  }

  _enterStep5Canopy() {
    this.onCloseWandAdjuster();
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
    this.step = 5;
    this.step5CanopyViewMode = 'potential';
    this.step5ShowSwitcher = false;
    this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    this.render();
  }

  _setStep5CanopyViewMode(mode) {
    this.step5CanopyViewMode = mode;
    if (mode === 'canopy') {
      this.onSetOverlays({ canopy: true, potential: false, shadows: false, geology: false });
    } else {
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    }
    this.render();
  }

  _enterStep6AddPanels() {
    this.onCloseWandAdjuster();
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
    this.step = 6;
    this.step6PanelsViewMode = 'potential';
    this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    this.render();
  }

  _setStep6PanelsViewMode(mode) {
    this.step6PanelsViewMode = mode;
    if (mode === 'shadows') {
      this.onSetOverlays({ shadows: true, potential: false, canopy: false, geology: false });
    } else {
      this.onSetOverlays({ potential: true, canopy: false, shadows: false, geology: false });
    }
    this.render();
  }

  _enterStep7HomePin() {
    this.onCloseWandAdjuster();
    if (this.boxDrawer?.isDrawingActive) {
      this.boxDrawer.cancelDrawing({ preserveHistory: false });
    }
    this.step = 7;
    this.homePinPlaced = Boolean(this.onGetHomePoint());
    this.onSetOverlays({ shadows: true, potential: false, canopy: false, geology: false });
    if (!this.homePinPlaced) {
      this._attachMapClick();
      this._setMapCursor('crosshair');
    }
    this.render();
  }

  _enterStep8ZoomView() {
    this._detachMapClick();
    this._setMapCursor('');
    this.step = 8;
    this.render();
  }

  _enterStep9NameSave() {
    this.step = 9;
    this.render();
    const input = this.container?.querySelector('.wizard-name-input');
    if (input) {
      setTimeout(() => input.focus(), 40);
    }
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
      bodyHtml = `
        <div class="wizard-title">Mark Buildings</div>
        <div class="wizard-desc">Select any canopy that is actually a building or roof.${counts.geology > 0 ? ` <strong>(${counts.geology} marked)</strong>` : ''}</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step3-geology-loop.gif" alt="Mark buildings with Magic Wand or Shape Builder" />
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.step3ViewMode === 'canopy' ? 'active' : ''}" data-step3-view="canopy">Canopy</button>
          <button type="button" class="wizard-switch-btn ${this.step3ViewMode === 'satellite' ? 'active' : ''}" data-step3-view="satellite">Satellite</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-geo-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-geo-shape">Shape Builder</button>
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step3-done">Done →</button>
        </div>
      `;
    } else if (this.step === 4) {
      bodyHtml = `
        <div class="wizard-title">Already Cleared</div>
        <div class="wizard-desc">Mark trees already cut since the LiDAR scan (excluded from clearing costs &amp; permits).${counts.alreadyCleared > 0 ? ` <strong>(${counts.alreadyCleared} marked)</strong>` : ''}</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step4-already-cleared-loop.gif" alt="Mark already-cleared areas with Magic Wand or Shape Builder" />
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.step4ClearedViewMode === 'canopy' ? 'active' : ''}" data-step4-cleared-view="canopy">Canopy</button>
          <button type="button" class="wizard-switch-btn ${this.step4ClearedViewMode === 'satellite' ? 'active' : ''}" data-step4-cleared-view="satellite">Satellite</button>
        </div>
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-cleared-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-cleared-shape">Shape Builder</button>
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step4-cleared-done">Done →</button>
        </div>
      `;
    } else if (this.step === 5) {
      const activeDate = this.onGetDate();
      const activeCloud = this.onGetCloudCover();
      const activeCloudInfo = getCloudLevelInfo(activeCloud);
      bodyHtml = `
        <div class="wizard-title">Clear Canopy</div>
        <div class="wizard-desc">Remove trees to see how clearing boosts solar potential.${counts.canopy > 0 ? ` <strong>(${counts.canopy} cleared)</strong>` : ''}</div>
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
        ${this.step5ShowSwitcher ? `
          <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
            <button type="button" class="wizard-switch-btn ${this.step5CanopyViewMode === 'canopy' ? 'active' : ''}" data-view="canopy">Canopy</button>
            <button type="button" class="wizard-switch-btn ${this.step5CanopyViewMode === 'potential' ? 'active' : ''}" data-view="potential">Solar Potential</button>
          </div>
        ` : ''}
        <div class="wizard-tool-row">
          <button type="button" class="btn btn-sm wizard-btn-can-wand">Magic Wand</button>
          <button type="button" class="btn btn-sm wizard-btn-can-shape">Shape Builder</button>
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step5-canopy-done">Done →</button>
        </div>
      `;
    } else if (this.step === 6) {
      const panelCount = this.onGetPanelCount();
      bodyHtml = `
        <div class="wizard-title">Add Solar Panels</div>
        <div class="wizard-desc">Draw one or more solar panel areas in a sunny spot.${panelCount > 0 ? ` <strong>(${panelCount} placed)</strong>` : ''}</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step5-add-panels.gif" alt="Draw a solar panel area in a sunny spot" />
        </div>
        <div class="wizard-view-switcher" role="group" aria-label="Switch map view">
          <button type="button" class="wizard-switch-btn ${this.step6PanelsViewMode === 'potential' ? 'active' : ''}" data-step6-view="potential">Solar Potential</button>
          <button type="button" class="wizard-switch-btn ${this.step6PanelsViewMode === 'shadows' ? 'active' : ''}" data-step6-view="shadows">Shadows</button>
        </div>
        <div class="wizard-actions-col">
          <button type="button" class="btn btn-sm wizard-btn-draw-panels">${panelCount > 0 ? 'Add Another Panel Area' : 'Draw Panel Area'}</button>
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step6-panels-done">Done →</button>
        </div>
      `;
    } else if (this.step === 7) {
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
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step7-next" ${this.homePinPlaced ? '' : 'disabled'}>Next →</button>
        </div>
      `;
    } else if (this.step === 8) {
      bodyHtml = `
        <div class="wizard-title">Frame Your View</div>
        <div class="wizard-desc">Pan and zoom the map to a view that fits this location.</div>
        <div class="wizard-gif-frame">
          <img src="/wizard/step6-zoom-view.gif" alt="Zoom and frame your site view" />
        </div>
        <div class="wizard-actions-row">
          <button type="button" class="btn btn-sm btn-accent wizard-btn-step8-next">Next →</button>
        </div>
      `;
    } else if (this.step === 9) {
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

    this.container.innerHTML = `
      <div class="wizard-card-body">
        <div class="wizard-header">
          <span class="wizard-step-pill">Step ${this.step} of 9</span>
          <button type="button" class="wizard-cancel-btn" title="Cancel new profile">Cancel</button>
        </div>
        ${bodyHtml}
      </div>
    `;

    this._bindStepEvents();
  }

  _bindStepEvents() {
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

    this.container.querySelectorAll('[data-step3-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-step3-view');
        if (mode === 'canopy' || mode === 'satellite') {
          this._setStep3ViewMode(mode);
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

    const step3Done = this.container.querySelector('.wizard-btn-step3-done');
    if (step3Done) {
      step3Done.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep4AlreadyCleared();
      });
    }

    this.container.querySelectorAll('[data-step4-cleared-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-step4-cleared-view');
        if (mode === 'canopy' || mode === 'satellite') {
          this._setStep4ClearedViewMode(mode);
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

    const step4ClearedDone = this.container.querySelector('.wizard-btn-step4-cleared-done');
    if (step4ClearedDone) {
      step4ClearedDone.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep5Canopy();
      });
    }

    const canWandBtn = this.container.querySelector('.wizard-btn-can-wand');
    if (canWandBtn) {
      canWandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.step5ShowSwitcher = true;
        this._setStep5CanopyViewMode('canopy');
        this.onStartOverrideWand('remove_canopy');
      });
    }

    const canShapeBtn = this.container.querySelector('.wizard-btn-can-shape');
    if (canShapeBtn) {
      canShapeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.step5ShowSwitcher = true;
        this._setStep5CanopyViewMode('canopy');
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

    this.container.querySelectorAll('.wizard-switch-btn[data-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-view');
        if (mode === 'canopy' || mode === 'potential') {
          this._setStep5CanopyViewMode(mode);
        }
      });
    });

    const step5CanopyDone = this.container.querySelector('.wizard-btn-step5-canopy-done');
    if (step5CanopyDone) {
      step5CanopyDone.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep6AddPanels();
      });
    }

    this.container.querySelectorAll('[data-step6-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.getAttribute('data-step6-view');
        if (mode === 'potential' || mode === 'shadows') {
          this._setStep6PanelsViewMode(mode);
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

    const step6PanelsDone = this.container.querySelector('.wizard-btn-step6-panels-done');
    if (step6PanelsDone) {
      step6PanelsDone.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep7HomePin();
      });
    }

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

    const step7Next = this.container.querySelector('.wizard-btn-step7-next');
    if (step7Next) {
      step7Next.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep8ZoomView();
      });
    }

    const step8Next = this.container.querySelector('.wizard-btn-step8-next');
    if (step8Next) {
      step8Next.addEventListener('click', (e) => {
        e.stopPropagation();
        this._enterStep9NameSave();
      });
    }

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
