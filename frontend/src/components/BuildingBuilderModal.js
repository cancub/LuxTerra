/**
 * BuildingBuilderModal Component
 * Interactive 3D house builder that flies the MapLibre camera to ~80 ft up and
 * ~80 ft off to the side of the selected footprint, previews the live 3D model
 * via Building3DLayer, and lets the user customize storeys, wall height, roof
 * shape, roof pitch, and ridge orientation.
 */

import {
  BUILDING_STOREY_PRESETS,
  ROOF_TYPE_PRESETS,
  FEET_PER_METER,
  createDefaultBuildingSpec,
  estimateFootprintRidgeAzimuth,
  computeBuildingMetrics,
  computeBuildingBuilderCamera
} from '../utils/buildingGeometry.js';

function degToPitchTwelve(deg) {
  if (!Number.isFinite(deg) || deg <= 0.1) return '0/12';
  const rise = Math.tan((deg * Math.PI) / 180) * 12;
  return `${rise.toFixed(1)}/12`;
}

export class BuildingBuilderModal {
  constructor({ map, building3DLayer }) {
    this.map = map;
    this.building3DLayer = building3DLayer;
    this.element = null;
    this.previousCamera = null;
    this._onKeyDown = null;
  }

  isOpen() {
    return Boolean(this.element);
  }

  close(restoreCamera = true) {
    if (this._onKeyDown) {
      window.removeEventListener('keydown', this._onKeyDown);
      this._onKeyDown = null;
    }
    if (this.element) {
      this.element.remove();
      this.element = null;
    }
    this.building3DLayer?.setPreviewBuilding?.(null);

    if (restoreCamera && this.previousCamera && this.map && typeof this.map.flyTo === 'function') {
      const prev = this.previousCamera;
      this.previousCamera = null;
      this.map.flyTo({
        center: prev.center,
        zoom: prev.zoom,
        pitch: prev.pitch,
        bearing: prev.bearing,
        duration: 700,
        essential: true
      });
    } else {
      this.previousCamera = null;
    }
  }

