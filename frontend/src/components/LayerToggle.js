/**
 * LayerToggle Component
 * Google Maps–style base map & Shadow Box layer selector:
 * - Primary preview tile shows the alternate base map (Map <-> Satellite) for single-click swap
 * - Hover (or touch expand button) reveals horizontal tray with Base Map + Shadow Box overlays:
 *   Geology, Canopy, Shadows (on by default), and Potential (mutually exclusive with Shadows/Geology/Canopy).
 */

const THUMB_ART = {
  osm: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#dbeafe"/>
    <path d="M0 14 Q18 18 28 0 L48 0 L48 48 L0 48 Z" fill="#dcfce7"/>
    <path d="M26 48 Q28 24 48 16 L48 26 Q34 32 34 48 Z" fill="#93c5fd"/>
    <path d="M-2 30 L50 14" stroke="#f59e0b" stroke-width="3.2"/>
    <path d="M12 -2 L22 50" stroke="#ffffff" stroke-width="2.6"/>
    <path d="M0 16 L48 36" stroke="#ffffff" stroke-width="1.8" opacity="0.85"/>
    <rect x="6" y="7" width="8" height="6" rx="1" fill="#cbd5e1"/>
    <rect x="30" y="6" width="9" height="7" rx="1" fill="#cbd5e1"/>
  </svg>`,
  esri: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#1e3a24"/>
    <ellipse cx="14" cy="16" rx="14" ry="12" fill="#2f5233"/>
    <ellipse cx="36" cy="34" rx="15" ry="14" fill="#3f6212" opacity="0.85"/>
    <path d="M0 36 Q18 24 30 20 T48 8" fill="none" stroke="#a8a29e" stroke-width="2.4" opacity="0.75"/>
    <circle cx="10" cy="30" r="6" fill="#14532d"/>
    <circle cx="32" cy="14" r="7" fill="#166534"/>
    <rect x="20" y="26" width="6" height="5" rx="0.8" fill="#cbd5e1" opacity="0.85"/>
  </svg>`,
  geology: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#44403c"/>
    <path d="M0 34 Q14 14 28 22 T48 14 L48 48 L0 48 Z" fill="#78716c"/>
    <path d="M0 40 Q18 24 30 30 T48 24 L48 48 L0 48 Z" fill="#a8a29e"/>
    <path d="M4 30 Q18 14 34 22" fill="none" stroke="#e7e5e4" stroke-width="1.4" opacity="0.65"/>
    <path d="M18 10 L26 10 L28 17 L16 17 Z" fill="#d6b88d"/>
  </svg>`,
  canopy: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#0f172a"/>
    <circle cx="14" cy="18" r="10" fill="#15803d"/>
    <circle cx="32" cy="16" r="9" fill="#16a34a"/>
    <circle cx="23" cy="29" r="11" fill="#22c55e" opacity="0.88"/>
    <circle cx="37" cy="34" r="8" fill="#166534"/>
    <circle cx="11" cy="35" r="7" fill="#4ade80" opacity="0.7"/>
  </svg>`,
  shadows: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#334155"/>
    <polygon points="0,0 48,0 48,18 0,34" fill="#64748b" opacity="0.45"/>
    <polygon points="8,36 22,20 36,24 22,42" fill="#0f172a" opacity="0.85"/>
    <circle cx="34" cy="12" r="5" fill="#fbbf24"/>
    <polygon points="18,16 30,22 20,30" fill="#0f172a" opacity="0.72"/>
  </svg>`,
  potential: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <defs>
      <linearGradient id="ltPotGrad" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0%" stop-color="#1e3a8a"/>
        <stop offset="30%" stop-color="#3b82f6"/>
        <stop offset="52%" stop-color="#e2e8f0"/>
        <stop offset="75%" stop-color="#f87171"/>
        <stop offset="100%" stop-color="#dc2626"/>
      </linearGradient>
    </defs>
    <rect width="48" height="48" fill="url(#ltPotGrad)"/>
    <circle cx="34" cy="14" r="9" fill="#ef4444" opacity="0.55"/>
    <circle cx="13" cy="34" r="10" fill="#1d4ed8" opacity="0.55"/>
  </svg>`,
  labels: `<svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
    <rect width="48" height="48" fill="#1e3a24"/>
    <ellipse cx="14" cy="34" rx="14" ry="12" fill="#2f5233"/>
    <path d="M0 32 Q18 22 30 18 T48 8" fill="none" stroke="#fde047" stroke-width="1.6" opacity="0.85"/>
    <rect x="8" y="9" width="24" height="7" rx="2.5" fill="rgba(15,23,42,0.75)"/>
    <line x1="12" y1="12.5" x2="28" y2="12.5" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>
    <rect x="16" y="29" width="22" height="6" rx="2" fill="rgba(15,23,42,0.75)"/>
    <line x1="20" y1="32" x2="34" y2="32" stroke="#e2e8f0" stroke-width="1.6" stroke-linecap="round"/>
  </svg>`
};

