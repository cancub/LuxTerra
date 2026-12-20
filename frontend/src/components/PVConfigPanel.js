/**
 * PVConfigPanel Component
 * Interactive PV system configuration subsection embedded within the Solar & PV Studio card.
 * Controls Rooftop (100% GCR) vs Ground-Mount (45% GCR) deployment modes and live parameter tuning.
 */

export const PV_DEPLOYMENT_MODE_KEY = 'luxterra_deployment_mode';
export const SOLAR_POTENTIAL_SCALE_KEY = 'luxterra_potential_scale';

export class PVConfigPanel {
  constructor(container, onConfigChange = () => {}, options = {}) {
    this.container = container;
    this.onConfigChange = onConfigChange;
    this.isModal = Boolean(options.isModal);

    let savedMode = null;
    let savedPotentialScale = null;
    try {
      if (typeof localStorage !== 'undefined') {
        savedMode = localStorage.getItem(PV_DEPLOYMENT_MODE_KEY);
        savedPotentialScale = localStorage.getItem(SOLAR_POTENTIAL_SCALE_KEY);
      }
    } catch (e) {}

    this.deploymentMode = (savedMode === 'rooftop' || savedMode === 'ground_mount') ? savedMode : 'ground_mount';
    this.potentialScale = (savedPotentialScale === 'rainbow' || savedPotentialScale === 'colorblind') ? savedPotentialScale : 'colorblind';
    this.moduleEfficiency = 0.20; // 20%
    this.systemDerate = 0.80; // 80%
    this.gcr = this.deploymentMode === 'rooftop' ? 1.0 : 0.45; // 45% for ground-mount, 100% for rooftop
    this.includeTreeCanopy = true; // Enabled by default per user request
    this.canopyMode = 'seasonal'; // Seasonal Auto by default per user request
    this.isCollapsed = !this.isModal; // Open by default when in modal, collapsed otherwise

    this.render();
  }

  get effectiveGCR() {
    return this.deploymentMode === 'rooftop' ? 1.0 : 0.45;
  }