  /**
   * Opens the 3D building builder for a drawn footprint polygon.
   * @param {{
   *   id?: string | null,
   *   polygon: Array<[number, number]>,
   *   initialSpec?: object | null,
   *   onSave: (spec: object) => void,
   *   onCancel?: () => void
   * }} opts
   */
  open({ id = null, polygon, initialSpec = null, onSave, onCancel }) {
    this.close(false);
    if (typeof document === 'undefined' || !document.body || !Array.isArray(polygon) || polygon.length < 3) {
      return;
    }

    const defaultAz = estimateFootprintRidgeAzimuth(polygon);
    const spec = createDefaultBuildingSpec({
      ridge_azimuth_deg: defaultAz,
      ...(initialSpec || {}),
      mode: 'simulated'
    });

    // Save camera so we can smoothly restore when Done/Cancel is clicked
    if (this.map && typeof this.map.getCenter === 'function') {
      const c = this.map.getCenter();
      this.previousCamera = {
        center: [c.lng, c.lat],
        zoom: this.map.getZoom(),
        pitch: this.map.getPitch(),
        bearing: this.map.getBearing()
      };

      const targetCam = computeBuildingBuilderCamera(polygon, spec.ridge_azimuth_deg);
      if (targetCam && typeof this.map.flyTo === 'function') {
        this.map.flyTo({
          ...targetCam,
          duration: 850,
          essential: true
        });
      }
    }

    const panel = document.createElement('div');
    panel.className = 'glass-panel building-builder-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '3D Building Builder');

    panel.innerHTML = `
      <div class="building-builder-header">
        <div>
          <div class="building-builder-title">3D Building Builder</div>
          <div class="building-builder-sub">80 ft elevated side view · drag or right-click to orbit</div>
        </div>
        <div class="building-orbit-btns">
          <button type="button" class="btn btn-sm btn-square-icon building-orbit-left" title="Orbit camera left 45°">⟲</button>
          <button type="button" class="btn btn-sm btn-square-icon building-orbit-right" title="Orbit camera right 45°">⟳</button>
        </div>
      </div>

      <div class="building-metrics-strip">
        <div class="building-metric">
          <span class="building-metric-label">Wall</span>
          <span class="building-metric-val building-readout-eave"></span>
        </div>
        <div class="building-metric">
          <span class="building-metric-label">Peak</span>
          <span class="building-metric-val building-readout-peak"></span>
        </div>
        <div class="building-metric">
          <span class="building-metric-label">Footprint</span>
          <span class="building-metric-val building-readout-area"></span>
        </div>
      </div>

      <div class="building-section">
        <div class="building-section-label">Storeys</div>
        <div class="building-preset-row building-storey-row">
          ${BUILDING_STOREY_PRESETS.map(
            (p) =>
              `<button type="button" class="building-preset-btn" data-storeys="${p.storeys}" data-eave="${p.eaveHeightM}">${p.label}</button>`
          ).join('')}
        </div>
      </div>

      <div class="building-section">
        <div class="building-slider-header">
          <span class="building-section-label">Wall / Eave Height</span>
          <span class="building-slider-val building-eave-val"></span>
        </div>
        <input type="range" class="building-slider building-eave-slider" min="2.0" max="12.0" step="0.2" value="${spec.eave_height_m}" />
      </div>

      <div class="building-section">
        <div class="building-section-label">Roof Shape</div>
        <div class="building-preset-grid building-roof-grid">
          ${ROOF_TYPE_PRESETS.map(
            (r) =>
              `<button type="button" class="building-preset-btn" data-roof="${r.id}">${r.label}</button>`
          ).join('')}
        </div>
      </div>

      <div class="building-section building-pitch-section">
        <div class="building-slider-header">
          <span class="building-section-label">Roof Pitch</span>
          <span class="building-slider-val building-pitch-val"></span>
        </div>
        <input type="range" class="building-slider building-pitch-slider" min="5" max="60" step="1" value="${spec.roof_pitch_deg}" />
      </div>

      <div class="building-section building-ridge-section">
        <div class="building-slider-header">
          <span class="building-section-label">Ridge Orientation</span>
          <div class="building-ridge-controls">
            <span class="building-slider-val building-ridge-val"></span>
            <button type="button" class="btn btn-sm building-rotate-90" title="Rotate roof ridge 90°">Rotate 90°</button>
          </div>
        </div>
        <input type="range" class="building-slider building-ridge-slider" min="0" max="355" step="5" value="${Math.round(spec.ridge_azimuth_deg)}" />
      </div>

      <div class="building-builder-actions">
        <button type="button" class="btn btn-sm building-btn-cancel">Cancel</button>
        <button type="button" class="btn btn-sm btn-accent building-btn-save">Save Building</button>
      </div>
    `;

    document.body.appendChild(panel);
    this.element = panel;

    const eaveReadout = panel.querySelector('.building-readout-eave');
    const peakReadout = panel.querySelector('.building-readout-peak');
    const areaReadout = panel.querySelector('.building-readout-area');
    const eaveVal = panel.querySelector('.building-eave-val');
    const eaveSlider = panel.querySelector('.building-eave-slider');
    const pitchSection = panel.querySelector('.building-pitch-section');
    const pitchVal = panel.querySelector('.building-pitch-val');
    const pitchSlider = panel.querySelector('.building-pitch-slider');
    const ridgeSection = panel.querySelector('.building-ridge-section');
    const ridgeVal = panel.querySelector('.building-ridge-val');
    const ridgeSlider = panel.querySelector('.building-ridge-slider');
    const storeyBtns = Array.from(panel.querySelectorAll('[data-storeys]'));
    const roofBtns = Array.from(panel.querySelectorAll('[data-roof]'));

    const syncUIAndPreview = () => {
      const metrics = computeBuildingMetrics(polygon, spec);
      const eaveFt = Math.round(metrics.eaveHeightM * FEET_PER_METER);
      const peakFt = Math.round(metrics.peakHeightM * FEET_PER_METER);
      const areaFt2 = Math.round(metrics.areaM2 * FEET_PER_METER * FEET_PER_METER);

      eaveReadout.textContent = `${metrics.eaveHeightM.toFixed(1)} m (${eaveFt} ft)`;
      peakReadout.textContent = `${metrics.peakHeightM.toFixed(1)} m (${peakFt} ft)`;
      areaReadout.textContent = `${Math.round(metrics.areaM2)} m² (${areaFt2.toLocaleString('en-US')} ft²)`;

      eaveVal.textContent = `${spec.eave_height_m.toFixed(1)} m · ${Math.round(spec.eave_height_m * FEET_PER_METER)} ft`;
      eaveSlider.value = String(spec.eave_height_m);

      const isFlat = spec.roof_type === 'flat';
      pitchSection.style.opacity = isFlat ? '0.45' : '1';
      pitchSlider.disabled = isFlat;
      pitchVal.textContent = isFlat ? '0° (Flat)' : `${Math.round(spec.roof_pitch_deg)}° (${degToPitchTwelve(spec.roof_pitch_deg)})`;
      pitchSlider.value = String(Math.round(spec.roof_pitch_deg));

      ridgeSection.style.opacity = isFlat ? '0.45' : '1';
      ridgeSlider.disabled = isFlat;
      ridgeVal.textContent = `${Math.round(spec.ridge_azimuth_deg)}°`;
      ridgeSlider.value = String(Math.round(spec.ridge_azimuth_deg));

      storeyBtns.forEach((btn) => {
        const s = Number(btn.getAttribute('data-storeys'));
        btn.classList.toggle('active', Math.abs(s - spec.storeys) < 0.01);
      });
      roofBtns.forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-roof') === spec.roof_type);
      });