export class LayerToggle {
  constructor(map, container, options = {}) {
    this.map = map;
    this.container = container;
    this.activeLayer = options.initialLayer === 'esri' ? 'esri' : 'osm';
    this.satelliteLabels = options.satelliteLabels !== false;
    this.onLayerChange = options.onLayerChange || (() => {});
    this.onOverlaysChange = options.onOverlaysChange || (() => {});
    this.onSatelliteLabelsChange = options.onSatelliteLabelsChange || (() => {});

    this.overlays = {
      geology: false,
      canopy: false,
      shadows: true,
      potential: false,
      ...(options.initialOverlays || {})
    };
    if (this.overlays.potential) {
      this.overlays.geology = false;
      this.overlays.canopy = false;
      this.overlays.shadows = false;
    }

    this.availability = {
      hasSim: false,
      hasContextBox: false,
      hasCanopy: false,
      hasGeology: false,
      hasPotential: false
    };

    this.isDrawerOpen = false;
    this._hoverCloseTimer = null;
    this._shadowsBeforePotential = true;
    this.overlayThumbnails = {};
    this.primaryThumbnailUrl = null;
    this.render();
  }

  render() {
    this.wrapper = document.createElement('div');
    this.wrapper.className = 'layers-widget';
    this.wrapper.innerHTML = `
      <div class="glass-panel layers-drawer" role="region" aria-label="Shadow Box layers">
        <div class="layers-group">
          <div class="layers-group-label">Shadow Box</div>
          <div class="layers-tiles-row">
            <button type="button" class="layer-tile-btn" data-overlay="geology" title="Toggle terrain &amp; geology shaded relief inside Shadow Box">
              <div class="layer-tile-thumb">${THUMB_ART.geology}</div>
              <span class="layer-tile-label">Geology</span>
            </button>
            <button type="button" class="layer-tile-btn" data-overlay="canopy" title="Toggle tree canopy height model inside Shadow Box">
              <div class="layer-tile-thumb">${THUMB_ART.canopy}</div>
              <span class="layer-tile-label">Canopy</span>
            </button>
            <button type="button" class="layer-tile-btn" data-overlay="shadows" title="Toggle instantaneous ground shadows">
              <div class="layer-tile-thumb">${THUMB_ART.shadows}</div>
              <span class="layer-tile-label">Shadows</span>
            </button>
            <button type="button" class="layer-tile-btn" data-overlay="potential" title="Toggle Daily Solar Potential heatmap (0=Blue, 100=Red)">
              <div class="layer-tile-thumb">${THUMB_ART.potential}</div>
              <span class="layer-tile-label">Potential</span>
            </button>
          </div>
        </div>
        <div class="layers-group">
          <div class="layers-group-label">Satellite</div>
          <div class="layers-tiles-row">
            <button type="button" class="layer-tile-btn" data-satellite-labels title="Toggle city, street &amp; river labels on Satellite map">
              <div class="layer-tile-thumb">${THUMB_ART.labels}</div>
              <span class="layer-tile-label">Labels</span>
            </button>
          </div>
        </div>
      </div>

      <div class="layers-primary-group">
        <button type="button" class="layers-mobile-expand" title="Open map &amp; Shadow Box layers" aria-expanded="false" aria-label="Open layers menu">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
            <polyline points="2 17 12 22 22 17"></polyline>
            <polyline points="2 12 12 17 22 12"></polyline>
          </svg>
        </button>
        <button type="button" class="layers-primary-btn layer-toggle-btn" title="Switch base map">
          <div class="layers-primary-thumb"></div>
          <div class="layers-primary-footer">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
              <polyline points="2 17 12 22 22 17"></polyline>
              <polyline points="2 12 12 17 22 12"></polyline>
            </svg>
            <span class="layers-primary-text">Layers</span>
          </div>
        </button>
      </div>
    `;

    this.drawer = this.wrapper.querySelector('.layers-drawer');
    this.button = this.wrapper.querySelector('.layers-primary-btn');
    this.primaryThumb = this.wrapper.querySelector('.layers-primary-thumb');
    this.mobileExpandBtn = this.wrapper.querySelector('.layers-mobile-expand');
    this.overlayBtns = Array.from(this.wrapper.querySelectorAll('[data-overlay]'));
    this.labelsBtn = this.wrapper.querySelector('[data-satellite-labels]');

    this.button.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });

    if (this.mobileExpandBtn) {
      this.mobileExpandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setDrawerOpen(!this.isDrawerOpen);
      });
    }

    this.overlayBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        const key = btn.dataset.overlay;
        this.toggleOverlay(key);
      });
    });

    if (this.labelsBtn) {
      this.labelsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.labelsBtn.disabled) return;
        this.toggleSatelliteLabels();
      });
    }

    // Desktop hover open/close with short grace timer
    this.wrapper.addEventListener('mouseenter', () => {
      if (this._hoverCloseTimer) {
        clearTimeout(this._hoverCloseTimer);
        this._hoverCloseTimer = null;
      }
      this.setDrawerOpen(true);
    });

    this.wrapper.addEventListener('mouseleave', () => {
      if (this._hoverCloseTimer) clearTimeout(this._hoverCloseTimer);
      this._hoverCloseTimer = setTimeout(() => {
        this._hoverCloseTimer = null;
        this.setDrawerOpen(false);
      }, 160);
    });

    if (typeof document !== 'undefined') {
      this._onDocClick = (e) => {
        if (this.isDrawerOpen && !this.wrapper.contains(e.target)) {
          this.setDrawerOpen(false);
        }
      };
      document.addEventListener('click', this._onDocClick);
    }

    this.updateButtonUI();
    this.syncOverlayButtonsUI();
    this.container.appendChild(this.wrapper);
  }

  setDrawerOpen(open) {
    this.isDrawerOpen = Boolean(open);
    this.wrapper?.classList.toggle('is-open', this.isDrawerOpen);
    if (this.mobileExpandBtn) {
      this.mobileExpandBtn.setAttribute('aria-expanded', String(this.isDrawerOpen));
    }
  }

  toggle() {
    const nextLayer = this.activeLayer === 'osm' ? 'esri' : 'osm';
    this.setLayer(nextLayer);
  }

  updateButtonUI() {
    const previewLayer = this.activeLayer === 'esri' ? 'osm' : 'esri';
    if (this.primaryThumb) {
      if (this.primaryThumbnailUrl) {
        this.primaryThumb.innerHTML = '';
        const img = document.createElement('img');
        img.src = this.primaryThumbnailUrl;
        img.alt = `${previewLayer === 'esri' ? 'Satellite' : 'Map'} preview`;
        this.primaryThumb.appendChild(img);
      } else {
        this.primaryThumb.innerHTML = THUMB_ART[previewLayer];
      }
    }
    if (this.button) {
      this.button.classList.toggle('active', this.activeLayer === 'esri');
      this.button.title = this.activeLayer === 'esri'
        ? 'Current: Satellite Imagery. Click to switch to Street Map.'
        : 'Current: Street Map. Click to switch to Satellite Imagery.';
    }
    this.syncLabelsButtonUI();
  }

  syncLabelsButtonUI() {
    if (!this.labelsBtn) return;
    const isSatellite = this.activeLayer === 'esri';
    this.labelsBtn.disabled = !isSatellite;
    this.labelsBtn.classList.toggle('active', isSatellite && this.satelliteLabels);
    this.labelsBtn.classList.toggle('is-disabled', !isSatellite);
    this.labelsBtn.title = isSatellite
      ? 'Toggle city, street & river labels on Satellite map'
      : 'Labels toggle is available in Satellite view';
  }

  toggleSatelliteLabels(forceValue = null) {
    if (this.activeLayer !== 'esri') return;
    this.satelliteLabels = forceValue === null ? !this.satelliteLabels : Boolean(forceValue);
    this.syncLabelsButtonUI();
    this._applySatelliteLabelsVisibility();
    this.onSatelliteLabelsChange(this.satelliteLabels);
  }

  _applySatelliteLabelsVisibility() {
    const vis = this.activeLayer === 'esri' && this.satelliteLabels ? 'visible' : 'none';
    for (const id of ['esri-labels-roads-layer', 'esri-labels-places-layer']) {
      if (this.map.getLayer(id)) {
        this.map.setLayoutProperty(id, 'visibility', vis);
      }
    }
  }

  setPrimaryThumbnail(url = null) {
    this.primaryThumbnailUrl = url || null;
    this.updateButtonUI();
  }

  _isOverlayAvailable(key) {
    if (!this.availability.hasSim) return false;
    if (key === 'geology') return Boolean(this.availability.hasGeology);
    if (key === 'canopy') return Boolean(this.availability.hasCanopy);
    if (key === 'shadows') return true;
    if (key === 'potential') return Boolean(this.availability.hasContextBox && this.availability.hasPotential);
    return false;
  }

  syncOverlayButtonsUI() {
    if (!this.overlayBtns) return;
    this.overlayBtns.forEach((btn) => {
      const key = btn.dataset.overlay;
      const available = this._isOverlayAvailable(key);
      const isActive = Boolean(this.overlays[key] && available);
      btn.disabled = !available;
      btn.classList.toggle('active', isActive);
      btn.classList.toggle('is-disabled', !available);
    });
  }

  setOverlayAvailability(avail = {}) {
    this.availability = {
      ...this.availability,
      ...avail
    };
    let changed = false;
    if (this.overlays.potential && !this._isOverlayAvailable('potential')) {
      this.overlays.potential = false;
      this.overlays.shadows = this._shadowsBeforePotential;
      changed = true;
    }
    if (this.overlays.geology && !this._isOverlayAvailable('geology')) {
      this.overlays.geology = false;
      changed = true;
    }
    if (this.overlays.canopy && !this._isOverlayAvailable('canopy')) {
      this.overlays.canopy = false;
      changed = true;
    }
    this.syncOverlayButtonsUI();
    if (changed) {
      this.onOverlaysChange({ ...this.overlays });
    }
  }

  setOverlays(next = {}) {
    this.overlays = {
      ...this.overlays,
      ...next
    };
    this.syncOverlayButtonsUI();
    this.onOverlaysChange({ ...this.overlays });
  }

  toggleOverlay(key) {
    if (!this._isOverlayAvailable(key)) return;
    if (key === 'potential') {
      const turningOn = !this.overlays.potential;
      if (turningOn) {
        this._shadowsBeforePotential = this.overlays.shadows;
        this.overlays.potential = true;
        this.overlays.geology = false;
        this.overlays.canopy = false;
        this.overlays.shadows = false;
      } else {
        this.overlays.potential = false;
        this.overlays.shadows = this._shadowsBeforePotential !== undefined ? this._shadowsBeforePotential : true;
      }
    } else {
      const next = !this.overlays[key];
      this.overlays[key] = next;
      if (next && this.overlays.potential) {
        this.overlays.potential = false;
      }
    }
    this.syncOverlayButtonsUI();
    this.onOverlaysChange({ ...this.overlays });
  }

  setOverlayThumbnails(thumbs = {}) {
    this.overlayThumbnails = { ...(thumbs || {}) };
    if (!this.overlayBtns) return;
    this.overlayBtns.forEach((btn) => {
      const key = btn.dataset.overlay;
      const thumbEl = btn.querySelector('.layer-tile-thumb');
      if (!thumbEl) return;
      const url = this.overlayThumbnails[key];
      if (url) {
        thumbEl.innerHTML = '';
        const img = document.createElement('img');
        img.src = url;
        img.alt = `${key} layer preview`;
        thumbEl.appendChild(img);
      } else {
        thumbEl.innerHTML = THUMB_ART[key] || '';
      }
    });
  }

  getOverlays() {
    return { ...this.overlays };
  }

  setLayer(layerId) {
    if (this.activeLayer === layerId) return;
    this.activeLayer = layerId;
    this.updateButtonUI();

    const apply = () => {
      if (!this.map.getLayer('osm-layer') || !this.map.getLayer('esri-layer')) {
        this.map.once('styledata', apply);
        return;
      }
      const targetLayer = this.activeLayer;
      try {
        if (targetLayer === 'osm') {
          this.map.setLayoutProperty('osm-layer', 'visibility', 'visible');
          this.map.setLayoutProperty('esri-layer', 'visibility', 'none');
        } else {
          this.map.setLayoutProperty('esri-layer', 'visibility', 'visible');
          this.map.setLayoutProperty('osm-layer', 'visibility', 'none');
        }
        this._applySatelliteLabelsVisibility();
        if (typeof this.map.triggerRepaint === 'function') {
          this.map.triggerRepaint();
        }
      } catch (err) {
        console.warn('Error applying layer visibility:', err);
      }
    };
    apply();

    this.onLayerChange(this.activeLayer);
  }
}
