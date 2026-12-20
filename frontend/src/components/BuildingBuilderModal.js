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
  computeBuildingBuilderCamera,
  computeCustomRoofFootprint,
  transformCustomRoofVertices
} from '../utils/buildingGeometry.js';
import { METERS_PER_DEG_LAT, metersPerDegLon } from '../utils/geometry.js';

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
    this._cleanupDrag = null;
  }

  isOpen() {
    return Boolean(this.element);
  }

  close(restoreCamera = true) {
    if (this._cleanupDrag) {
      this._cleanupDrag();
      this._cleanupDrag = null;
    }
    if (this._onKeyDown) {
      window.removeEventListener('keydown', this._onKeyDown);
      this._onKeyDown = null;
    }
    if (this.element) {
      this.element.remove();
      this.element = null;
    }
    this.building3DLayer?.setPreviewBuilding?.(null);
    if (this._restoreOpacity !== null && this._restoreOpacity !== undefined) {
      this.building3DLayer?.setOpacity?.(this._restoreOpacity);
      this._restoreOpacity = null;
    }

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
  open({ id = null, polygon, initialSpec = null, onSave, onCancel, onPreviewChange = null }) {
    this.close(false);
    if (typeof document === 'undefined' || !document.body || !Array.isArray(polygon) || polygon.length < 3) {
      return;
    }

    this._restoreOpacity = this.building3DLayer?.opacity ?? 1.0;

    if (initialSpec?.mode === 'custom_mesh' && Array.isArray(initialSpec.mesh_vertices) && initialSpec.mesh_vertices.length >= 3) {
      this._openCustomMeshAligner({ id, polygon, initialSpec, onSave, onCancel, onPreviewChange });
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

      <div class="building-section">
        <div class="building-slider-header">
          <span class="building-section-label">Building Opacity</span>
          <span class="building-slider-val building-opacity-val">${Math.round((this._restoreOpacity ?? 1.0) * 100)}%</span>
        </div>
        <input type="range" class="building-slider building-opacity-slider" min="10" max="100" step="5" value="${Math.round((this._restoreOpacity ?? 1.0) * 100)}" />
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
    const opacityVal = panel.querySelector('.building-opacity-val');
    const opacitySlider = panel.querySelector('.building-opacity-slider');
    if (opacitySlider) {
      opacitySlider.addEventListener('input', () => {
        const pct = Math.max(10, Math.min(100, Number(opacitySlider.value) || 100));
        if (opacityVal) opacityVal.textContent = `${pct}%`;
        this.building3DLayer?.setOpacity?.(pct / 100);
      });
    }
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

  _openCustomMeshAligner({ id = null, polygon, initialSpec, onSave, onCancel, onPreviewChange = null }) {
    const spec = {
      ...initialSpec,
      mode: 'custom_mesh',
      anchor_lng_lat: Array.isArray(initialSpec.anchor_lng_lat) && initialSpec.anchor_lng_lat.length >= 2
        ? [Number(initialSpec.anchor_lng_lat[0]), Number(initialSpec.anchor_lng_lat[1])]
        : [polygon[0][0], polygon[0][1]],
      rotation_deg: Number.isFinite(Number(initialSpec.rotation_deg))
        ? ((Number(initialSpec.rotation_deg) % 360) + 360) % 360
        : 0,
      scale: Number.isFinite(Number(initialSpec.scale))
        ? Math.min(10, Math.max(0.1, Number(initialSpec.scale)))
        : 1.0,
      scale_z: initialSpec.scale_z !== false,
      eave_offset_m: Number.isFinite(Number(initialSpec.eave_offset_m))
        ? Number(initialSpec.eave_offset_m)
        : 0.0
    };

    let isTopDown = true;
    if (this.map && typeof this.map.getCenter === 'function') {
      const c = this.map.getCenter();
      this.previousCamera = {
        center: [c.lng, c.lat],
        zoom: this.map.getZoom(),
        pitch: this.map.getPitch(),
        bearing: this.map.getBearing()
      };
      if (typeof this.map.flyTo === 'function') {
        this.map.flyTo({
          center: spec.anchor_lng_lat,
          zoom: Math.max(19.2, this.map.getZoom()),
          pitch: 0,
          bearing: 0,
          duration: 750,
          essential: true
        });
      }
    }

    const panel = document.createElement('div');
    panel.className = 'glass-panel building-builder-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Align Custom 3D Roof');

    const title = spec.name || 'Custom 3D Roof';
    panel.innerHTML = `
      <div class="building-builder-header">
        <div>
          <div class="building-builder-title">Align 3D Roof</div>
          <div class="building-builder-subtitle">${title.replace(/</g, '&lt;')} · ${spec.mesh_vertices.length} vertices</div>
        </div>
        <button type="button" class="btn btn-sm btn-square-icon bb-close" title="Cancel (Esc)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>

      <div class="building-builder-stats">
        <div class="bb-stat">
          <span class="bb-stat-label">Scale</span>
          <span class="bb-stat-value bb-cm-scale-val">100%</span>
        </div>
        <div class="bb-stat">
          <span class="bb-stat-label">Rotation</span>
          <span class="bb-stat-value bb-cm-rot-val">0°</span>
        </div>
        <div class="bb-stat">
          <span class="bb-stat-label">Peak Height</span>
          <span class="bb-stat-value bb-cm-peak-val">—</span>
        </div>
      </div>

      <div class="building-builder-section">
        <div class="bb-label-row">
          <label class="bb-label">Position / Displace</label>
          <button type="button" class="btn btn-xs bb-cm-view-toggle">3D View</button>
        </div>
        <div style="display:flex; gap:6px; margin-bottom:6px;">
          <button type="button" class="btn btn-sm bb-cm-drag-btn" style="flex:1;">Drag on Map to Move</button>
        </div>
        <div style="display:grid; grid-template-columns:repeat(4,1fr); gap:4px;">
          <button type="button" class="btn btn-xs bb-cm-nudge" data-de="0" data-dn="0.5" title="Nudge North 0.5 m (Shift: 0.1 m)">↑ N</button>
          <button type="button" class="btn btn-xs bb-cm-nudge" data-de="0" data-dn="-0.5" title="Nudge South 0.5 m (Shift: 0.1 m)">↓ S</button>
          <button type="button" class="btn btn-xs bb-cm-nudge" data-de="-0.5" data-dn="0" title="Nudge West 0.5 m (Shift: 0.1 m)">← W</button>
          <button type="button" class="btn btn-xs bb-cm-nudge" data-de="0.5" data-dn="0" title="Nudge East 0.5 m (Shift: 0.1 m)">→ E</button>
        </div>
      </div>

      <div class="building-builder-section">
        <div class="bb-label-row">
          <label class="bb-label" for="bb-cm-rot">Rotate</label>
          <div style="display:flex; gap:4px; align-items:center;">
            <button type="button" class="btn btn-xs bb-cm-rot-step" data-delta="-1">−1°</button>
            <button type="button" class="btn btn-xs bb-cm-rot-step" data-delta="1">+1°</button>
            <button type="button" class="btn btn-xs bb-cm-rot-step" data-delta="90">+90°</button>
          </div>
        </div>
        <input id="bb-cm-rot" class="bb-slider bb-cm-rot-slider" type="range" min="0" max="359" step="1" value="${Math.round(spec.rotation_deg)}" />
      </div>

      <div class="building-builder-section">
        <div class="bb-label-row">
          <label class="bb-label" for="bb-cm-scale">Shrink / Grow</label>
          <span class="bb-value-pill bb-cm-scale-pill">100%</span>
        </div>
        <input id="bb-cm-scale" class="bb-slider bb-cm-scale-slider" type="range" min="25" max="250" step="1" value="${Math.round(spec.scale * 100)}" />
        <label style="display:flex; align-items:center; gap:6px; margin-top:6px; font-size:0.78rem; cursor:pointer;">
          <input type="checkbox" class="bb-cm-scale-z" ${spec.scale_z ? 'checked' : ''} />
          <span>Scale height with footprint (Uniform XYZ)</span>
        </label>
      </div>

      <div class="building-builder-section">
        <div class="bb-label-row">
          <label class="bb-label" for="bb-cm-zoff">Height Offset</label>
          <span class="bb-value-pill bb-cm-zoff-pill">0.0 m</span>
        </div>
        <input id="bb-cm-zoff" class="bb-slider bb-cm-zoff-slider" type="range" min="-5" max="10" step="0.1" value="${spec.eave_offset_m.toFixed(1)}" />
      </div>

      <div class="building-builder-section">
        <div class="bb-label-row">
          <label class="bb-label" for="bb-cm-opacity">Building Opacity</label>
          <span class="bb-value-pill bb-cm-opacity-pill">${Math.round((this._restoreOpacity ?? 1.0) * 100)}%</span>
        </div>
        <input id="bb-cm-opacity" class="bb-slider bb-cm-opacity-slider" type="range" min="10" max="100" step="5" value="${Math.round((this._restoreOpacity ?? 1.0) * 100)}" />
      </div>

      <div class="building-builder-actions">
        <button type="button" class="btn btn-sm bb-cancel">Cancel</button>
        <button type="button" class="btn btn-sm btn-accent bb-save">Save Alignment</button>
      </div>
    `;

    const scaleValEl = panel.querySelector('.bb-cm-scale-val');
    const rotValEl = panel.querySelector('.bb-cm-rot-val');
    const peakValEl = panel.querySelector('.bb-cm-peak-val');
    const scalePillEl = panel.querySelector('.bb-cm-scale-pill');
    const zoffPillEl = panel.querySelector('.bb-cm-zoff-pill');
    const rotSlider = panel.querySelector('.bb-cm-rot-slider');
    const scaleSlider = panel.querySelector('.bb-cm-scale-slider');
    const scaleZCheckbox = panel.querySelector('.bb-cm-scale-z');
    const zoffSlider = panel.querySelector('.bb-cm-zoff-slider');
    const opacitySlider = panel.querySelector('.bb-cm-opacity-slider');
    const opacityPillEl = panel.querySelector('.bb-cm-opacity-pill');
    if (opacitySlider) {
      opacitySlider.addEventListener('input', () => {
        const pct = Math.max(10, Math.min(100, Number(opacitySlider.value) || 100));
        if (opacityPillEl) opacityPillEl.textContent = `${pct}%`;
        this.building3DLayer?.setOpacity?.(pct / 100);
      });
    }
    const dragBtn = panel.querySelector('.bb-cm-drag-btn');
    const viewToggleBtn = panel.querySelector('.bb-cm-view-toggle');

    const syncUI = () => {
      const rotNorm = Math.round(((spec.rotation_deg % 360) + 360) % 360) % 360;
      const scalePct = Math.round(spec.scale * 100);
      rotSlider.value = String(rotNorm);
      scaleSlider.value = String(Math.min(250, Math.max(25, scalePct)));
      rotValEl.textContent = `${rotNorm}°`;
      scaleValEl.textContent = `${scalePct}%`;
      scalePillEl.textContent = `${scalePct}% (${spec.scale.toFixed(2)}×)`;
      zoffPillEl.textContent = `${spec.eave_offset_m >= 0 ? '+' : ''}${spec.eave_offset_m.toFixed(1)} m`;

      const verts = transformCustomRoofVertices(spec);
      const peakH = verts.reduce((m, v) => Math.max(m, v[2]), 0);
      peakValEl.textContent = `${peakH.toFixed(1)} m`;

      const fp = computeCustomRoofFootprint(spec);
      const previewPoly = fp?.polygon || polygon;
      this.building3DLayer?.setPreviewBuilding?.({
        id,
        polygon: previewPoly,
        building: { ...spec }
      });
      onPreviewChange?.(previewPoly);
    };

    let isDragMode = false;
    let isPointerDragging = false;
    let dragStartLngLat = null;
    let dragOrigAnchor = null;

    const onMapDown = (e) => {
      if (!isDragMode || !e?.lngLat) return;
      e.preventDefault?.();
      isPointerDragging = true;
      dragStartLngLat = e.lngLat;
      dragOrigAnchor = [...spec.anchor_lng_lat];
      if (this.map?.getCanvas) this.map.getCanvas().style.cursor = 'grabbing';
    };
    const onMapMove = (e) => {
      if (!isPointerDragging || !dragStartLngLat || !dragOrigAnchor || !e?.lngLat) return;
      const dLon = e.lngLat.lng - dragStartLngLat.lng;
      const dLat = e.lngLat.lat - dragStartLngLat.lat;
      spec.anchor_lng_lat = [
        Number((dragOrigAnchor[0] + dLon).toFixed(7)),
        Number((dragOrigAnchor[1] + dLat).toFixed(7))
      ];
      syncUI();
    };
    const onMapUp = () => {
      if (!isPointerDragging) return;
      isPointerDragging = false;
      dragStartLngLat = null;
      dragOrigAnchor = null;
      if (this.map?.getCanvas) this.map.getCanvas().style.cursor = isDragMode ? 'grab' : '';
    };

    const setDragMode = (enabled) => {
      isDragMode = Boolean(enabled);
      dragBtn.classList.toggle('btn-accent', isDragMode);
      dragBtn.textContent = isDragMode ? 'Dragging Enabled (Click to Stop)' : 'Drag on Map to Move';
      if (this.map) {
        if (isDragMode) {
          this.map.dragPan?.disable?.();
          if (this.map.getCanvas) this.map.getCanvas().style.cursor = 'grab';
          this.map.on?.('mousedown', onMapDown);
          this.map.on?.('mousemove', onMapMove);
          window.addEventListener('mouseup', onMapUp);
        } else {
          isPointerDragging = false;
          this.map.dragPan?.enable?.();
          if (this.map.getCanvas) this.map.getCanvas().style.cursor = '';
          this.map.off?.('mousedown', onMapDown);
          this.map.off?.('mousemove', onMapMove);
          window.removeEventListener('mouseup', onMapUp);
        }
      }
    };
    this._cleanupDrag = () => setDragMode(false);

    dragBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setDragMode(!isDragMode);
    });

    viewToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      isTopDown = !isTopDown;
      viewToggleBtn.textContent = isTopDown ? '3D View' : 'Top-Down';
      if (this.map?.flyTo) {
        this.map.flyTo({
          center: spec.anchor_lng_lat,
          pitch: isTopDown ? 0 : 55,
          duration: 500,
          essential: true
        });
      }
    });

    panel.querySelectorAll('.bb-cm-nudge').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const factor = e.shiftKey ? 0.2 : 1.0;
        const dE = Number(btn.dataset.de) * factor;
        const dN = Number(btn.dataset.dn) * factor;
        const mPerLon = metersPerDegLon(spec.anchor_lng_lat[1]);
        spec.anchor_lng_lat = [
          Number((spec.anchor_lng_lat[0] + dE / mPerLon).toFixed(7)),
          Number((spec.anchor_lng_lat[1] + dN / METERS_PER_DEG_LAT).toFixed(7))
        ];
        syncUI();
      });
    });

    rotSlider.addEventListener('input', () => {
      spec.rotation_deg = Number(rotSlider.value) || 0;
      syncUI();
    });
    panel.querySelectorAll('.bb-cm-rot-step').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        spec.rotation_deg = ((spec.rotation_deg + Number(btn.dataset.delta)) % 360 + 360) % 360;
        syncUI();
      });
    });

    scaleSlider.addEventListener('input', () => {
      spec.scale = Number((Number(scaleSlider.value) / 100).toFixed(2));
      syncUI();
    });
    scaleZCheckbox.addEventListener('change', () => {
      spec.scale_z = Boolean(scaleZCheckbox.checked);
      syncUI();
    });
    zoffSlider.addEventListener('input', () => {
      spec.eave_offset_m = Number(zoffSlider.value) || 0;
      syncUI();
    });

    const handleCancel = () => {
      this.close(true);
      onCancel?.();
    };
    const handleSave = () => {
      const finalSpec = { ...spec };
      this.close(true);
      onSave?.(finalSpec);
    };

    panel.querySelector('.bb-close').addEventListener('click', handleCancel);
    panel.querySelector('.bb-cancel').addEventListener('click', handleCancel);
    panel.querySelector('.bb-save').addEventListener('click', handleSave);

    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (isDragMode) {
          setDragMode(false);
        } else {
          handleCancel();
        }
      }
    };
    window.addEventListener('keydown', this._onKeyDown);

    this.element = panel;
    document.body.appendChild(panel);
    syncUI();
  }
}