  render() {
    this.element = document.createElement('div');
    this.element.className = 'pv-config-section';
    this.element.style.display = 'flex';
    this.element.style.flexDirection = 'column';
    this.element.style.gap = '8px';
    this.element.style.width = '100%';

    this.element.innerHTML = `
      <!-- Collapsible Section Header -->
      <div class="pv-config-header" style="display: ${this.isModal ? 'none' : 'flex'}; align-items: center; justify-content: space-between; cursor: pointer; user-select: none;">
        <span style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); display: flex; align-items: center; gap: 6px;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--accent-solar);">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
          </svg>
          <span>PV System Configuration</span>
        </span>
        <button class="pv-collapse-btn" title="Toggle PV Configuration" style="background: rgba(255, 255, 255, 0.08); border: 1px solid var(--border-card); border-radius: 4px; color: var(--text-primary); cursor: pointer; display: flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0;">
          <svg class="pv-chevron-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="transform: ${this.isCollapsed ? 'rotate(180deg)' : 'rotate(0deg)'}; transition: transform 0.2s ease;">
            <polyline points="18 15 12 9 6 15"></polyline>
          </svg>
        </button>
      </div>

      <!-- Body -->
      <div class="pv-config-body" style="display: ${this.isCollapsed ? 'none' : 'flex'}; flex-direction: column; gap: 10px; margin-top: 4px;">
        <!-- Efficiency & PR Sliders -->
        <div class="pv-accordion" style="display: flex; flex-direction: column; gap: 6px; font-size: 0.78rem;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span style="color: var(--text-secondary);">Module Efficiency (η):</span>
            <span class="efficiency-val" style="font-family: var(--font-mono); font-weight: 600; color: var(--accent-solar);">20.0%</span>
          </div>
          <input type="range" class="efficiency-slider" min="15" max="24" step="0.5" value="20" style="width: 100%; accent-color: var(--accent-solar); cursor: pointer; height: 6px;" />

          <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 4px;">
            <span style="color: var(--text-secondary);">Performance Ratio (PR):</span>
            <span class="derate-val" style="font-family: var(--font-mono); font-weight: 600; color: var(--accent-solar);">80%</span>
          </div>
          <input type="range" class="derate-slider" min="60" max="95" step="1" value="80" style="width: 100%; accent-color: var(--accent-solar); cursor: pointer; height: 6px;" />
        </div>

        <!-- Tree Canopy Shading Section -->
        <div style="border-top: 1px solid var(--border-card); padding-top: 8px; margin-top: 2px; display: flex; flex-direction: column; gap: 8px;">
          <div style="display: flex; align-items: center; justify-content: space-between;">
            <span style="font-weight: 600; font-size: 0.80rem; color: var(--text-primary); display: flex; align-items: center; gap: 6px;">
              <span>🌲 Tree Canopy Shading</span>
            </span>
            <label class="canopy-toggle-switch">
              <input type="checkbox" class="canopy-toggle-input" ${this.includeTreeCanopy ? 'checked' : ''}>
              <span class="canopy-toggle-slider"></span>
            </label>
          </div>

          <!-- Foliage Mode Selector -->
          <div class="canopy-mode-container" style="display: flex; flex-direction: column; gap: 4px; ${this.includeTreeCanopy ? '' : 'opacity: 0.45; pointer-events: none;'}">
            <span style="font-size: 0.74rem; color: var(--text-secondary);">Canopy Foliage Mode:</span>
            <select class="canopy-mode-select" style="width: 100%; background: rgba(0,0,0,0.3); color: var(--text-primary); border: 1px solid var(--border-card); border-radius: 6px; padding: 4px 8px; font-size: 0.76rem; cursor: pointer;">
              <option value="seasonal" ${this.canopyMode === 'seasonal' ? 'selected' : ''}>Auto (Seasonal Phenology)</option>
              <option value="leaf_on" ${this.canopyMode === 'leaf_on' ? 'selected' : ''}>Dense Summer (Leaf-On, 15% τ)</option>
              <option value="leaf_off" ${this.canopyMode === 'leaf_off' ? 'selected' : ''}>Bare Winter (Leaf-Off, 60% τ)</option>
              <option value="bare_terrain" ${this.canopyMode === 'bare_terrain' ? 'selected' : ''}>Bare Terrain Only (Canopy Ignored)</option>
            </select>
          </div>
        </div>

        <!-- Solar Potential Heatmap Color Scale -->
        <div style="border-top: 1px solid var(--border-card); padding-top: 8px; margin-top: 2px; display: flex; flex-direction: column; gap: 4px;">
          <span style="font-size: 0.74rem; color: var(--text-secondary);">Solar Potential Color Scale:</span>
          <select class="potential-scale-select" style="width: 100%; background: rgba(0,0,0,0.3); color: var(--text-primary); border: 1px solid var(--border-card); border-radius: 6px; padding: 4px 8px; font-size: 0.76rem; cursor: pointer;">
            <option value="colorblind" ${this.potentialScale === 'colorblind' ? 'selected' : ''}>Colorblind-Safe (Blue – Red)</option>
            <option value="rainbow" ${this.potentialScale === 'rainbow' ? 'selected' : ''}>Classic Rainbow (Blue – Green – Red)</option>
          </select>
        </div>
      </div>
    `;

    this.header = this.element.querySelector('.pv-config-header');
    this.body = this.element.querySelector('.pv-config-body');
    this.chevron = this.element.querySelector('.pv-chevron-icon');

    if (this.header) {
      this.header.style.display = this.isModal ? 'none' : 'flex';
    }

    if (this.body) {
      this.body.style.display = this.isCollapsed ? 'none' : 'flex';
    }

    this.efficiencySlider = this.element.querySelector('.efficiency-slider');
    this.efficiencyVal = this.element.querySelector('.efficiency-val');
    this.derateSlider = this.element.querySelector('.derate-slider');
    this.derateVal = this.element.querySelector('.derate-val');
    this.canopyToggle = this.element.querySelector('.canopy-toggle-input');
    this.canopyModeSelect = this.element.querySelector('.canopy-mode-select');
    this.canopyModeContainer = this.element.querySelector('.canopy-mode-container');
    this.potentialScaleSelect = this.element.querySelector('.potential-scale-select');

    this.efficiencySlider.addEventListener('input', (e) => {
      this.moduleEfficiency = parseFloat(e.target.value) / 100.0;
      this.efficiencyVal.textContent = `${parseFloat(e.target.value).toFixed(1)}%`;
      this.notifyChange();
    });

    this.derateSlider.addEventListener('input', (e) => {
      this.systemDerate = parseFloat(e.target.value) / 100.0;
      this.derateVal.textContent = `${parseInt(e.target.value, 10)}%`;
      this.notifyChange();
    });

    if (this.canopyToggle) {
      this.canopyToggle.addEventListener('change', (e) => {
        this.includeTreeCanopy = e.target.checked;
        if (this.canopyModeContainer) {
          this.canopyModeContainer.style.opacity = this.includeTreeCanopy ? '1.0' : '0.45';
          this.canopyModeContainer.style.pointerEvents = this.includeTreeCanopy ? 'auto' : 'none';
        }
        this.notifyChange();
      });
    }

    if (this.canopyModeSelect) {
      this.canopyModeSelect.addEventListener('change', (e) => {
        this.canopyMode = e.target.value;
        this.notifyChange();
      });
    }

    if (this.potentialScaleSelect) {
      this.potentialScaleSelect.addEventListener('change', (e) => {
        this.potentialScale = e.target.value === 'rainbow' ? 'rainbow' : 'colorblind';
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(SOLAR_POTENTIAL_SCALE_KEY, this.potentialScale);
          }
        } catch (_) {}
        this.notifyChange();
      });
    }

    if (this.header) {
      this.header.addEventListener('click', () => {
        this.toggleCollapse();
      });
    }

    this.container.appendChild(this.element);
  }

  toggleCollapse() {
    this.isCollapsed = !this.isCollapsed;
    if (this.isCollapsed) {
      this.body.style.display = 'none';
      this.chevron.style.transform = 'rotate(180deg)';
    } else {
      this.body.style.display = 'flex';
      this.chevron.style.transform = 'rotate(0deg)';
      if (typeof this.element.scrollIntoView === 'function') {
        setTimeout(() => {
          this.element.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 50);
      }
    }
  }

  setMode(mode, { silent = false } = {}) {
    const normalized = mode === 'rooftop' ? 'rooftop' : 'ground_mount';
    if (this.deploymentMode === normalized) return;
    this.deploymentMode = normalized;
    this.gcr = this.effectiveGCR;

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PV_DEPLOYMENT_MODE_KEY, normalized);
      }
    } catch (e) {}

    if (!silent) {
      this.notifyChange();
    }
  }

  notifyChange() {
    this.onConfigChange({
      deploymentMode: this.deploymentMode,
      gcr: this.gcr,
      moduleEfficiency: this.moduleEfficiency,
      systemDerate: this.systemDerate,
      includeTreeCanopy: this.includeTreeCanopy,
      canopyMode: this.canopyMode,
      potentialScale: this.potentialScale
    });
  }

  getConfig() {
    return {
      deploymentMode: this.deploymentMode,
      gcr: this.gcr,
      moduleEfficiency: this.moduleEfficiency,
      systemDerate: this.systemDerate,
      includeTreeCanopy: this.includeTreeCanopy,
      canopyMode: this.canopyMode,
      potentialScale: this.potentialScale
    };
  }
}