      this.building3DLayer?.setPreviewBuilding?.({
        id,
        polygon,
        building: { ...spec }
      });
    };

    storeyBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        spec.storeys = Number(btn.getAttribute('data-storeys'));
        spec.eave_height_m = Number(btn.getAttribute('data-eave'));
        syncUIAndPreview();
      });
    });

    eaveSlider.addEventListener('input', () => {
      spec.eave_height_m = Number(eaveSlider.value);
      spec.storeys = Math.round((spec.eave_height_m / 3.0) * 2) / 2;
      syncUIAndPreview();
    });

    roofBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextType = btn.getAttribute('data-roof');
        spec.roof_type = nextType;
        const preset = ROOF_TYPE_PRESETS.find((r) => r.id === nextType);
        if (preset) {
          if (nextType === 'flat') {
            spec.roof_pitch_deg = 0;
          } else if (spec.roof_pitch_deg < 5) {
            spec.roof_pitch_deg = preset.defaultPitch;
          } else if (nextType === 'a_frame' && spec.roof_pitch_deg < 40) {
            spec.roof_pitch_deg = preset.defaultPitch;
          }
        }
        syncUIAndPreview();
      });
    });

    pitchSlider.addEventListener('input', () => {
      spec.roof_pitch_deg = Number(pitchSlider.value);
      syncUIAndPreview();
    });

    ridgeSlider.addEventListener('input', () => {
      spec.ridge_azimuth_deg = Number(ridgeSlider.value);
      syncUIAndPreview();
    });

    panel.querySelector('.building-rotate-90').addEventListener('click', (e) => {
      e.stopPropagation();
      spec.ridge_azimuth_deg = (spec.ridge_azimuth_deg + 90) % 360;
      syncUIAndPreview();
    });

    const orbit = (deltaDeg) => {
      if (this.map && typeof this.map.easeTo === 'function') {
        this.map.easeTo({
          bearing: this.map.getBearing() + deltaDeg,
          duration: 380,
          essential: true
        });
      }
    };
    panel.querySelector('.building-orbit-left').addEventListener('click', (e) => {
      e.stopPropagation();
      orbit(-45);
    });
    panel.querySelector('.building-orbit-right').addEventListener('click', (e) => {
      e.stopPropagation();
      orbit(45);
    });

    panel.querySelector('.building-btn-save').addEventListener('click', (e) => {
      e.stopPropagation();
      const finalSpec = { ...spec };
      this.close(true);
      onSave?.(finalSpec);
    });

    panel.querySelector('.building-btn-cancel').addEventListener('click', (e) => {
      e.stopPropagation();
      this.close(true);
      onCancel?.();
    });

    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
        this.close(true);
        onCancel?.();
      }
    };
    window.addEventListener('keydown', this._onKeyDown);

    syncUIAndPreview();
  }
}
