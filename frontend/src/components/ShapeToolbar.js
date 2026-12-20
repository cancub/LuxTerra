/**
 * ShapeToolbar Component
 * Positioned directly under the top-left LuxTerra card.
 * Provides:
 * 1. "New shape" dropdown (Rectangle, Free-draw)
 * 2. "Load shape" dropdown (saved projects/shapes from localStorage)
 * 3. Post-draw / post-load editing bar:
 *    - Add / modify / clear extra shadow container box (contextBbox)
 *    - "Save shape" (highlighted only when shape geometry or shadow box is modified)
 *    - "Save view" (highlighted only when camera view is modified for a loaded shape)
 *    - Clear active shape
 */

import {
  computePolygonDimensions,
  roundCoord5 as roundCoord,
  normalizeBboxCoords as normalizeBbox,
  normalizePolygonCoords as normalizePolygon,
} from '../utils/geometry.js';
import { captureShapeThumbnail, lookupShapeLocation } from '../utils/shapePreview.js';
import { NewProfileWizard } from './NewProfileWizard.js';
import { BuildingBuilderModal } from './BuildingBuilderModal.js';
import {
  formatBuildingSummary,
  computeBuildingMetrics,
  computeCustomRoofFootprint,
  transformCustomRoofVertices,
  detectDeploymentModeForPolygons
} from '../utils/buildingGeometry.js';
import {
  selectCanopyObject,
  analyzeRoof,
  mergeEmailSession,
  upsertEmailProfile,
  deleteEmailProfile,
  updateEmailSessionState,
} from '../services/api.js';
import { logTelemetryEvent, recordClientAction } from '../utils/telemetry.js';
import {
  findOverlappingOverrideGroup,
  findOverlappingPanelGroup,
  joinOverridesAtIndices,
  joinPanelPolygonsAtIndices,
  mergeOverlappingOverrides,
  mergeOverlappingPanelPolygons,
} from '../utils/polygonMerge.js';

export const STORAGE_KEY = 'luxterra_saved_views';
export const ACTIVE_VIEW_STORAGE_KEY = 'luxterra_active_view_id';

export function filterLegacyPresets(views) {
  if (!Array.isArray(views)) return [];
  return views.filter(v => v && !v.isPreset && !v.id?.startsWith('preset_'));
}

/**
 * Automatically merges overlapping same-type shade overrides and overlapping
 * panel polygons across all saved profiles.
 */
export function migrateSavedViewsOverlaps(views) {
  if (!Array.isArray(views)) return { views: [], changed: false };
  let anyChanged = false;

  const migrated = views.map((view) => {
    if (!view || typeof view !== 'object') return view;
    let nextView = view;
    let viewChanged = false;

    if (Array.isArray(view.shadeOverrides) && view.shadeOverrides.length > 1) {
      const ovRes = mergeOverlappingOverrides(view.shadeOverrides);
      if (ovRes.changed) {
        nextView = { ...nextView, shadeOverrides: ovRes.overrides };
        viewChanged = true;
      }
    }

    if (Array.isArray(view.polygons) && view.polygons.length > 1) {
      const polyRes = mergeOverlappingPanelPolygons(view.polygons);
      if (polyRes.changed) {
        const mergedPolys = polyRes.polygons;
        let minLon = Infinity;
        let minLat = Infinity;
        let maxLon = -Infinity;
        let maxLat = -Infinity;
        let totalArea = 0;
        for (const ring of mergedPolys) {
          const dims = computePolygonDimensions(ring);
          totalArea += dims.areaM2 || 0;
          if (dims.bbox) {
            minLon = Math.min(minLon, dims.bbox[0]);
            minLat = Math.min(minLat, dims.bbox[1]);
            maxLon = Math.max(maxLon, dims.bbox[2]);
            maxLat = Math.max(maxLat, dims.bbox[3]);
          }
        }
        nextView = {
          ...nextView,
          polygons: mergedPolys,
          polygon: mergedPolys[0] || null,
          bbox: Number.isFinite(minLon) ? [minLon, minLat, maxLon, maxLat] : nextView.bbox,
          detail: totalArea > 0 ? `${Math.round(totalArea).toLocaleString('en-US')} m²` : nextView.detail
        };
        viewChanged = true;
      }
    }

    if (viewChanged) anyChanged = true;
    return nextView;
  });

  return { views: migrated, changed: anyChanged };
}

export function normalizePolygons(polygons) {
  if (!Array.isArray(polygons)) return null;
  const norm = polygons
    .map((p) => normalizePolygon(p))
    .filter((p) => Array.isArray(p) && p.length >= 3);
  return norm.length > 0 ? norm : null;
}

/**
 * Compare two shape snapshots (polygon, polygons, bbox, contextBbox) for equality.
 */
export function areShapesEqual(a, b) {
  if (!a || !b) return false;
  const polyA = normalizePolygon(a.polygon);
  const polyB = normalizePolygon(b.polygon);
  const polysA = normalizePolygons(a.polygons || (a.polygon ? [a.polygon] : null));
  const polysB = normalizePolygons(b.polygons || (b.polygon ? [b.polygon] : null));
  const bboxA = normalizeBbox(a.bbox);
  const bboxB = normalizeBbox(b.bbox);
  const ctxA = normalizeBbox(a.contextBbox);
  const ctxB = normalizeBbox(b.contextBbox);
  const ctxPolyA = normalizePolygon(a.contextPolygon);
  const ctxPolyB = normalizePolygon(b.contextPolygon);

  return (
    JSON.stringify(polyA) === JSON.stringify(polyB) &&
    JSON.stringify(polysA) === JSON.stringify(polysB) &&
    JSON.stringify(bboxA) === JSON.stringify(bboxB) &&
    JSON.stringify(ctxA) === JSON.stringify(ctxB) &&
    JSON.stringify(ctxPolyA) === JSON.stringify(ctxPolyB)
  );
}

/**
 * Compare two camera view snapshots with small tolerances so flyTo settling
 * does not falsely trigger a view-modified state.
 */
export function areViewsEqual(a, b) {
  if (!a || !b) return false;
  if (!Array.isArray(a.center) || !Array.isArray(b.center)) return false;
  const dLng = Math.abs(a.center[0] - b.center[0]);
  const dLat = Math.abs(a.center[1] - b.center[1]);
  const dZoom = Math.abs((a.zoom ?? 0) - (b.zoom ?? 0));
  const dPitch = Math.abs((a.pitch ?? 0) - (b.pitch ?? 0));
  const dBearing = Math.abs((((a.bearing ?? 0) - (b.bearing ?? 0) + 540) % 360) - 180);

  return dLng < 1e-4 && dLat < 1e-4 && dZoom < 0.05 && dPitch < 1.0 && dBearing < 1.0;
}

/**
 * Pure history stack for shape snapshots supporting undo (back), redo (forward),
 * and pushing new snapshots while truncating any forward branch.
 */
export class ShapeHistory {
  constructor() {
    this.entries = [];
    this.index = -1;
  }

  reset(initialSnapshot = null) {
    if (initialSnapshot) {
      this.entries = [initialSnapshot];
      this.index = 0;
    } else {
      this.entries = [];
      this.index = -1;
    }
  }

  push(snapshot) {
    if (!snapshot) return false;
    const current = this.current();
    if (current && areShapesEqual(current, snapshot)) {
      return false;
    }
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push(snapshot);
    this.index = this.entries.length - 1;
    return true;
  }

  current() {
    return this.index >= 0 && this.index < this.entries.length
      ? this.entries[this.index]
      : null;
  }

  canUndo() {
    return this.index > 0;
  }

  canRedo() {
    return this.index >= 0 && this.index < this.entries.length - 1;
  }

  undo() {
    if (!this.canUndo()) return null;
    this.index -= 1;
    return this.current();
  }

  redo() {
    if (!this.canRedo()) return null;
    this.index += 1;
    return this.current();
  }
}

function areOverridesEqual(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i++) {
    const x = arrA[i];
    const y = arrB[i];
    if (!x || !y || x.type !== y.type) return false;
    if (x.type === 'building') {
      const xb = x.building || null;
      const yb = y.building || null;
      if (JSON.stringify(xb) !== JSON.stringify(yb)) return false;
    }
    if (Array.isArray(x.polygon) || Array.isArray(y.polygon)) {
      if (!Array.isArray(x.polygon) || !Array.isArray(y.polygon)) return false;
      if (x.polygon.length !== y.polygon.length) return false;
      for (let j = 0; j < x.polygon.length; j++) {
        if (Math.abs(x.polygon[j][0] - y.polygon[j][0]) > 1e-6 || Math.abs(x.polygon[j][1] - y.polygon[j][1]) > 1e-6) {
          return false;
        }
      }
      continue;
    }
    if (Math.abs((x.radius_m || 0) - (y.radius_m || 0)) > 0.05) return false;
    if (!Array.isArray(x.center) || !Array.isArray(y.center)) return false;
    if (Math.abs(x.center[0] - y.center[0]) > 1e-6 || Math.abs(x.center[1] - y.center[1]) > 1e-6) {
      return false;
    }
  }
  return true;
}

export class ShapeToolbar {
  constructor({
    map,
    container,
    primaryContainer = null,
    dailyEnergyMount = null,
    settingsMount = null,
    settingsBtn = null,
    boxDrawer,
    building3DLayer = null,
    dateSelector,
    onRestoreView,
    onOverridesChange,
    getSiteLayoutExtras,
    onSetOverlays,
    onEnsureSatelliteBase,
    onRunSimulationAndWait,
    onSetDate,
    onGetCloudCover,
    onSetCloudCover,
    onSetHomePoint,
    onGetHomePoint,
    onSetRoadOverlayVisible,
    onCheckRoadBufferOverlap,
    onGenerateFullReport,
    onGetSuggestedName,
    onSessionUpdate,
    onVisualVisibilityChange,
    initialOverrides,
    showToast
  }) {
    this.map = map;
    this.container = container;
    this.primaryContainer = primaryContainer || container;
    this.dailyEnergyMount = dailyEnergyMount;
    this.settingsMount = settingsMount;
    this.settingsBtn = settingsBtn;
    this.boxDrawer = boxDrawer;
    this.building3DLayer = building3DLayer;
    this.buildingBuilder = new BuildingBuilderModal({ map, building3DLayer });
    this.dateSelector = dateSelector;
    this.onRestoreView = onRestoreView || (() => {});
    this.onOverridesChange = onOverridesChange || (() => {});
    this.getSiteLayoutExtras = getSiteLayoutExtras || (() => null);
    this.onSetOverlays = onSetOverlays || (() => {});
    this.onEnsureSatelliteBase = onEnsureSatelliteBase || (() => {});
    this.onRunSimulationAndWait = onRunSimulationAndWait || (async () => {});
    this.onSetDate = onSetDate || (async () => {});
    this.onGetCloudCover = onGetCloudCover || (() => 0);
    this.onSetCloudCover = onSetCloudCover || (() => {});
    this.onSetHomePoint = onSetHomePoint || (() => {});
    this.onGetHomePoint = onGetHomePoint || (() => null);
    this.onSetRoadOverlayVisible = onSetRoadOverlayVisible || (() => {});
    this.onCheckRoadBufferOverlap = onCheckRoadBufferOverlap || (() => ({ overlaps: false, roadName: null }));
    this.onGenerateFullReport = onGenerateFullReport || null;
    this.onGetSuggestedName = onGetSuggestedName || (() => '');
    this.onSessionUpdate = onSessionUpdate || (() => {});
    this.onVisualVisibilityChange = onVisualVisibilityChange || (() => {});
    this.showToast = showToast || console.log;
    this.hiddenPanelIndices = new Set();
    this.hiddenBuildingIds = new Set();
    this.buildingEditOpacity = 1.0;

    this.savedViews = this.loadSavedViews();
    this.sessionEmail = null;
    this._hasSyncedEmailSession = false;
    this.activeViewId = null;
    this.loadedShapeSnapshot = null;
    this.loadedViewSnapshot = null;
    this.loadedDateSnapshot = null;
    this.currentOverrides = Array.isArray(initialOverrides) ? this.cloneOverrides(initialOverrides) : [];
    this.loadedOverridesSnapshot = [];
    this.isShapeModified = false;
    this.isViewModified = false;
    this.isDateModified = false;
    this.isOverridesModified = false;
    this.isSavingNewName = false;
    this.isRestoringCamera = false;
    this.isApplyingHistory = false;
    this.hasActiveShape = false;
    this.editSubView = null; // null | 'panels' | 'to_geology' | 'already_cleared' | 'remove_canopy'
    this._selectedHighlightKey = null;
    this.cardMode = null; // 'load' | 'new' | 'edit' | null
    this.cardTransitionTimer = null;
    this.isBackfillingPreviews = false;
    this.shapeHistory = new ShapeHistory();

    this.render();
    this.bindEvents();
    this.restoreActiveViewContext();
  }

  setActiveViewId(id) {
    this.activeViewId = id || null;
    try {
      if (this.activeViewId) {
        localStorage.setItem(ACTIVE_VIEW_STORAGE_KEY, this.activeViewId);
      } else {
        localStorage.removeItem(ACTIVE_VIEW_STORAGE_KEY);
      }
    } catch (e) {
      // Ignore storage errors
    }
    this.syncShapeNameInput();
    if (this._hasSyncedEmailSession) {
      void updateEmailSessionState({ active_view_id: this.activeViewId }).catch(() => {});
    }
  }

  async syncEmailSession(appState = null) {
    try {
      const res = await mergeEmailSession({
        profiles: Array.isArray(this.savedViews) ? this.savedViews : [],
        active_view_id: this.activeViewId || null,
        app_state: appState || null,
      });
      this._hasSyncedEmailSession = true;
      if (res?.email) {
        this.sessionEmail = res.email;
        const sheetTitle = this.element?.querySelector('.mobile-sheet-title');
        if (sheetTitle && res.email !== 'local@localhost') {
          sheetTitle.textContent = `Profiles · ${res.email}`;
        }
        this.onSessionUpdate({ email: res.email });
      }
      if (Array.isArray(res?.profiles)) {
        this.savedViews = res.profiles;
        this.saveToStorage(this.savedViews);
        this.renderSavedList();
      }
      if (res?.active_view_id && !this.hasActiveShape && !this.isBlankEditSession) {
        const target = this.savedViews.find((v) => v.id === res.active_view_id);
        if (target) {
          this.loadView(target);
        }
      } else {
        this.syncShapeNameInput();
      }
      return res;
    } catch (err) {
      console.warn('Email session sync skipped:', err);
      return null;
    }
  }

  restoreActiveViewContext() {
    const currentShape = this.getCurrentShapeSnapshot();
    if (!currentShape) return;

    let matchedView = null;
    try {
      const storedId = localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY);
      if (storedId) {
        matchedView = this.savedViews.find(v => v.id === storedId) || null;
      }
    } catch (e) {
      // Ignore storage errors
    }

    if (!matchedView) {
      matchedView = this.savedViews.find(v =>
        areShapesEqual(currentShape, {
          bbox: v.bbox,
          polygon: v.polygon,
          contextBbox: v.contextBbox || null
        })
      ) || null;
    }

    if (matchedView) {
      this.setActiveViewId(matchedView.id);
      this.loadedShapeSnapshot = (matchedView.polygons || matchedView.polygon || matchedView.bbox)
        ? {
            bbox: normalizeBbox(matchedView.bbox),
            polygon: normalizePolygon(matchedView.polygon),
            polygons: normalizePolygons(matchedView.polygons || (matchedView.polygon ? [matchedView.polygon] : null)),
            contextBbox: normalizeBbox(matchedView.contextBbox || null),
            contextPolygon: normalizePolygon(matchedView.contextPolygon || null)
          }
        : null;
      this.loadedViewSnapshot = {
        center: Array.isArray(matchedView.center) ? [...matchedView.center] : null,
        zoom: matchedView.zoom,
        pitch: matchedView.pitch,
        bearing: matchedView.bearing
      };
      this.loadedDateSnapshot = matchedView.date || null;
      this.loadedOverridesSnapshot = this.cloneOverrides(matchedView.shadeOverrides || []);
      this.shapeHistory.reset(this.loadedShapeSnapshot);
      this.shapeHistory.push(currentShape);
      this.refreshModificationState();
    } else {
      this.shapeHistory.reset(currentShape);
    }

    this.hasActiveShape = true;
    this.setCardMode('edit');
  }

  loadSavedViews() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (!Array.isArray(parsed)) return [];
        const filtered = filterLegacyPresets(parsed);
        const migrated = migrateSavedViewsOverlaps(filtered);
        if (filtered.length !== parsed.length || migrated.changed) {
          this.saveToStorage(migrated.views);
        }
        return migrated.views;
      }
    } catch (e) {
      console.warn('Failed to parse saved shapes from localStorage:', e);
    }
    return [];
  }

  saveToStorage(views) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(views));
    } catch (e) {
      const isQuota = e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014);
      if (isQuota && Array.isArray(views)) {
        // Pass 1: Evict top-level base64 preview thumbnails from oldest entries first
        let stripped = 0;
        for (let i = views.length - 1; i >= 0; i--) {
          if (views[i] && views[i].thumbnail) {
            delete views[i].thumbnail;
            stripped++;
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(views));
              logTelemetryEvent('WARN', 'localStorage quota exceeded; evicted saved shape thumbnails', {
                evicted_count: stripped,
              });
              if (typeof this.showToast === 'function') {
                this.showToast('Storage full: cleared older preview thumbnails to save shape.', 'warning');
              }
              return;
            } catch (_) {}
          }
        }
        // Pass 2: Evict nested shadeOverrides[].thumbnail entries
        for (let i = views.length - 1; i >= 0; i--) {
          const ovs = views[i]?.shadeOverrides;
          if (!Array.isArray(ovs)) continue;
          let removedInView = false;
          for (let j = 0; j < ovs.length; j++) {
            if (ovs[j] && ovs[j].thumbnail) {
              delete ovs[j].thumbnail;
              stripped++;
              removedInView = true;
            }
          }
          if (removedInView) {
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(views));
              logTelemetryEvent('WARN', 'localStorage quota exceeded; evicted override thumbnails', {
                evicted_count: stripped,
              });
              if (typeof this.showToast === 'function') {
                this.showToast('Storage full: cleared older preview thumbnails to save shape.', 'warning');
              }
              return;
            } catch (_) {}
          }
        }
        logTelemetryEvent('ERROR', 'localStorage quota exceeded; shape could not be persisted');
        if (typeof this.showToast === 'function') {
          this.showToast('Browser storage quota exceeded; shape could not be persisted.', 'error');
        }
      }
      console.warn('Failed to save shapes to localStorage:', e);
    }
  }

  render() {
    this.primaryElement = document.createElement('div');
    this.primaryElement.className = 'shape-toolbar-primary';
    this.primaryElement.innerHTML = `
      <button class="command-nav-btn btn-load-shape" title="Load a saved shape">Load</button>
      <button class="command-nav-btn mobile-profile-btn" type="button" title="Switch or create profile"><span class="mobile-profile-label">Load</span> <span aria-hidden="true">▾</span></button>
      <div class="command-divider"></div>
      <button class="command-nav-btn btn-new-shape" title="Draw a new solar area">New</button>
    `;

    this.element = document.createElement('div');
    this.element.className = 'shape-toolbar';

    this.element.innerHTML = `
      <div class="glass-panel shape-card" style="display: none;">
        <div class="shape-card-content">
          <!-- Load Mode -->
          <div class="shape-card-pane shape-load-pane" style="display: none;">
            <div class="mobile-sheet-header">
              <div class="mobile-sheet-handle" aria-hidden="true"></div>
              <div class="mobile-sheet-title-row">
                <span class="mobile-sheet-title">Saved Profiles</span>
                <div class="mobile-sheet-actions">
                  <button type="button" class="btn btn-sm btn-accent btn-mobile-sheet-new">+ New</button>
                  <button type="button" class="btn btn-sm btn-square-icon btn-mobile-sheet-close" title="Close">✕</button>
                </div>
              </div>
            </div>
            <div class="load-shape-list"></div>
          </div>

          <!-- New Profile Wizard Mode -->
          <div class="shape-card-pane shape-wizard-pane" style="display: none;"></div>

          <!-- New Mode -->
          <div class="shape-card-pane shape-new-pane" style="display: none;">
            <div class="new-shape-tools">
              <button class="new-tool-btn btn-draw-rectangle" title="Click & drag on the map to draw a rectangular solar area">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                </svg>
                <div class="new-tool-text">
                  <span class="new-tool-title">Rectangle</span>
                  <span class="new-tool-desc">Click & drag a solar rectangle</span>
                </div>
              </button>
              <button class="new-tool-btn btn-draw-freedraw" title="Free-draw multi-point solar area. Hold Shift or click #1 to close, Enter to finish.">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
                  <polyline points="2 17 12 22 22 17"></polyline>
                  <polyline points="2 12 12 17 22 12"></polyline>
                </svg>
                <div class="new-tool-text">
                  <span class="new-tool-title">Free-draw</span>
                  <span class="new-tool-desc">Draw a custom multi-point polygon</span>
                </div>
              </button>
            </div>
          </div>

          <!-- Settings Mode -->
          <div class="shape-card-pane shape-settings-pane" style="display: none;">
            <div class="shape-settings-header">PV System Configuration</div>
            <div class="shape-settings-mount"></div>
          </div>

          <!-- Edit Mode -->
          <div class="shape-card-pane shape-edit-pane" style="display: none;">
            <div class="shape-name-row">
              <input type="text" class="shape-name-input" placeholder="Untitled shape..." />
            </div>
            <div class="shape-edit-bar">
              <button class="btn btn-sm btn-square-icon btn-history-back" title="Undo last shape change" disabled>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="9 14 4 9 9 4"></polyline>
                  <path d="M20 20v-7a4 4 0 0 0-4-4H4"></path>
                </svg>
              </button>
              <button class="btn btn-sm btn-square-icon btn-history-forward" title="Redo shape change" disabled>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="15 14 20 9 15 4"></polyline>
                  <path d="M4 20v-7a4 4 0 0 1 4-4h12"></path>
                </svg>
              </button>
              <button class="btn btn-sm btn-square-icon btn-shape-reset" title="Reset to original" disabled>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path>
                  <polyline points="3 3 3 8 8 8"></polyline>
                </svg>
              </button>
              <div class="edit-bar-divider"></div>
              <div class="toolbar-dropdown-group save-menu-group">
                <button class="btn btn-sm btn-save-menu" title="Save or reset shape & view">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
                    <polyline points="17 21 17 13 7 13 7 21"></polyline>
                    <polyline points="7 3 7 8 15 8"></polyline>
                  </svg>
                  <span class="save-menu-label">Save</span>
                  <svg class="dropdown-caret" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                    <polyline points="6 9 12 15 18 9"></polyline>
                  </svg>
                </button>
                <div class="glass-panel toolbar-dropdown save-menu" style="display: none;">
                  <button class="toolbar-menu-item btn-save-shape" title="Save changes to shape">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
                      <polyline points="17 21 17 13 7 13 7 21"></polyline>
                      <polyline points="7 3 7 8 15 8"></polyline>
                    </svg>
                    <span class="save-shape-label">Save changes</span>
                  </button>
                  <button class="toolbar-menu-item btn-save-as-new" title="Save as a new named shape">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                      <polyline points="14 2 14 8 20 8"></polyline>
                      <line x1="12" y1="18" x2="12" y2="12"></line>
                      <line x1="9" y1="15" x2="15" y2="15"></line>
                    </svg>
                    <span>Save as new…</span>
                  </button>
                  <button class="toolbar-menu-item btn-save-view" title="Save current camera position to this shape">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
                      <circle cx="12" cy="13" r="4"></circle>
                    </svg>
                    <span>Update camera view</span>
                  </button>
                  <button class="toolbar-menu-item btn-save-date" title="Save current date to this shape">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                      <line x1="16" y1="2" x2="16" y2="6"></line>
                      <line x1="8" y1="2" x2="8" y2="6"></line>
                      <line x1="3" y1="10" x2="21" y2="10"></line>
                    </svg>
                    <span>Update date</span>
                  </button>
                </div>
              </div>
              <button class="btn btn-sm btn-square-icon btn-full-report" type="button" title="Generate full visual solar &amp; site assessment report (PDF / HTML)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                  <polyline points="14 2 14 8 20 8"></polyline>
                  <line x1="8" y1="13" x2="16" y2="13"></line>
                  <line x1="8" y1="17" x2="14" y2="17"></line>
                </svg>
              </button>
              <button class="btn btn-sm btn-square-icon btn-shape-clear" title="Clear active shape">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
              </button>
              <button class="btn btn-sm btn-square-icon btn-mobile-edit-expand" type="button" aria-expanded="false" title="Expand edit tools &amp; array specs"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg></button>
            </div>
            <div class="shape-edit-hub">
              <div class="selection-hub-list edit-hub-list">
                <button type="button" class="selection-hub-btn" data-edit-subview="shadow_border" title="Move, replace, or remove the shadow border">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <rect x="2" y="2" width="20" height="20" rx="3" ry="3" stroke-dasharray="3 3"></rect>
                      <rect x="7" y="7" width="10" height="10" rx="1" ry="1"></rect>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Shadow Border</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="shadow_border" style="display: none;">1</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button type="button" class="selection-hub-btn" data-edit-subview="panels" title="Add or manage solar panel areas">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
                      <line x1="12" y1="15" x2="12" y2="21"></line>
                      <line x1="9" y1="18" x2="15" y2="18"></line>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Panel Areas</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="panels" style="display: none;">0</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button type="button" class="selection-hub-btn" data-edit-subview="to_geology" title="Mark buildings or rock as opaque geology instead of canopy">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                      <path d="M8 15l3-5 2 3 2-2 2 4z"></path>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Mark Geology</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="to_geology" style="display: none;">0</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button type="button" class="selection-hub-btn" data-edit-subview="building" title="Simulate a 3D building or convert scanned canopy into a building">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M3 10.5L12 3l9 7.5"></path>
                      <path d="M5 9.5V20h14V9.5"></path>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Add Buildings</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="building" style="display: none;">0</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button type="button" class="selection-hub-btn" data-edit-subview="already_cleared" title="Mark trees already cut since the LiDAR scan">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                      <polyline points="8.5 12.5 11 15 16 9.5"></polyline>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Already Cleared</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="already_cleared" style="display: none;">0</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button type="button" class="selection-hub-btn" data-edit-subview="remove_canopy" title="Remove trees to increase solar potential">
                  <span class="selection-hub-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                      <line x1="8" y1="8" x2="16" y2="16"></line>
                      <line x1="16" y1="8" x2="8" y2="16"></line>
                    </svg>
                  </span>
                  <span class="selection-hub-text">
                    <span class="selection-hub-title">Remove Canopy</span>
                  </span>
                  <span class="selection-hub-badge" data-edit-badge="remove_canopy" style="display: none;">0</span>
                  <svg class="selection-hub-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
              </div>
            </div>
            <div class="shape-edit-subscreen" style="display: none;">
              <div class="subscreen-header">
                <button type="button" class="btn btn-sm subscreen-back-btn btn-edit-subscreen-back" title="Back to edit menu">← Back</button>
                <div class="subscreen-title edit-subscreen-title"></div>
              </div>
              <div class="edit-subscreen-actions shape-shadow-border-row" data-for="shadow_border" style="display: none;">
                <button class="btn btn-sm btn-move-shadow-border" type="button" title="Drag or click inside the shadow border to move it">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="5 9 2 12 5 15"></polyline>
                    <polyline points="9 5 12 2 15 5"></polyline>
                    <polyline points="15 19 12 22 9 19"></polyline>
                    <polyline points="19 9 22 12 19 15"></polyline>
                    <line x1="2" y1="12" x2="22" y2="12"></line>
                    <line x1="12" y1="2" x2="12" y2="22"></line>
                  </svg>
                  <span>Move Border</span>
                </button>
                <button class="btn btn-sm btn-replace-shadow-border" type="button" title="Draw a new shadow border polygon">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 3"></rect>
                    <path d="M12 8v8M8 12h8"></path>
                  </svg>
                  <span class="replace-shadow-border-label">Replace Border</span>
                </button>
                <button class="btn btn-sm btn-cadastre-shadow-border" type="button" title="Click a location on the map to use its official Cadastre lot">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                    <circle cx="12" cy="10" r="3"></circle>
                  </svg>
                  <span>Use Cadastre Lot</span>
                </button>
              </div>
              <div class="edit-subscreen-actions shape-panel-area-row" data-for="panels" style="display: none;">
                <button class="btn btn-sm btn-move-panel-area" type="button" title="Move a panel area shape on the map without changing its shape">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="5 9 2 12 5 15"></polyline>
                    <polyline points="9 5 12 2 15 5"></polyline>
                    <polyline points="15 19 12 22 9 19"></polyline>
                    <polyline points="19 9 22 12 19 15"></polyline>
                    <line x1="2" y1="12" x2="22" y2="12"></line>
                    <line x1="12" y1="2" x2="12" y2="22"></line>
                  </svg>
                  <span>Move Panel</span>
                </button>
                <button class="btn btn-sm btn-add-panel-area" type="button" title="Draw a solar panel area (click &amp; drag for rectangle, or click points for custom polygon)">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
                    <line x1="12" y1="15" x2="12" y2="21"></line>
                    <line x1="9" y1="18" x2="15" y2="18"></line>
                  </svg>
                  <span class="add-panel-area-label">Add Panel Area</span>
                </button>
              </div>
              <div class="edit-subscreen-actions shape-override-row" data-for="to_geology" style="display: none;">
                <button class="btn btn-sm btn-override-geology" title="Draw a polygon to mark objects (rock, house) as opaque geology instead of canopy">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                    <path d="M8 15l3-5 2 3 2-2 2 4z"></path>
                  </svg>
                  <span>Shape Builder</span>
                </button>
                <button class="btn btn-sm btn-override-wand btn-override-geology-wand" type="button" title="Magic Wand: click/tap a building or object on the map to auto-select its boundary">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M15 4V2"></path><path d="M15 16v-2"></path><path d="M8 9h2"></path><path d="M20 9h2"></path>
                    <path d="M17.8 11.8L19 13"></path><path d="M15 9h0"></path><path d="M17.8 6.2L19 5"></path>
                    <path d="M3 21l9-9"></path><path d="M12.2 6.2L11 5"></path>
                  </svg>
                </button>
              </div>
              <div class="edit-subscreen-actions shape-override-row" data-for="already_cleared" style="display: none;">
                <button class="btn btn-sm btn-override-cleared" title="Draw a polygon for trees already cut since the LiDAR scan (removes outdated canopy without adding clearing cost or permits)">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                    <polyline points="8.5 12.5 11 15 16 9.5"></polyline>
                  </svg>
                  <span>Shape Builder</span>
                </button>
                <button class="btn btn-sm btn-override-wand btn-override-cleared-wand" type="button" title="Magic Wand: click/tap outdated canopy that was already cut since the LiDAR scan">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M15 4V2"></path><path d="M15 16v-2"></path><path d="M8 9h2"></path><path d="M20 9h2"></path>
                    <path d="M17.8 11.8L19 13"></path><path d="M15 9h0"></path><path d="M17.8 6.2L19 5"></path>
                    <path d="M3 21l9-9"></path><path d="M12.2 6.2L11 5"></path>
                  </svg>
                </button>
              </div>
              <div class="edit-subscreen-actions shape-override-row" data-for="remove_canopy" style="display: none;">
                <button class="btn btn-sm btn-override-canopy" title="Draw a polygon to remove canopy elements that are no longer present">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="9" stroke-dasharray="3 2"></circle>
                    <line x1="8" y1="8" x2="16" y2="16"></line>
                    <line x1="16" y1="8" x2="8" y2="16"></line>
                  </svg>
                  <span>Shape Builder</span>
                </button>
                <button class="btn btn-sm btn-override-wand btn-override-canopy-wand" type="button" title="Magic Wand: click/tap a tree or canopy object on the map to auto-select its boundary">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M15 4V2"></path><path d="M15 16v-2"></path><path d="M8 9h2"></path><path d="M20 9h2"></path>
                    <path d="M17.8 11.8L19 13"></path><path d="M15 9h0"></path><path d="M17.8 6.2L19 5"></path>
                    <path d="M3 21l9-9"></path><path d="M12.2 6.2L11 5"></path>
                  </svg>
                </button>
              </div>
              <div class="edit-subscreen-actions shape-building-actions" data-for="building" style="display: none;">
                <button class="btn btn-sm btn-accent btn-building-simulate" type="button" title="Draw a building footprint on the ground and design its 3D roof and storeys">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M3 10.5L12 3l9 7.5"></path>
                    <path d="M5 9.5V20h14V9.5"></path>
                  </svg>
                  <span>Simulate 3D Building</span>
                </button>
                <div class="shape-override-row">
                  <button class="btn btn-sm btn-building-canopy-shape" type="button" title="Draw a polygon around a building already present in the LiDAR scan">
                    <span>Convert Canopy</span>
                  </button>
                  <button class="btn btn-sm btn-override-wand btn-building-canopy-wand" type="button" title="Magic Wand: click a scanned building roof on the map">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M15 4V2"></path><path d="M15 16v-2"></path><path d="M8 9h2"></path><path d="M20 9h2"></path>
                      <path d="M17.8 11.8L19 13"></path><path d="M15 9h0"></path><path d="M17.8 6.2L19 5"></path>
                      <path d="M3 21l9-9"></path><path d="M12.2 6.2L11 5"></path>
                    </svg>
                  </button>
                </div>
                <div class="building-edit-opacity-row">
                  <div class="building-edit-opacity-header">
                    <span class="building-edit-opacity-label">Building Opacity</span>
                    <span class="building-edit-opacity-val">100%</span>
                  </div>
                  <input type="range" class="building-edit-opacity-slider" min="10" max="100" step="5" value="100" title="Adjust building opacity while in Add Buildings edit mode" />
                </div>
              </div>
              <div class="override-list" style="display: none;"></div>
            </div>
            <div class="shape-daily-energy-mount"></div>
          </div>
        </div>
      </div>

      <div class="glass-panel thumb-hover-preview" style="display: none;">
        <img class="thumb-hover-img" alt="Shape preview" width="142" height="142" />
      </div>

      <div class="glass-panel save-name-popover" style="display: none;">
        <input type="text" class="save-name-input" placeholder="Shape name..." />
        <button class="btn btn-sm btn-accent save-name-confirm">Save</button>
        <button class="btn btn-sm save-name-cancel">Cancel</button>
      </div>
    `;

    this.btnLoadShape = this.primaryElement.querySelector('.btn-load-shape');
    this.btnMobileProfile = this.primaryElement.querySelector('.mobile-profile-btn');
    this.mobileProfileLabel = this.primaryElement.querySelector('.mobile-profile-label');
    this.btnNewShape = this.primaryElement.querySelector('.btn-new-shape');

    this.shapeCard = this.element.querySelector('.shape-card');
    this.shapeCardContent = this.element.querySelector('.shape-card-content');
    this.loadPane = this.element.querySelector('.shape-load-pane');
    this.wizardPane = this.element.querySelector('.shape-wizard-pane');
    this.newPane = this.element.querySelector('.shape-new-pane');
    this.settingsPane = this.element.querySelector('.shape-settings-pane');
    this.editPane = this.element.querySelector('.shape-edit-pane');

    this.newProfileWizard = new NewProfileWizard({
      map: this.map,
      container: this.wizardPane,
      boxDrawer: this.boxDrawer,
      onStartOverrideDraw: (type) => this.startOverrideDraw(type),
      onStartOverrideWand: (type) => this.startOverrideObjectPick(type),
      onStartSimulateBuilding: () => this.startSimulateBuildingDraw(),
      onEditBuilding: (id) => this.editSimulatedBuilding(id),
      onCloseWandAdjuster: () => this.closeWandPreviewAdjuster(),
      onStartPanelDraw: (append) => this.boxDrawer?.startDrawing?.('polygon', { append: Boolean(append), preserveContext: true }),
      onGetPanelCount: () => {
        const sel = this.boxDrawer?.getSelection?.();
        return sel?.polygons?.length || (sel?.polygon ? 1 : 0);
      },
      onGetPanelAreas: () => this._getPanelAreaListItems(),
      onDeletePanelArea: (idx) => this.deletePanelArea(idx),
      onGetOverridesByType: (type) => this._getOverrideListItemsByType(type),
      onDeleteOverride: (id) => this.deleteOverride(id),
      onSetOverlays: (overlays) => this.onSetOverlays(overlays),
      onEnsureSatelliteBase: () => this.onEnsureSatelliteBase(),
      onRunSimulationAndWait: () => this.onRunSimulationAndWait(),
      onGetDate: () => this.dateSelector?.getDate?.() || '2026-06-21',
      onSetDate: (dateStr) => this.onSetDate(dateStr),
      onGetCloudCover: () => this.onGetCloudCover(),
      onSetCloudCover: (fraction) => this.onSetCloudCover(fraction),
      onSetHomePoint: (pt) => this.onSetHomePoint(pt),
      onGetHomePoint: () => this.onGetHomePoint(),
      onSetRoadOverlayVisible: (visible) => this.onSetRoadOverlayVisible(visible),
      onGetOverrideCounts: () => ({
        geology: this.currentOverrides.filter((o) => o?.type === 'to_geology').length,
        buildings: this.currentOverrides.filter((o) => o?.type === 'building').length,
        alreadyCleared: this.currentOverrides.filter((o) => o?.type === 'already_cleared').length,
        canopy: this.currentOverrides.filter((o) => o?.type === 'remove_canopy').length
      }),
      onGetSuggestedName: () => this.onGetSuggestedName(),
      onSaveProfile: (name) => {
        this.isBlankEditSession = false;
        this.commitNewShapeSave(name || null);
        this.setCardMode('edit');
      },
      onCancel: () => {
        this.isBlankEditSession = false;
        this.boxDrawer?.clearSelection?.();
        this.setCardMode(null);
      },
      showToast: this.showToast
    });
    this.settingsHost = this.element.querySelector('.shape-settings-mount');
    if (this.settingsMount) {
      this.settingsHost.appendChild(this.settingsMount);
    }

    this.loadShapeList = this.element.querySelector('.load-shape-list');
    this.btnDrawRectangle = this.element.querySelector('.btn-draw-rectangle');
    this.btnDrawFreedraw = this.element.querySelector('.btn-draw-freedraw');

    this.shapeNameInput = this.element.querySelector('.shape-name-input');
    this.editBar = this.element.querySelector('.shape-edit-bar');
    this.editHubEl = this.element.querySelector('.shape-edit-hub');
    this.editSubscreenEl = this.element.querySelector('.shape-edit-subscreen');
    this.editSubscreenTitleEl = this.element.querySelector('.edit-subscreen-title');
    this.btnEditSubscreenBack = this.element.querySelector('.btn-edit-subscreen-back');
    this.editHubButtons = Array.from(this.element.querySelectorAll('[data-edit-subview]'));
    this.editSubscreenActions = Array.from(this.element.querySelectorAll('.edit-subscreen-actions'));
    this.btnMovePanelArea = this.element.querySelector('.btn-move-panel-area');
    this.btnAddPanelArea = this.element.querySelector('.btn-add-panel-area');
    this.btnMoveShadowBorder = this.element.querySelector('.btn-move-shadow-border');
    this.btnReplaceShadowBorder = this.element.querySelector('.btn-replace-shadow-border');
    this.btnCadastreShadowBorder = this.element.querySelector('.btn-cadastre-shadow-border');
    this.replaceShadowBorderLabel = this.element.querySelector('.replace-shadow-border-label');
    this.btnOverrideGeology = this.element.querySelector('.btn-override-geology');
    this.btnOverrideCleared = this.element.querySelector('.btn-override-cleared');
    this.btnOverrideCanopy = this.element.querySelector('.btn-override-canopy');
    this.btnOverrideGeologyWand = this.element.querySelector('.btn-override-geology-wand');
    this.btnOverrideClearedWand = this.element.querySelector('.btn-override-cleared-wand');
    this.btnOverrideCanopyWand = this.element.querySelector('.btn-override-canopy-wand');
    this.btnBuildingSimulate = this.element.querySelector('.btn-building-simulate');
    this.btnBuildingCanopyShape = this.element.querySelector('.btn-building-canopy-shape');
    this.btnBuildingCanopyWand = this.element.querySelector('.btn-building-canopy-wand');
    this.buildingEditOpacitySlider = this.element.querySelector('.building-edit-opacity-slider');
    this.buildingEditOpacityVal = this.element.querySelector('.building-edit-opacity-val');
    this.overrideList = this.element.querySelector('.override-list');
    this.btnHistoryBack = this.element.querySelector('.btn-history-back');
    this.btnHistoryForward = this.element.querySelector('.btn-history-forward');
    this.btnMobileEditExpand = this.element.querySelector('.btn-mobile-edit-expand');
    this.btnSaveMenu = this.element.querySelector('.btn-save-menu');
    this.saveMenu = this.element.querySelector('.save-menu');
    this.saveMenuLabel = this.element.querySelector('.save-menu-label');
    this.btnShapeReset = this.element.querySelector('.btn-shape-reset');
    this.btnSaveShape = this.element.querySelector('.btn-save-shape');
    this.saveShapeLabel = this.element.querySelector('.save-shape-label');
    this.btnSaveAsNew = this.element.querySelector('.btn-save-as-new');
    this.btnSaveView = this.element.querySelector('.btn-save-view');
    this.btnSaveDate = this.element.querySelector('.btn-save-date');
    this.btnFullReport = this.element.querySelector('.btn-full-report');
    this.btnClear = this.element.querySelector('.btn-shape-clear');
    this.dailyEnergyHost = this.element.querySelector('.shape-daily-energy-mount');
    if (this.dailyEnergyMount) {
      this.dailyEnergyHost.appendChild(this.dailyEnergyMount);
    }

    this.thumbHoverPreview = this.element.querySelector('.thumb-hover-preview');
    this.thumbHoverImg = this.element.querySelector('.thumb-hover-img');

    this.saveNamePopover = this.element.querySelector('.save-name-popover');
    this.saveNameInput = this.element.querySelector('.save-name-input');
    this.saveNameConfirm = this.element.querySelector('.save-name-confirm');
    this.saveNameCancel = this.element.querySelector('.save-name-cancel');

    this.renderSavedList();
    this.renderOverrideList();
    this.primaryContainer.appendChild(this.primaryElement);
    this.container.appendChild(this.element);
  }

  _syncMobileSheetClass() {
    if (typeof document === 'undefined' || !document.body) return;
    const isEditExpanded = Boolean(this.editPane?.classList.contains('mobile-edit-expanded'));
    const isOpen = (
      this.cardMode === 'load' ||
      this.cardMode === 'settings' ||
      this.cardMode === 'new' ||
      (this.cardMode === 'edit' && isEditExpanded)
    );
    document.body.classList.toggle('mobile-sheet-open', isOpen);
    if (this.shapeCard) {
      this.shapeCard.dataset.cardMode = this.cardMode || '';
    }
  }

  collapseMobileEdit() {
    this.editPane?.classList.remove('mobile-edit-expanded');
    this.shapeCard?.classList.remove('mobile-edit-expanded');
    if (this.btnMobileEditExpand) {
      this.btnMobileEditExpand.setAttribute('aria-expanded', 'false');
    }
    this._syncMobileSheetClass();
  }

  expandMobileEdit() {
    if (!this.hasActiveShape && !this.isBlankEditSession) return;
    this.setCardMode('edit');
    this.editPane?.classList.add('mobile-edit-expanded');
    this.shapeCard?.classList.add('mobile-edit-expanded');
    if (this.btnMobileEditExpand) {
      this.btnMobileEditExpand.setAttribute('aria-expanded', 'true');
    }
    this._syncMobileSheetClass();
  }

  toggleMobileEdit() {
    if (this.cardMode === 'edit' && this.editPane?.classList.contains('mobile-edit-expanded')) {
      this.collapseMobileEdit();
    } else {
      this.expandMobileEdit();
    }
  }

  bindEvents() {
    // Top bar Load & New toggles
    this.btnLoadShape.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      if (this.cardMode === 'load') {
        this.setCardMode(this.hasActiveShape ? 'edit' : null);
      } else {
        this.renderSavedList();
        this.setCardMode('load');
        this.backfillMissingPreviews();
      }
    });

    this.btnNewShape.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.startNewBlankProfile();
    });

    this.btnMobileProfile?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.btnLoadShape.click();
    });

    this.element.querySelector('.btn-mobile-sheet-new')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.startNewBlankProfile();
    });

    this.element.querySelector('.btn-mobile-sheet-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setCardMode(this.hasActiveShape ? 'edit' : null);
      this.collapseMobileEdit();
    });

    if (this.settingsBtn) {
      this.settingsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeDropdowns();
        if (this.cardMode === 'settings') {
          this.setCardMode(this.hasActiveShape ? 'edit' : null);
        } else {
          this.setCardMode('settings');
        }
      });
    }

    document.addEventListener('click', (e) => {
      this.closeDropdowns();
      const clickedInsidePrimary = this.primaryElement.contains(e.target);
      const clickedInsideSettingsBtn = this.settingsBtn ? this.settingsBtn.contains(e.target) : false;
      const clickedInsideCard = this.element.contains(e.target);
      if (!clickedInsidePrimary && !clickedInsideSettingsBtn && !clickedInsideCard) {
        this.hideThumbPreview();
        if (this.cardMode === 'load' || this.cardMode === 'new' || this.cardMode === 'settings') {
          this.setCardMode(this.hasActiveShape ? 'edit' : null);
        } else if (this.cardMode === 'edit' && this.editPane?.classList.contains('mobile-edit-expanded')) {
          if (!e.target.closest?.('.scrubber-mobile-edit-btn')) {
            this.collapseMobileEdit();
          }
        }
      }
    });

    // New shape options
    this.btnDrawRectangle.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      this.setActiveViewId(null);
      this.loadedShapeSnapshot = null;
      this.loadedViewSnapshot = null;
      this.shapeHistory.reset();
      this.hideSaveNamePopover();
      if (this.shapeNameInput) this.shapeNameInput.value = '';
      this.boxDrawer.startDrawing('rectangle');
      this.setCardMode('edit');
    });

    this.btnDrawFreedraw.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      this.setActiveViewId(null);
      this.loadedShapeSnapshot = null;
      this.loadedViewSnapshot = null;
      this.shapeHistory.reset();
      this.hideSaveNamePopover();
      if (this.shapeNameInput) this.shapeNameInput.value = '';
      this.boxDrawer.startDrawing('polygon');
      this.setCardMode('edit');
    });

    // Inline shape name input
    if (this.shapeNameInput) {
      this.shapeNameInput.addEventListener('input', () => {
        this.refreshModificationState();
      });
      this.shapeNameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.shapeNameInput.blur();
          if (this.isShapeModified || this.isNameModified || this.isOverridesModified) {
            if (this.activeViewId !== null) {
              this.saveChangesToActiveShape();
            } else {
              this.saveNewShapeFromInlineOrPopover();
            }
          }
        }
      });
    }

    // Add Panel Area button
    if (this.btnAddPanelArea) {
      this.btnAddPanelArea.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeDropdowns();
        this.closeWandPreviewAdjuster();
        this.collapseMobileEdit();
        if (this.boxDrawer.getRemainingAreaM2 && this.boxDrawer.getRemainingAreaM2(-1) < 25) {
          this.showToast('Maximum total panel area (100,000 m²) already reached.', 'warning');
          return;
        }
        this.boxDrawer.startDrawing('polygon', { append: true, preserveContext: true });
      });
    }

    this.btnMovePanelArea?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      const active = this.boxDrawer?.togglePanelsMoveMode?.();
      if (active) {
        const isTouch = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0);
        this.showToast(
          isTouch
            ? 'Map locked: tap and drag inside a panel area to move, tap Move Panel again to unlock.'
            : 'Map locked: drag or click inside a panel area to move (Esc or Move Panel to unlock).',
          'info'
        );
      }
    });

    // Shadow Border subscreen actions
    this.btnMoveShadowBorder?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      const active = this.boxDrawer?.toggleContextMoveMode?.();
      if (active) {
        const isTouch = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0);
        this.showToast(
          isTouch
            ? 'Map locked: tap and drag inside shadow border to move, tap Move Border again to unlock.'
            : 'Map locked: drag or click inside shadow border to move (Esc or Move Border to unlock).',
          'info'
        );
      }
    });

    this.btnReplaceShadowBorder?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      if (this.boxDrawer?.isMoveMode) {
        this.boxDrawer.stopMoveMode();
      }
      if (!this.boxDrawer || typeof this.boxDrawer.startPolygonOverride !== 'function') return;
      this.showToast('Draw the new shadow border polygon on the map', 'info');
      this.boxDrawer.startPolygonOverride('shadow_region', ({ polygon }) => {
        if (!Array.isArray(polygon) || polygon.length < 3) return;
        this.boxDrawer.setContextPolygon(polygon, true);
        this.refreshModificationState();
        this.renderOverrideList();
        this.showToast('Updated shadow border', 'info');
      });
    });

    this.btnCadastreShadowBorder?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.closeWandPreviewAdjuster();
      if (this.boxDrawer?.isMoveMode) {
        this.boxDrawer.stopMoveMode();
      }
      if (!this.boxDrawer || typeof this.boxDrawer.startObjectPickOverride !== 'function') return;
      this.showToast('Click a location on the map to look up its Cadastre lot', 'info');
      this.boxDrawer.startObjectPickOverride('shadow_border_cadastre', async ({ lon, lat }) => {
        try {
          const res = await fetch(`/api/site/cadastre?lon=${encodeURIComponent(lon)}&lat=${encodeURIComponent(lat)}`);
          if (!res.ok) {
            this.showToast('Could not fetch Cadastre lot for that location.', 'warning');
            return;
          }
          const data = await res.json();
          if (data?.detected && Array.isArray(data.simplified_polygon) && data.simplified_polygon.length >= 4) {
            this.boxDrawer.setContextPolygon(data.simplified_polygon, true);
            this.refreshModificationState();
            this.renderOverrideList();
            const lotStr = data.lot_number ? `Cadastre Lot ${data.lot_number}` : 'Cadastre parcel';
            this.showToast(`Set shadow border to ${lotStr}`, 'info');
          } else {
            this.showToast('No Cadastre lot found there — try another spot or draw manually.', 'warning');
          }
        } catch (_) {
          this.showToast('Failed to load Cadastre lot data.', 'warning');
        }
      });
    });

    if (this.btnMobileEditExpand) {
      this.btnMobileEditExpand.addEventListener('click', (e) => {
        e.stopPropagation();
        const expanded = this.editPane?.classList.toggle('mobile-edit-expanded');
        this.shapeCard?.classList.toggle('mobile-edit-expanded', Boolean(expanded));
        this.btnMobileEditExpand.setAttribute('aria-expanded', String(Boolean(expanded)));
        this._syncMobileSheetClass();
      });
    }

    // Save menu toggle
    this.btnSaveMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = this.saveMenu.style.display !== 'none';
      this.closeDropdowns();
      this.saveMenu.style.display = isOpen ? 'none' : 'flex';
    });

    // Save shape
    this.btnSaveShape.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      if (!this.isShapeModified && !this.isNameModified && !this.isOverridesModified) return;
      if (this.activeViewId !== null) {
        this.saveChangesToActiveShape();
      } else {
        this.saveNewShapeFromInlineOrPopover();
      }
    });

    // Save as new
    this.btnSaveAsNew.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      this.openSaveNamePopover();
    });

    // Save view
    this.btnSaveView.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      if (!this.isViewModified || this.activeViewId === null) return;
      this.saveChangesToActiveView();
    });

    // Save date
    this.btnSaveDate.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      if (!this.isDateModified || this.activeViewId === null) return;
      this.saveChangesToActiveDate();
    });

    // History Back / Forward / Reset
    this.btnHistoryBack.addEventListener('click', (e) => {
      e.stopPropagation();
      const prev = this.shapeHistory.undo();
      if (prev) {
        this.applyShapeSnapshot(prev);
      }
    });

    this.btnHistoryForward.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = this.shapeHistory.redo();
      if (next) {
        this.applyShapeSnapshot(next);
      }
    });

    this.btnShapeReset.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeDropdowns();
      const original = this.getOriginalShapeSnapshot();
      const currentShape = this.getCurrentShapeSnapshot();
      let didReset = false;

      if (original && (!currentShape || !areShapesEqual(currentShape, original))) {
        this.shapeHistory.push(original);
        this.applyShapeSnapshot(original);
        didReset = true;
      }

      if (this.isNameModified) {
        this.syncShapeNameInput();
        didReset = true;
      }

      if (this.isViewModified && this.loadedViewSnapshot && this.map && typeof this.map.flyTo === 'function') {
        this.isRestoringCamera = true;
        this.map.flyTo({
          center: this.loadedViewSnapshot.center,
          zoom: this.loadedViewSnapshot.zoom,
          pitch: this.loadedViewSnapshot.pitch,
          bearing: this.loadedViewSnapshot.bearing,
          essential: true,
          duration: 900
        });
        setTimeout(() => {
          if (this.isRestoringCamera) {
            this.isRestoringCamera = false;
            this.refreshModificationState();
          }
        }, 1200);
        didReset = true;
      }

      if (this.isOverridesModified) {
        this.currentOverrides = this.cloneOverrides(this.loadedOverridesSnapshot);
        this.boxDrawer?.setShadeOverrides?.(this.currentOverrides);
        this.renderOverrideList();
        this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
        didReset = true;
      }

      if (didReset) {
        this.refreshModificationState();
        this.showToast('Reset to original state', 'info');
      }
    });

    if (this.boxDrawer) {
      this.boxDrawer.onMoveModeChange = (active, meta = {}) => {
        if (this.btnMoveShadowBorder) {
          const isCtxMove = Boolean(active && meta.contextOnly);
          this.btnMoveShadowBorder.classList.toggle('active', isCtxMove);
          this.btnMoveShadowBorder.classList.toggle('btn-accent', isCtxMove);
        }
        if (this.btnMovePanelArea) {
          const isPanelsMove = Boolean(active && meta.panelsOnly);
          this.btnMovePanelArea.classList.toggle('active', isPanelsMove);
          this.btnMovePanelArea.classList.toggle('btn-accent', isPanelsMove);
        }
      };
      this.boxDrawer.onPanelPolygonCommitted = (polyIndex) => {
        this._checkAndPromptPanelOverlap(polyIndex);
      };
      this.boxDrawer.onValidateOverridePolygonEdit = (_overrideId, polygon, type) => {
        if (type === 'remove_canopy' && Array.isArray(polygon) && polygon.length >= 3) {
          const check = this.onCheckRoadBufferOverlap(polygon);
          if (check?.overlaps) {
            const roadLabel = check.roadName ? ` (${check.roadName})` : '';
            return {
              valid: false,
              message: `Cannot overlap 15 m road buffer${roadLabel}`
            };
          }
        }
        return { valid: true };
      };
      this.boxDrawer.onOverridePolygonEdited = async (overrideId, polygon, bbox, meta = {}) => {
        if (meta?.reverted) {
          if (meta.reason) this.showToast(meta.reason, 'warn', 4000);
          return;
        }
        const idx = this.currentOverrides.findIndex((ov) => ov && ov.id === overrideId);
        if (idx === -1) return;
        const target = this.currentOverrides[idx];
        target.polygon = Array.isArray(polygon) ? polygon.map((p) => [Number(p[0]), Number(p[1])]) : target.polygon;
        target.bbox = bbox || target.bbox;
        target.thumbnail = null;
        this.renderOverrideList();
        this.refreshModificationState();
        this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
        this.newProfileWizard?.refresh?.();
        this._checkAndPromptOverrideOverlap(idx);
        const thumb = await captureShapeThumbnail(target.bbox, target.polygon, 100);
        if (thumb) {
          const cur = this.currentOverrides.find((ov) => ov && ov.id === overrideId);
          if (cur) {
            cur.thumbnail = thumb;
            this.renderOverrideList();
            this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
          }
        }
      };
    }

    // Mark Geology / Remove Canopy override buttons
    this.editHubButtons.forEach((btn) => {
      const sub = btn.getAttribute('data-edit-subview');
      btn.addEventListener('mouseenter', () => {
        if (sub) {
          this.boxDrawer?.setHoveredSelectionType?.(sub);
        }
      });
      btn.addEventListener('mouseleave', () => {
        this.boxDrawer?.setHoveredSelectionType?.(null);
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.boxDrawer?.setHoveredSelectionType?.(null);
        if (sub) {
          this.setEditSubView(sub);
        }
      });
    });

    if (this.btnEditSubscreenBack) {
      this.btnEditSubscreenBack.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setEditSubView(null);
      });
    }

    if (this.btnOverrideGeology) {
      this.btnOverrideGeology.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideDraw('to_geology');
      });
    }
    if (this.btnOverrideCleared) {
      this.btnOverrideCleared.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideDraw('already_cleared');
      });
    }
    if (this.btnOverrideCanopy) {
      this.btnOverrideCanopy.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideDraw('remove_canopy');
      });
    }
    if (this.btnOverrideGeologyWand) {
      this.btnOverrideGeologyWand.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideObjectPick('to_geology');
      });
    }
    if (this.btnOverrideClearedWand) {
      this.btnOverrideClearedWand.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideObjectPick('already_cleared');
      });
    }
    if (this.btnOverrideCanopyWand) {
      this.btnOverrideCanopyWand.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideObjectPick('remove_canopy');
      });
    }
    if (this.btnBuildingSimulate) {
      this.btnBuildingSimulate.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startSimulateBuildingDraw();
      });
    }
    if (this.btnBuildingCanopyShape) {
      this.btnBuildingCanopyShape.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideDraw('building');
      });
    }
    if (this.btnBuildingCanopyWand) {
      this.btnBuildingCanopyWand.addEventListener('click', (e) => {
        e.stopPropagation();
        this.collapseMobileEdit();
        this.startOverrideObjectPick('building');
      });
    }
    if (this.buildingEditOpacitySlider) {
      this.buildingEditOpacitySlider.addEventListener('input', (e) => {
        e.stopPropagation();
        const pct = Math.max(10, Math.min(100, Number(this.buildingEditOpacitySlider.value) || 100));
        this.buildingEditOpacity = pct / 100;
        if (this.buildingEditOpacityVal) {
          this.buildingEditOpacityVal.textContent = `${pct}%`;
        }
        if (this.editSubView === 'building') {
          this.building3DLayer?.setOpacity?.(this.buildingEditOpacity);
        }
      });
    }

    if (this.btnFullReport) {
      this.btnFullReport.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof this.onGenerateFullReport === 'function') {
          this.onGenerateFullReport();
        }
      });
    }

    // Clear shape
    this.btnClear.addEventListener('click', (e) => {
      e.stopPropagation();
      this.startNewBlankProfile();
      this.collapseMobileEdit();
    });

    // Inline save name popover
    this.saveNameConfirm.addEventListener('click', (e) => {
      e.stopPropagation();
      this.commitNewShapeSave();
    });

    this.saveNameCancel.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hideSaveNamePopover();
    });

    this.saveNameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.stopPropagation();
        this.commitNewShapeSave();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        this.hideSaveNamePopover();
      }
    });

    // Listen to BoxDrawer state changes
    if (typeof this.boxDrawer.setStateChangeListener === 'function') {
      this.boxDrawer.setStateChangeListener((state) => {
        this.updateDrawerState(state);
      });
    }

    // Listen to Map camera movements
    if (this.map && typeof this.map.on === 'function') {
      this.map.on('moveend', () => {
        if (this.isRestoringCamera) {
          this.isRestoringCamera = false;
          if (this.activeViewId !== null) {
            this.loadedViewSnapshot = this.getCurrentCameraSnapshot();
          }
        }
        this.refreshModificationState();
      });
    }
  }

  closeDropdowns() {
    if (this.saveMenu) {
      this.saveMenu.style.display = 'none';
    }
  }

  showThumbPreview(thumbnailUrl, anchorEl) {
    if (!thumbnailUrl || !this.thumbHoverPreview || !this.thumbHoverImg) return;
    this.thumbHoverImg.src = thumbnailUrl;
    const rect = anchorEl.getBoundingClientRect();
    this.thumbHoverPreview.style.left = `${Math.round(rect.right + 10)}px`;
    this.thumbHoverPreview.style.top = `${Math.round(Math.max(12, rect.top - 24))}px`;
    this.thumbHoverPreview.style.display = 'flex';
  }

  hideThumbPreview() {
    if (this.thumbHoverPreview) {
      this.thumbHoverPreview.style.display = 'none';
    }
  }

  setCardMode(mode) {
    if (mode !== 'edit') {
      if (this.boxDrawer?.isMoveMode) {
        this.boxDrawer.stopMoveMode();
      }
      if (this.editSubView !== null) {
        this.setEditSubView(null);
      }
    }
    if (mode !== 'wizard' && this.newProfileWizard?.isActive) {
      this.newProfileWizard.cleanup();
    }
    if (this.cardMode === mode) return;

    if (this.cardTransitionTimer) {
      clearTimeout(this.cardTransitionTimer);
      this.cardTransitionTimer = null;
    }
    this.hideThumbPreview();

    if (this.btnLoadShape) {
      this.btnLoadShape.classList.toggle('active', mode === 'load');
    }
    if (this.btnNewShape) {
      this.btnNewShape.classList.toggle('active', mode === 'new' || mode === 'wizard');
    }
    if (this.settingsBtn) {
      this.settingsBtn.classList.toggle('active', mode === 'settings');
    }

    const applyPane = (targetMode) => {
      this.loadPane.style.display = targetMode === 'load' ? 'flex' : 'none';
      if (this.wizardPane) {
        this.wizardPane.style.display = targetMode === 'wizard' ? 'flex' : 'none';
      }
      this.newPane.style.display = targetMode === 'new' ? 'flex' : 'none';
      this.settingsPane.style.display = targetMode === 'settings' ? 'flex' : 'none';
      this.editPane.style.display = targetMode === 'edit' ? 'flex' : 'none';
      this.shapeCard.classList.remove('mode-load', 'mode-new', 'mode-wizard', 'mode-settings', 'mode-edit');
      if (targetMode) {
        this.shapeCard.classList.add(`mode-${targetMode}`);
      }
    };

    const wasVisible = this.shapeCard.style.display !== 'none' && this.cardMode !== null;
    this.cardMode = mode;
    this._syncMobileSheetClass();

    if (!mode) {
      this.shapeCard.classList.remove('is-visible');
      this.cardTransitionTimer = setTimeout(() => {
        if (!this.cardMode) {
          this.shapeCard.style.display = 'none';
          applyPane(null);
        }
      }, 160);
      return;
    }

    if (!wasVisible) {
      applyPane(mode);
      this.shapeCard.style.display = 'flex';
      this.shapeCardContent.style.opacity = '1';
      requestAnimationFrame(() => {
        this.shapeCard.classList.add('is-visible');
      });
      return;
    }

    // Smoothly fade out contents -> resize card -> fade in new contents
    this.shapeCardContent.style.opacity = '0';
    this.cardTransitionTimer = setTimeout(() => {
      applyPane(mode);
      requestAnimationFrame(() => {
        this.shapeCardContent.style.opacity = '1';
      });
    }, 140);
  }

  openSaveNamePopover() {
    const center = this.map.getCenter();
    this.saveNameInput.value = '';
    this.saveNameInput.placeholder = `Area at ${center.lat.toFixed(3)}°N, ${Math.abs(center.lng).toFixed(3)}°W`;
    this.saveNamePopover.style.display = 'flex';
    this.saveNameInput.focus();
  }

  hideSaveNamePopover() {
    this.saveNamePopover.style.display = 'none';
    this.saveNameInput.value = '';
  }

  getCurrentCameraSnapshot() {
    const center = this.map.getCenter();
    return {
      center: [roundCoord(center.lng), roundCoord(center.lat)],
      zoom: Number(this.map.getZoom().toFixed(2)),
      pitch: Math.round(this.map.getPitch()),
      bearing: Math.round(this.map.getBearing())
    };
  }

  startNewBlankProfile() {
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.closeRoofAnalysisPrompt();
    this.setEditSubView(null);
    this.isBlankEditSession = true;
    this.boxDrawer.clearSelection();
    this.setActiveViewId(null);
    this.loadedShapeSnapshot = null;
    this.loadedViewSnapshot = null;
    this.currentOverrides = [];
    this.loadedOverridesSnapshot = [];
    this.resetVisualVisibility();
    if (this.shapeNameInput) this.shapeNameInput.value = '';
    this.boxDrawer?.setShadeOverrides?.([]);
    this.renderOverrideList();
    this.onOverridesChange([]);
    this.shapeHistory.reset();
    this.hideSaveNamePopover();
    this.setCardMode('wizard');
    this.newProfileWizard?.start();
    this.refreshModificationState();
  }

  getCurrentShapeSnapshot() {
    const selection = this.boxDrawer.getSelection();
    const hasPanel = Boolean(selection?.polygon || selection?.bbox || (selection?.polygons && selection.polygons.length > 0));
    const hasContext = Boolean(selection?.contextPolygon || selection?.contextBbox);
    if (!selection || (!hasPanel && !hasContext)) return null;
    return {
      bbox: normalizeBbox(selection.bbox),
      polygon: normalizePolygon(selection.polygon),
      polygons: normalizePolygons(selection.polygons || (selection.polygon ? [selection.polygon] : null)),
      contextBbox: normalizeBbox(selection.contextBbox),
      contextPolygon: normalizePolygon(selection.contextPolygon),
    };
  }

  getOriginalShapeSnapshot() {
    return this.loadedShapeSnapshot || this.shapeHistory.entries[0] || null;
  }

  applyShapeSnapshot(snapshot) {
    if (!snapshot) return;
    this.isApplyingHistory = true;
    try {
      this.boxDrawer.setSelection({
        bbox: snapshot.bbox ? [...snapshot.bbox] : null,
        polygon: snapshot.polygon ? snapshot.polygon.map(pt => [...pt]) : null,
        polygons: snapshot.polygons ? snapshot.polygons.map(ring => ring.map(pt => [...pt])) : null,
        contextBbox: snapshot.contextBbox ? [...snapshot.contextBbox] : null,
        contextPolygon: snapshot.contextPolygon ? snapshot.contextPolygon.map(pt => [...pt]) : null,
        shapeType: 'polygon'
      });
    } finally {
      this.isApplyingHistory = false;
    }
    this.renderOverrideList();
    this.refreshModificationState();
  }

  updateDrawerState(state) {
    if (!state) return;

    const hadShape = this.hasActiveShape;
    this.hasActiveShape = Boolean(state.hasShape && state.dimensions);

    const isPanelDrawing = Boolean(
      state.isDrawingActive && state.drawMode !== 'override-polygon' && state.drawMode !== 'override-pick'
    );
    if (this.btnAddPanelArea) {
      this.btnAddPanelArea.classList.toggle('active', isPanelDrawing);
      this.btnAddPanelArea.classList.toggle('btn-accent', isPanelDrawing);
    }

    if (this.hasActiveShape) {
      this.isBlankEditSession = false;
      if (!this.isApplyingHistory) {
        const currentShape = this.getCurrentShapeSnapshot();
        if (currentShape) {
          this.shapeHistory.push(currentShape);
        }
      }
      if (this.btnMoveShadowBorder) {
        this.btnMoveShadowBorder.disabled = !state.hasContext;
      }
      if (this.btnMovePanelArea) {
        this.btnMovePanelArea.disabled = !state.hasShape;
      }
      if (this.replaceShadowBorderLabel) {
        this.replaceShadowBorderLabel.textContent = state.hasContext ? 'Replace Border' : 'Draw Border';
      }
      if (!hadShape || (this.cardMode !== 'load' && this.cardMode !== 'new' && this.cardMode !== 'settings' && this.cardMode !== 'wizard')) {
        if (this.cardMode !== 'wizard') {
          this.setCardMode('edit');
        }
      }
      if (this.cardMode === 'wizard') {
        this.newProfileWizard?.refresh?.();
      }
    } else {
      if (!this.isApplyingHistory && this.shapeHistory.entries.length > 0) {
        const currentShape = this.getCurrentShapeSnapshot() || {
          bbox: null,
          polygon: null,
          polygons: null,
          contextBbox: null,
          contextPolygon: null,
        };
        this.shapeHistory.push(currentShape);
      }
      if (this.btnMoveShadowBorder) {
        this.btnMoveShadowBorder.disabled = !state.hasContext;
      }
      if (this.btnMovePanelArea) {
        this.btnMovePanelArea.disabled = true;
      }
      if (this.replaceShadowBorderLabel) {
        this.replaceShadowBorderLabel.textContent = state.hasContext ? 'Replace Border' : 'Draw Border';
      }
      this.hideSaveNamePopover();
      if (this.cardMode === 'wizard') {
        // Stay in wizard mode while user is progressing through steps
      } else if (state.isDrawingActive || this.isBlankEditSession || state.hasContext) {
        this.setCardMode('edit');
      } else if (this.cardMode === 'edit') {
        this.setCardMode(null);
      }
    }

    if (typeof document !== 'undefined' && document.body) {
      const toolActive = Boolean(state.isDrawingActive || this.boxDrawer?.isMoveMode);
      document.body.classList.toggle('mobile-tool-active', toolActive);
      if (toolActive && this.editPane?.classList.contains('mobile-edit-expanded')) {
        this.collapseMobileEdit();
      }
    }

    this.latestDimensions = state.hasShape ? state.dimensions : null;
    this.renderOverrideList();
    this.refreshModificationState();
  }

  syncShapeNameInput() {
    if (!this.shapeNameInput) return;
    const activeView = this.activeViewId !== null
      ? this.savedViews.find((v) => v.id === this.activeViewId)
      : null;

    if (activeView) {
      this.shapeNameInput.value = activeView.name;
      if (this.mobileProfileLabel) this.mobileProfileLabel.textContent = activeView.name || 'Untitled';
    } else {
      this.shapeNameInput.value = '';
      if (this.mobileProfileLabel) this.mobileProfileLabel.textContent = 'Untitled';
    }
  }

  refreshModificationState() {
    const currentShape = this.getCurrentShapeSnapshot();
    const activeView = this.activeViewId !== null
      ? this.savedViews.find((v) => v.id === this.activeViewId)
      : null;

    const editedName = this.shapeNameInput ? this.shapeNameInput.value.trim() : '';
    this.isNameModified = Boolean(
      activeView && editedName && editedName !== activeView.name
    );

    if (!currentShape) {
      this.isShapeModified = Boolean(this.activeViewId !== null && this.loadedShapeSnapshot);
      this.isViewModified = false;
      this.isDateModified = false;
      this.isOverridesModified = this.activeViewId !== null
        ? !areOverridesEqual(this.currentOverrides, this.loadedOverridesSnapshot)
        : false;
    } else if (this.activeViewId === null || !this.loadedShapeSnapshot) {
      this.isShapeModified = true;
      this.isViewModified = false;
      this.isDateModified = false;
      this.isOverridesModified = false;
    } else {
      this.isShapeModified = !areShapesEqual(currentShape, this.loadedShapeSnapshot);
      if (this.isRestoringCamera) {
        this.isViewModified = false;
      } else {
        const currentView = this.getCurrentCameraSnapshot();
        this.isViewModified = this.loadedViewSnapshot
          ? !areViewsEqual(currentView, this.loadedViewSnapshot)
          : false;
      }
      const currentDate = this.dateSelector ? this.dateSelector.getDate() : null;
      this.isDateModified = Boolean(
        this.loadedDateSnapshot && currentDate && currentDate !== this.loadedDateSnapshot
      );
      this.isOverridesModified = !areOverridesEqual(this.currentOverrides, this.loadedOverridesSnapshot);
    }

    // Update Back / Forward / Reset buttons
    this.btnHistoryBack.disabled = !this.shapeHistory.canUndo();
    this.btnHistoryForward.disabled = !this.shapeHistory.canRedo();
    const original = this.getOriginalShapeSnapshot();
    const canResetShape = Boolean(original && (!currentShape || !areShapesEqual(currentShape, original)));
    const canResetView = Boolean(this.activeViewId !== null && this.isViewModified && this.loadedViewSnapshot);
    const canReset = canResetShape || canResetView || this.isNameModified || this.isOverridesModified;
    this.btnShapeReset.style.display = this.activeViewId !== null ? '' : 'none';
    this.btnShapeReset.disabled = !canReset;

    // Update Save menu highlight and dropdown items
    const canSaveShape = this.isShapeModified || this.isNameModified || this.isOverridesModified;
    const canSaveView = this.activeViewId !== null && this.isViewModified;
    const canSaveDate = this.activeViewId !== null && this.isDateModified;
    const hasPendingSave = canSaveShape || canSaveView || canSaveDate;
    if (hasPendingSave) {
      this.btnSaveMenu.classList.add('btn-accent', 'modified');
      this.saveMenuLabel.textContent = 'Save*';
    } else {
      this.btnSaveMenu.classList.remove('btn-accent', 'modified');
      this.saveMenuLabel.textContent = 'Save';
    }

    this.btnSaveShape.disabled = !canSaveShape;
    this.saveShapeLabel.textContent = this.activeViewId !== null ? 'Save changes' : 'Save shape...';

    this.btnSaveAsNew.style.display = this.activeViewId !== null ? 'flex' : 'none';

    this.btnSaveView.style.display = this.activeViewId !== null ? 'flex' : 'none';
    this.btnSaveView.disabled = !canSaveView;

    this.btnSaveDate.style.display = this.activeViewId !== null ? 'flex' : 'none';
    this.btnSaveDate.disabled = !canSaveDate;
  }

  saveNewShapeFromInlineOrPopover() {
    const inlineName = this.shapeNameInput ? this.shapeNameInput.value.trim() : '';
    if (inlineName) {
      this.commitNewShapeSave(inlineName);
    } else {
      this.openSaveNamePopover();
    }
  }

  commitNewShapeSave(overrideName = null) {
    const selection = this.boxDrawer.getSelection();
    if (!selection || (!selection.polygon && !selection.bbox && !selection.contextPolygon && !selection.contextBbox)) return;

    const camera = this.getCurrentCameraSnapshot();
    const rawName = overrideName !== null ? overrideName : this.saveNameInput.value.trim();
    const name = rawName || `Area at ${camera.center[1].toFixed(3)}°N, ${Math.abs(camera.center[0]).toFixed(3)}°W`;
    const primaryPoly = selection.polygon || selection.contextPolygon || null;
    const primaryBbox = selection.bbox || selection.contextBbox || null;
    const dims = selection.dimensions || (primaryPoly ? computePolygonDimensions(primaryPoly) : null);
    const area = dims ? Math.round(dims.areaM2).toLocaleString('en-US') : '0';
    const date = this.dateSelector ? this.dateSelector.getDate() : '2026-06-21';

    const siteExtras = this.getSiteLayoutExtras?.() || {};
    const newView = {
      id: `view_${Date.now()}`,
      name,
      detail: `${area} m²`,
      center: camera.center,
      zoom: camera.zoom,
      pitch: camera.pitch,
      bearing: camera.bearing,
      bbox: normalizeBbox(selection.bbox),
      polygon: normalizePolygon(selection.polygon),
      polygons: normalizePolygons(selection.polygons || (selection.polygon ? [selection.polygon] : null)),
      contextBbox: normalizeBbox(selection.contextBbox),
      contextPolygon: normalizePolygon(selection.contextPolygon),
      shapeType: 'polygon',
      shadeOverrides: this.cloneOverrides(this.currentOverrides),
      homePoint: siteExtras.homePoint || null,
      trenchWaypoints: Array.isArray(siteExtras.trenchWaypoints) ? siteExtras.trenchWaypoints : [],
      frontEdgeIndex: siteExtras.frontEdgeIndex ?? null,
      roadEdges: Array.isArray(siteExtras.roadEdges) ? siteExtras.roadEdges : [],
      date,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    this.savedViews.unshift(newView);
    this.saveToStorage(this.savedViews);
    void upsertEmailProfile(newView).catch(() => {});
    recordClientAction('shape_save', { mode: 'new' });
    this.setActiveViewId(newView.id);
    this.loadedShapeSnapshot = this.getCurrentShapeSnapshot();
    this.loadedViewSnapshot = camera;
    this.loadedOverridesSnapshot = this.cloneOverrides(this.currentOverrides);
    this.loadedDateSnapshot = date || null;

    this.hideSaveNamePopover();
    this.renderSavedList();
    this.refreshModificationState();
    this.showToast(`Saved profile "${name}"!`, 'info');
    if (primaryBbox) {
      this.captureAndAttachPreview(newView.id, primaryBbox, primaryPoly);
    }
  }

  saveChangesToActiveShape() {
    const idx = this.savedViews.findIndex(v => v.id === this.activeViewId);
    if (idx === -1) return;

    const selection = this.boxDrawer.getSelection() || {};
    const primaryPoly = selection.polygon || selection.contextPolygon || null;
    const primaryBbox = selection.bbox || selection.contextBbox || null;
    const dims = selection.dimensions || (primaryPoly ? computePolygonDimensions(primaryPoly) : null);
    const area = dims ? Math.round(dims.areaM2).toLocaleString('en-US') : '0';
    const editedName = this.shapeNameInput ? this.shapeNameInput.value.trim() : '';
    const updatedName = editedName || this.savedViews[idx].name;

    const siteExtras = this.getSiteLayoutExtras?.() || {};
    this.savedViews[idx] = {
      ...this.savedViews[idx],
      name: updatedName,
      detail: `${area} m²`,
      bbox: normalizeBbox(selection.bbox),
      polygon: normalizePolygon(selection.polygon),
      polygons: normalizePolygons(selection.polygons || (selection.polygon ? [selection.polygon] : null)),
      contextBbox: normalizeBbox(selection.contextBbox),
      contextPolygon: normalizePolygon(selection.contextPolygon),
      shapeType: 'polygon',
      shadeOverrides: this.cloneOverrides(this.currentOverrides),
      homePoint: siteExtras.homePoint !== undefined ? siteExtras.homePoint : (this.savedViews[idx].homePoint || null),
      trenchWaypoints: Array.isArray(siteExtras.trenchWaypoints)
        ? siteExtras.trenchWaypoints
        : (this.savedViews[idx].trenchWaypoints || []),
      frontEdgeIndex: siteExtras.frontEdgeIndex !== undefined
        ? siteExtras.frontEdgeIndex
        : (this.savedViews[idx].frontEdgeIndex ?? null),
      roadEdges: Array.isArray(siteExtras.roadEdges)
        ? siteExtras.roadEdges
        : (Array.isArray(this.savedViews[idx].roadEdges) ? this.savedViews[idx].roadEdges : []),
      updatedAt: Date.now()
    };

    this.saveToStorage(this.savedViews);
    void upsertEmailProfile(this.savedViews[idx]).catch(() => {});
    recordClientAction('shape_save', { mode: 'update' });
    this.loadedShapeSnapshot = this.getCurrentShapeSnapshot();
    this.loadedOverridesSnapshot = this.cloneOverrides(this.currentOverrides);
    this.syncShapeNameInput();
    this.renderSavedList();
    this.refreshModificationState();
    this.showToast(`Saved changes to "${updatedName}"`, 'info');
    if (primaryBbox) {
      this.captureAndAttachPreview(
        this.savedViews[idx].id,
        primaryBbox,
        primaryPoly
      );
    }
  }

  saveChangesToActiveView() {
    const idx = this.savedViews.findIndex(v => v.id === this.activeViewId);
    if (idx === -1) return;

    const camera = this.getCurrentCameraSnapshot();
    const date = this.dateSelector ? this.dateSelector.getDate() : this.savedViews[idx].date;

    this.savedViews[idx] = {
      ...this.savedViews[idx],
      center: camera.center,
      zoom: camera.zoom,
      pitch: camera.pitch,
      bearing: camera.bearing,
      date,
      updatedAt: Date.now()
    };

    this.saveToStorage(this.savedViews);
    void upsertEmailProfile(this.savedViews[idx]).catch(() => {});
    recordClientAction('shape_save', { mode: 'update' });
    this.loadedViewSnapshot = camera;
    this.loadedDateSnapshot = date || null;
    this.renderSavedList();
    this.refreshModificationState();
    this.showToast(`Saved view for "${this.savedViews[idx].name}"`, 'info');
  }

  saveChangesToActiveDate() {
    const idx = this.savedViews.findIndex(v => v.id === this.activeViewId);
    if (idx === -1) return;

    const date = this.dateSelector ? this.dateSelector.getDate() : this.savedViews[idx].date;
    this.savedViews[idx] = {
      ...this.savedViews[idx],
      date,
      updatedAt: Date.now()
    };

    this.saveToStorage(this.savedViews);
    void upsertEmailProfile(this.savedViews[idx]).catch(() => {});
    recordClientAction('shape_save', { mode: 'update' });
    this.loadedDateSnapshot = date || null;
    this.renderSavedList();
    this.refreshModificationState();
    this.showToast(`Saved date for "${this.savedViews[idx].name}"`, 'info');
  }

  loadView(view) {
    recordClientAction('shape_load');
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.closeRoofAnalysisPrompt();
    this.setEditSubView(null);
    this.isBlankEditSession = !(view.polygons?.length || view.polygon || view.bbox);
    this.setActiveViewId(view.id);
    this.loadedShapeSnapshot = (view.polygons || view.polygon || view.bbox || view.contextPolygon || view.contextBbox)
      ? {
          bbox: normalizeBbox(view.bbox),
          polygon: normalizePolygon(view.polygon),
          polygons: normalizePolygons(view.polygons || (view.polygon ? [view.polygon] : null)),
          contextBbox: normalizeBbox(view.contextBbox || null),
          contextPolygon: normalizePolygon(view.contextPolygon || null)
        }
      : null;
    this.loadedViewSnapshot = {
      center: Array.isArray(view.center) ? [...view.center] : view.center,
      zoom: view.zoom,
      pitch: view.pitch,
      bearing: view.bearing
    };
    this.loadedDateSnapshot = view.date || null;
    this.currentOverrides = this.cloneOverrides(view.shadeOverrides || []);
    this.loadedOverridesSnapshot = this.cloneOverrides(view.shadeOverrides || []);
    this.resetVisualVisibility();
    this.boxDrawer?.setShadeOverrides?.(this.currentOverrides);
    this.renderOverrideList();
    this.shapeHistory.reset(this.loadedShapeSnapshot);
    this.isRestoringCamera = true;
    this.closeDropdowns();
    this.hideSaveNamePopover();
    this.hideThumbPreview();
    this.setCardMode('edit');
    this.renderSavedList();
    this.onRestoreView(view);
    if (areViewsEqual(this.getCurrentCameraSnapshot(), this.loadedViewSnapshot)) {
      this.isRestoringCamera = false;
    } else {
      setTimeout(() => {
        if (this.isRestoringCamera) {
          this.isRestoringCamera = false;
          this.loadedViewSnapshot = this.getCurrentCameraSnapshot();
          this.refreshModificationState();
        }
      }, 1600);
    }
    this.refreshModificationState();
  }

  async captureAndAttachPreview(viewId, bbox, polygon) {
    if (!viewId || !bbox) return;
    const [thumbnail, location] = await Promise.all([
      captureShapeThumbnail(bbox, polygon, 142),
      lookupShapeLocation(bbox)
    ]);
    const idx = this.savedViews.findIndex(v => v.id === viewId);
    if (idx === -1) return;

    let changed = false;
    if (thumbnail && this.savedViews[idx].thumbnail !== thumbnail) {
      this.savedViews[idx].thumbnail = thumbnail;
      changed = true;
    }
    if (location && this.savedViews[idx].location !== location) {
      this.savedViews[idx].location = location;
      changed = true;
    }
    if (changed) {
      this.savedViews[idx].updatedAt = Date.now();
      this.saveToStorage(this.savedViews);
      this.renderSavedList();
      if (this._hasSyncedEmailSession) {
        void upsertEmailProfile(this.savedViews[idx]).catch(() => {});
      }
    }
  }

  async backfillMissingPreviews() {
    if (this.isBackfillingPreviews) return;
    const missing = this.savedViews.filter(v => v.bbox && (!v.thumbnail || !v.location));
    if (missing.length === 0) return;

    this.isBackfillingPreviews = true;
    try {
      for (const view of missing) {
        await this.captureAndAttachPreview(view.id, view.bbox, view.polygon);
      }
    } finally {
      this.isBackfillingPreviews = false;
    }
  }

  renderSavedList() {
    this.loadShapeList.innerHTML = '';

    if (this.savedViews.length === 0) {
      this.loadShapeList.innerHTML = `
        <div class="load-shape-empty">No saved shapes yet.</div>
      `;
      return;
    }

    this.savedViews.forEach(view => {
      const item = document.createElement('div');
      item.className = `saved-view-item ${this.activeViewId === view.id ? 'active' : ''}`;
      item.title = `Click to load ${view.name}`;

      const fallbackLocation = Array.isArray(view.center)
        ? `${Math.abs(view.center[1]).toFixed(2)}°${view.center[1] >= 0 ? 'N' : 'S'}, ${Math.abs(view.center[0]).toFixed(2)}°${view.center[0] >= 0 ? 'E' : 'W'}`
        : '';

      item.innerHTML = `
        <button class="btn btn-sm btn-square-icon btn-delete-view" title="Delete saved shape">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
          </svg>
        </button>
        <div class="view-item-info">
          <div class="view-item-name"></div>
          <div class="view-item-location"></div>
        </div>
        <div class="view-item-thumb"></div>
      `;

      item.querySelector('.view-item-name').textContent = view.name;
      item.querySelector('.view-item-location').textContent = view.location || fallbackLocation;

      const thumbEl = item.querySelector('.view-item-thumb');
      if (view.thumbnail) {
        const img = document.createElement('img');
        img.src = view.thumbnail;
        img.alt = view.name;
        thumbEl.appendChild(img);

        thumbEl.addEventListener('mouseenter', () => {
          this.showThumbPreview(view.thumbnail, thumbEl);
        });
        thumbEl.addEventListener('mouseleave', () => {
          this.hideThumbPreview();
        });
      } else {
        thumbEl.classList.add('is-placeholder');
      }

      item.addEventListener('click', (e) => {
        e.stopPropagation();
        this.loadView(view);
      });

      item.querySelector('.btn-delete-view').addEventListener('click', (e) => {
        e.stopPropagation();
        this.hideThumbPreview();
        this.deleteView(view.id);
      });

      this.loadShapeList.appendChild(item);
    });
  }

  cloneOverrides(list) {
    if (!Array.isArray(list)) return [];
    return list.map((ov) => ({
      id: ov.id,
      type: ov.type,
      ...(Array.isArray(ov.polygon)
        ? {
            polygon: ov.polygon.map((pt) => [pt[0], pt[1]]),
            ...(Array.isArray(ov.bbox) ? { bbox: [...ov.bbox] } : {})
          }
        : {
            center: Array.isArray(ov.center) ? [...ov.center] : ov.center,
            radius_m: ov.radius_m
          }),
      label: ov.label || '',
      thumbnail: ov.thumbnail || null,
      ...(ov.building ? { building: { ...ov.building } } : {})
    }));
  }

  _clearOverrideButtonStates() {
    this.btnOverrideGeology?.classList.remove('active', 'btn-accent');
    this.btnOverrideCleared?.classList.remove('active', 'btn-accent');
    this.btnOverrideCanopy?.classList.remove('active', 'btn-accent');
    this.btnOverrideGeologyWand?.classList.remove('active', 'btn-accent');
    this.btnOverrideClearedWand?.classList.remove('active', 'btn-accent');
    this.btnOverrideCanopyWand?.classList.remove('active', 'btn-accent');
    this.btnBuildingCanopyShape?.classList.remove('active', 'btn-accent');
    this.btnBuildingCanopyWand?.classList.remove('active', 'btn-accent');
  }

  startSimulateBuildingDraw() {
    if (!this.boxDrawer || typeof this.boxDrawer.startPolygonOverride !== 'function') return;
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.closeRoofAnalysisPrompt();
    this.buildingBuilder?.close?.(false);
    this._clearOverrideButtonStates();
    this.showToast('Draw the building footprint on the ground', 'info');
    this.boxDrawer.startPolygonOverride('building', (ov) => {
      if (!ov || !Array.isArray(ov.polygon) || ov.polygon.length < 3) return;
      this.openBuildingBuilderForFootprint(ov);
    });
  }

  openBuildingBuilderForFootprint(ov) {
    if (!this.buildingBuilder || !ov?.polygon) return;
    this.buildingBuilder.open({
      id: ov.id || null,
      polygon: ov.polygon,
      initialSpec: ov.building || null,
      onSave: async (finalSpec) => {
        await this._appendOverrideAndCaptureThumb({
          ...ov,
          type: 'building',
          building: finalSpec
        });
        this.showToast(`Added ${formatBuildingSummary(finalSpec)} building`, 'success');
      },
      onCancel: () => {}
    });
  }

  editSimulatedBuilding(overrideId) {
    const existing = this.currentOverrides.find((ov) => ov && ov.id === overrideId && ov.type === 'building');
    if (!existing || !Array.isArray(existing.polygon) || !this.buildingBuilder) return;
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.buildingBuilder.open({
      id: existing.id,
      polygon: existing.polygon,
      initialSpec: existing.building || { mode: 'simulated' },
      onPreviewChange: (previewPoly) => {
        this.boxDrawer?.setOverridePreviewPolygon?.(existing.id, previewPoly);
      },
      onSave: (finalSpec) => {
        this.boxDrawer?.setOverridePreviewPolygon?.(null, null);
        const target = this.currentOverrides.find((ov) => ov && ov.id === existing.id);
        if (!target) return;
        target.building = finalSpec;
        if (finalSpec?.mode === 'custom_mesh') {
          const fp = computeCustomRoofFootprint(finalSpec);
          if (fp?.polygon) {
            target.polygon = fp.polygon;
            target.bbox = fp.bbox;
          }
        }
        target.label = formatBuildingSummary(finalSpec);
        this.boxDrawer?.setShadeOverrides?.(this.currentOverrides);
        this.renderOverrideList();
        this.refreshModificationState();
        this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
        this.newProfileWizard?.refresh?.();
        this.showToast(`Updated building (${formatBuildingSummary(finalSpec)})`, 'success');
      },
      onCancel: () => {
        this.boxDrawer?.setOverridePreviewPolygon?.(null, null);
      }
    });
  }

  async _appendOverrideAndCaptureThumb(ov) {
    if (ov?.type === 'remove_canopy' && Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
      const check = this.onCheckRoadBufferOverlap(ov.polygon);
      if (check?.overlaps) {
        const roadLabel = check.roadName ? ` (${check.roadName})` : '';
        this.showToast(
          `Cannot clear canopy inside the 15 m road edge buffer${roadLabel}.`,
          'warn',
          4500
        );
        return false;
      }
    }
    const actionLabel = ov.type === 'to_geology'
      ? 'Geology'
      : ov.type === 'already_cleared'
        ? 'Already Cleared'
        : ov.type === 'building'
          ? formatBuildingSummary(ov.building || { mode: 'from_canopy' })
          : 'Removed';
    const newOverride = {
      ...ov,
      ...(ov.type === 'building' && !ov.building ? { building: { mode: 'from_canopy' } } : {}),
      label: actionLabel,
      thumbnail: null
    };
    this.currentOverrides.push(newOverride);
    this.boxDrawer.setShadeOverrides(this.currentOverrides);
    this.renderOverrideList();
    this.refreshModificationState();
    this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
    this.newProfileWizard?.refresh?.();

    const appendedIdx = this.currentOverrides.length - 1;
    this._checkAndPromptOverrideOverlap(appendedIdx);

    const thumb = await captureShapeThumbnail(ov.bbox, ov.polygon, 100);
    if (thumb) {
      const target = this.currentOverrides.find((item) => item.id === newOverride.id);
      if (target) {
        target.thumbnail = thumb;
        this.renderOverrideList();
        this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
      }
    }
  }

  startOverrideDraw(type) {
    if (!this.boxDrawer || typeof this.boxDrawer.startPolygonOverride !== 'function') return;
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.closeRoofAnalysisPrompt();
    this.boxDrawer?.setEditingOverrideId?.(null);
    const started = this.boxDrawer.startPolygonOverride(
      type,
      async (ov) => {
        this._clearOverrideButtonStates();
        if (type === 'building' && ov?.polygon) {
          this.openRoofAnalysisPrompt({ ...ov, type: 'building' });
        } else {
          await this._appendOverrideAndCaptureThumb(ov);
        }
      },
      () => this.startOverrideObjectPick(type)
    );

    this._clearOverrideButtonStates();
    if (started && type === 'to_geology') {
      this.btnOverrideGeology?.classList.add('active', 'btn-accent');
    } else if (started && type === 'already_cleared') {
      this.btnOverrideCleared?.classList.add('active', 'btn-accent');
    } else if (started && type === 'remove_canopy') {
      this.btnOverrideCanopy?.classList.add('active', 'btn-accent');
    } else if (started && type === 'building') {
      this.btnBuildingCanopyShape?.classList.add('active', 'btn-accent');
    }
  }

  startOverrideObjectPick(type) {
    if (!this.boxDrawer || typeof this.boxDrawer.startObjectPickOverride !== 'function') return;
    this.closeWandPreviewAdjuster();
    this.closeOverlapMergePrompt();
    this.closeRoofAnalysisPrompt();
    this._wandPickAbort?.abort();
    const pickSeq = (this._wandPickSeq = (this._wandPickSeq || 0) + 1);
    const started = this.boxDrawer.startObjectPickOverride(type, async ({ type: ovType, lon, lat }) => {
      recordClientAction('wand_start', { type: ovType });
      this._clearOverrideButtonStates();
      const abortCtrl = new AbortController();
      this._wandPickAbort = abortCtrl;
      try {
        this.showToast('Detecting object boundary...', 'info');
        const res = await selectCanopyObject(lon, lat, { aggressiveness: 0.5, signal: abortCtrl.signal });
        if (pickSeq !== this._wandPickSeq) return;
        if (!res?.found || !Array.isArray(res.polygon) || res.polygon.length < 3) {
          this.showToast(res?.reason || 'No building or canopy object detected there', 'warning');
          return;
        }
        this.openWandPreviewAdjuster({ type: ovType, lon, lat, initialResult: res });
      } catch (err) {
        if (err?.name === 'AbortError' || pickSeq !== this._wandPickSeq) return;
        console.error('Object selection failed:', err);
        this.showToast(`Object selection failed: ${err.message}`, 'error');
      } finally {
        if (this._wandPickAbort === abortCtrl) this._wandPickAbort = null;
      }
    });

    this._clearOverrideButtonStates();
    if (started && type === 'to_geology') {
      this.btnOverrideGeologyWand?.classList.add('active', 'btn-accent');
    } else if (started && type === 'already_cleared') {
      this.btnOverrideClearedWand?.classList.add('active', 'btn-accent');
    } else if (started && type === 'remove_canopy') {
      this.btnOverrideCanopyWand?.classList.add('active', 'btn-accent');
    }
  }

  closeWandPreviewAdjuster() {
    this._wandPickSeq = (this._wandPickSeq || 0) + 1;
    this._wandPickAbort?.abort();
    this._wandPickAbort = null;
    if (this._wandPreviewCleanup) {
      this._wandPreviewCleanup();
      this._wandPreviewCleanup = null;
    }
    this.boxDrawer?.setOverridePreviewPolygon?.(null, null);
  }

  openWandPreviewAdjuster({ type, lon, lat, initialResult }) {
    this.closeWandPreviewAdjuster();

    let currentRes = initialResult;
    let reqSeq = 0;
    let debounceTimer = null;
    let expandPx = 0;
    this.boxDrawer?.onOverrideModeChange?.(true, type);
    this.boxDrawer?.setOverridePreviewPolygon?.(type, currentRes.polygon);

    const bar = document.createElement('div');
    bar.className = 'glass-panel wand-preview-bar';
    const typeLabel = type === 'to_geology'
      ? 'Geology'
      : type === 'already_cleared'
        ? 'Already Cleared'
        : type === 'building'
          ? 'Building'
          : 'Remove Canopy';
    bar.innerHTML = `
      <div class="wand-preview-header">
        <span class="wand-preview-title">${typeLabel} Preview</span>
        <span class="wand-preview-area">${Math.round(currentRes.area_m2 || 0)} m²</span>
      </div>
      <div class="wand-preview-slider-row">
        <label class="wand-preview-label">Aggressiveness</label>
        <input type="range" class="wand-aggressiveness-slider" min="0" max="100" step="5" value="50" />
        <span class="wand-preview-pct">50%</span>
      </div>
      <div class="wand-preview-expand-row">
        <span class="wand-preview-label">Expand (px)</span>
        <div class="wand-expand-stepper">
          <button type="button" class="btn btn-sm wand-expand-dec" title="Shrink by 1 pixel">−</button>
          <span class="wand-expand-val">0 px</span>
          <button type="button" class="btn btn-sm wand-expand-inc" title="Expand by 1 pixel">+</button>
        </div>
      </div>
      <div class="wand-preview-actions">
        <button type="button" class="btn btn-sm btn-accent wand-preview-apply">Apply</button>
        <button type="button" class="btn btn-sm wand-preview-cancel">Cancel</button>
      </div>
    `;
    document.body.appendChild(bar);

    const areaEl = bar.querySelector('.wand-preview-area');
    const sliderEl = bar.querySelector('.wand-aggressiveness-slider');
    const pctEl = bar.querySelector('.wand-preview-pct');
    const decBtn = bar.querySelector('.wand-expand-dec');
    const incBtn = bar.querySelector('.wand-expand-inc');
    const expandValEl = bar.querySelector('.wand-expand-val');
    const applyBtn = bar.querySelector('.wand-preview-apply');
    const cancelBtn = bar.querySelector('.wand-preview-cancel');

    let activePreviewAbort = null;
    const updatePreview = async () => {
      const mySeq = ++reqSeq;
      activePreviewAbort?.abort();
      const abortCtrl = new AbortController();
      activePreviewAbort = abortCtrl;
      const aggrVal = Number(sliderEl.value) / 100;
      try {
        const res = await selectCanopyObject(lon, lat, {
          aggressiveness: aggrVal,
          expandPx,
          signal: abortCtrl.signal,
        });
        if (mySeq !== reqSeq || !bar.isConnected) return;
        if (res?.found && Array.isArray(res.polygon) && res.polygon.length >= 3) {
          currentRes = res;
          applyBtn.disabled = false;
          this.boxDrawer?.setOverridePreviewPolygon?.(type, res.polygon);
          areaEl.textContent = `${Math.round(res.area_m2 || 0)} m²`;
        } else {
          currentRes = null;
          applyBtn.disabled = true;
          areaEl.textContent = '0 m²';
          this.boxDrawer?.setOverridePreviewPolygon?.(null, null);
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
        if (mySeq === reqSeq) {
          console.error('Wand preview update failed:', err);
        }
      }
    };

    sliderEl.addEventListener('input', () => {
      const pct = Number(sliderEl.value);
      pctEl.textContent = `${pct}%`;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(updatePreview, 100);
    });

    decBtn.addEventListener('click', () => {
      if (expandPx <= 0) return;
      expandPx -= 1;
      expandValEl.textContent = `${expandPx} px`;
      updatePreview();
    });

    incBtn.addEventListener('click', () => {
      if (expandPx >= 15) return;
      expandPx += 1;
      expandValEl.textContent = `${expandPx} px`;
      updatePreview();
    });

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        this.closeWandPreviewAdjuster();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    this._wandPreviewCleanup = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      activePreviewAbort?.abort();
      reqSeq++;
      window.removeEventListener('keydown', onKeyDown);
      bar.remove();
      this.boxDrawer?.onOverrideModeChange?.(false, null);
    };

    applyBtn.addEventListener('click', async () => {
      if (!currentRes?.found || !Array.isArray(currentRes.polygon) || currentRes.polygon.length < 3) {
        this.showToast('No object selected to apply', 'warning');
        return;
      }
      const ov = {
        id: `ov_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        type,
        polygon: currentRes.polygon,
        bbox: currentRes.bbox,
      };
      this.closeWandPreviewAdjuster();
      recordClientAction('wand_apply', { type });
      if (type === 'building') {
        this.openRoofAnalysisPrompt(ov);
      } else {
        const applied = await this._appendOverrideAndCaptureThumb(ov);
        if (applied !== false) {
          this.showToast(`Applied ${Math.round(currentRes.area_m2 || 0)} m² ${typeLabel.toLowerCase()} override`, 'success');
        }
      }
    });

    cancelBtn.addEventListener('click', () => {
      recordClientAction('wand_cancel', { type });
      this.closeWandPreviewAdjuster();
    });
  }

  closeRoofAnalysisPrompt() {
    this.boxDrawer?.stopRidgeLineDraw?.();
    if (this._roofAnalysisCleanup) {
      this._roofAnalysisCleanup();
      this._roofAnalysisCleanup = null;
    }
    this.boxDrawer?.setOverlapHighlightPolygons?.([]);
  }

  openRoofAnalysisPrompt(ov, ridgeLine = null) {
    this.closeRoofAnalysisPrompt();
    this.closeOverlapMergePrompt();
    if (typeof document === 'undefined' || !document.body || !ov?.polygon) return;

    this.boxDrawer?.setOverlapHighlightPolygons?.([ov.polygon]);
    const abortCtrl = new AbortController();

    const bar = document.createElement('div');
    bar.className = 'glass-panel overlap-merge-bar roof-analysis-bar';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'LiDAR Roof Smoothness Check');
    bar.innerHTML = `
      <div class="roof-analysis-header">
        <span class="roof-verdict-badge is-loading">Checking…</span>
        <span class="roof-analysis-title">LiDAR Roof Check</span>
      </div>
      <div class="roof-analysis-body">
        <div class="roof-analysis-summary">Analyzing 1 m LiDAR surface smoothness and planarity…</div>
      </div>
      <div class="roof-analysis-actions">
        <button type="button" class="btn btn-sm roof-btn-cancel">Cancel</button>
      </div>
    `;
    document.body.appendChild(bar);

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        this.closeRoofAnalysisPrompt();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    this._roofAnalysisCleanup = () => {
      abortCtrl.abort();
      window.removeEventListener('keydown', onKeyDown);
      bar.remove();
    };

    const bindCancel = () => {
      bar.querySelector('.roof-btn-cancel')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeRoofAnalysisPrompt();
      });
    };
    bindCancel();

    const renderResult = (res) => {
      if (abortCtrl.signal.aborted) return;
      const verdict = res?.verdict || 'insufficient_data';
      const badgeMap = {
        likely_roof: { label: 'Likely Roof', cls: 'is-roof' },
        uncertain: { label: 'Uncertain Surface', cls: 'is-uncertain' },
        likely_trees: { label: 'Likely Trees', cls: 'is-trees' },
        insufficient_data: { label: 'Insufficient Data', cls: 'is-neutral' },
      };
      const badgeInfo = badgeMap[verdict] || badgeMap.insufficient_data;
      const modelLabel = res?.model_type === 'gable_auto'
        ? 'Auto Gable'
        : res?.model_type === 'ridge_guided'
          ? 'Ridge-Guided'
          : res?.model_type === 'single_plane'
            ? 'Single Plane'
            : '—';

      const isRoof = verdict === 'likely_roof';
      const isTrees = verdict === 'likely_trees' || verdict === 'insufficient_data';

      bar.classList.remove('verdict-roof', 'verdict-uncertain', 'verdict-trees');
      if (isRoof) bar.classList.add('verdict-roof');
      else if (verdict === 'uncertain') bar.classList.add('verdict-uncertain');
      else if (verdict === 'likely_trees') bar.classList.add('verdict-trees');

      const statsHtml = res?.pixel_count > 0 && res?.model_type !== 'none'
        ? `
          <div class="roof-analysis-stats">
            <div class="roof-stat"><span>RMSE</span><strong>${Number(res.rmse_m).toFixed(2)} m</strong></div>
            <div class="roof-stat"><span>Inliers</span><strong>${Math.round(Number(res.inlier_ratio) * 100)}%</strong></div>
            <div class="roof-stat"><span>Eave / Ridge</span><strong>${Number(res.estimated_eave_m).toFixed(1)} / ${Number(res.estimated_ridge_m).toFixed(1)} m</strong></div>
            <div class="roof-stat"><span>Model</span><strong>${modelLabel}</strong></div>
          </div>
        `
        : '';

      const canDenoise = res?.pixel_count > 0 && res?.model_type !== 'none' && Array.isArray(res?.planes) && res.planes.length > 0;
      const defaultDenoise = isRoof;

      bar.innerHTML = `
        <div class="roof-analysis-header">
          <span class="roof-verdict-badge ${badgeInfo.cls}">${badgeInfo.label}</span>
          <span class="roof-analysis-title">LiDAR Roof Check</span>
        </div>
        <div class="roof-analysis-body">
          <div class="roof-analysis-summary"></div>
          ${statsHtml}
          ${canDenoise ? `
            <label class="roof-denoise-toggle" title="Bake the clean fitted roof plane(s) into shadow simulations instead of raw noisy LiDAR pixels">
              <input type="checkbox" class="roof-denoise-checkbox" ${defaultDenoise ? 'checked' : ''} />
              <span>Use denoised fitted roof planes</span>
            </label>
          ` : ''}
        </div>
        <div class="roof-analysis-actions">
          ${isTrees ? `
            <button type="button" class="btn btn-sm btn-accent roof-btn-simulate">Simulate Building Instead</button>
            <button type="button" class="btn btn-sm roof-btn-convert">Convert Anyway</button>
          ` : `
            <button type="button" class="btn btn-sm ${isRoof ? 'btn-accent' : ''} roof-btn-convert">${isRoof ? 'Convert to Building' : 'Convert Anyway'}</button>
            <button type="button" class="btn btn-sm ${!isRoof ? 'btn-accent' : ''} roof-btn-simulate">Simulate Instead</button>
          `}
          <button type="button" class="btn btn-sm roof-btn-ridge" title="Draw the roof ridge line (2+ points) to re-check per-facet smoothness">${ridgeLine ? 'Redraw Ridge Line' : 'Mark Ridge Line'}</button>
          <button type="button" class="btn btn-sm roof-btn-cancel">Cancel</button>
        </div>
      `;
      bar.querySelector('.roof-analysis-summary').textContent = res?.summary || 'Analysis complete.';

      bar.querySelector('.roof-btn-convert')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const useDenoised = Boolean(bar.querySelector('.roof-denoise-checkbox')?.checked);
        this.closeRoofAnalysisPrompt();
        await this._appendOverrideAndCaptureThumb({
          ...ov,
          type: 'building',
          building: {
            mode: 'from_canopy',
            ...(useDenoised ? { use_denoised_roof: true } : {}),
            ...(ridgeLine && ridgeLine.length >= 2 ? { ridge_line: ridgeLine } : {}),
          },
        });
        this.showToast(
          useDenoised ? 'Converted canopy to denoised building roof' : 'Converted canopy selection to building',
          'success'
        );
      });

      bar.querySelector('.roof-btn-ridge')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!this.boxDrawer || typeof this.boxDrawer.startRidgeLineDraw !== 'function') return;
        bar.innerHTML = `
          <div class="roof-analysis-header">
            <span class="roof-verdict-badge is-uncertain">Draw Ridge</span>
            <span class="roof-analysis-title">Mark Roof Ridge Line</span>
          </div>
          <div class="roof-analysis-body">
            <div class="roof-analysis-summary">Click 2+ points along the roof ridge (extend for L-shaped roofs). Double-click, press Enter, or click Finish when done.</div>
          </div>
          <div class="roof-analysis-actions">
            <button type="button" class="btn btn-sm btn-accent roof-btn-ridge-done" disabled>Finish Ridge (0 pts)</button>
            <button type="button" class="btn btn-sm roof-btn-ridge-back">Cancel</button>
          </div>
        `;
        const doneBtn = bar.querySelector('.roof-btn-ridge-done');
        const handle = this.boxDrawer.startRidgeLineDraw(
          (newRidge) => {
            this.openRoofAnalysisPrompt(ov, newRidge);
          },
          () => {
            renderResult(res);
          },
          (count) => {
            if (doneBtn) {
              doneBtn.disabled = count < 2;
              doneBtn.textContent = count >= 2 ? `Finish Ridge (${count} pts)` : `Finish Ridge (${count}/2)`;
            }
          }
        );
        doneBtn?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          handle?.finish?.();
        });
        bar.querySelector('.roof-btn-ridge-back')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          handle?.cancel?.();
        });
      });

      bar.querySelector('.roof-btn-simulate')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeRoofAnalysisPrompt();
        this.openBuildingBuilderForFootprint({ ...ov, type: 'building' });
      });

      bindCancel();
    };

    analyzeRoof(ov.polygon, { ridgeLine, signal: abortCtrl.signal })
      .then(renderResult)
      .catch((err) => {
        if (err?.name === 'AbortError' || abortCtrl.signal.aborted) return;
        console.error('Roof analysis failed:', err);
        renderResult({
          verdict: 'insufficient_data',
          model_type: 'none',
          summary: `Could not analyze LiDAR roof (${err.message}). You can still convert or simulate.`,
        });
      });
  }

  closeOverlapMergePrompt() {
    if (this._overlapMergeCleanup) {
      this._overlapMergeCleanup();
      this._overlapMergeCleanup = null;
    }
    this.boxDrawer?.setOverlapHighlightPolygons?.([]);
  }

  openOverlapMergePrompt({ count, typeLabel, rings, onJoin }) {
    this.closeOverlapMergePrompt();
    if (typeof document === 'undefined' || !document.body) return;

    this.boxDrawer?.setOverlapHighlightPolygons?.(rings);

    const bar = document.createElement('div');
    bar.className = 'glass-panel overlap-merge-bar';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', `Join overlapping ${typeLabel} areas`);
    bar.innerHTML = `
      <div class="overlap-merge-header">
        <span class="overlap-merge-dot"></span>
        <span>Overlapping ${typeLabel} Areas</span>
      </div>
      <div class="overlap-merge-desc">
        ${count} selected ${typeLabel.toLowerCase()} areas overlap. Would you like to join them into a single shape?
      </div>
      <div class="overlap-merge-actions">
        <button type="button" class="btn btn-sm overlap-merge-cancel">Keep Separate</button>
        <button type="button" class="btn btn-sm btn-accent overlap-merge-confirm">Join Shapes</button>
      </div>
    `;
    document.body.appendChild(bar);

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        this.closeOverlapMergePrompt();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    this._overlapMergeCleanup = () => {
      window.removeEventListener('keydown', onKeyDown);
      bar.remove();
    };

    bar.querySelector('.overlap-merge-confirm').addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeOverlapMergePrompt();
      onJoin();
    });

    bar.querySelector('.overlap-merge-cancel').addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeOverlapMergePrompt();
    });
  }

  _checkAndPromptOverrideOverlap(targetIndex) {
    const group = findOverlappingOverrideGroup(this.currentOverrides, targetIndex);
    if (!group) return;

    const typeLabel = group.type === 'to_geology'
      ? 'Geology'
      : group.type === 'already_cleared'
        ? 'Already Cleared'
        : group.type === 'building'
          ? 'Building'
          : 'Removed Canopy';

    this.openOverlapMergePrompt({
      count: group.indices.length,
      typeLabel,
      rings: group.rings,
      onJoin: async () => {
        const { overrides: mergedList, mergedOverride } = joinOverridesAtIndices(
          this.currentOverrides,
          group.indices
        );
        if (!mergedOverride) return;
        this.currentOverrides = mergedList;
        this.boxDrawer?.setShadeOverrides?.(this.currentOverrides);
        this.renderOverrideList();
        this.refreshModificationState();
        this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
        this.newProfileWizard?.refresh?.();
        this.showToast(`Joined ${group.indices.length} ${typeLabel.toLowerCase()} areas into one shape`, 'success');

        const thumb = await captureShapeThumbnail(mergedOverride.bbox, mergedOverride.polygon, 100);
        if (thumb) {
          const target = this.currentOverrides.find((item) => item.id === mergedOverride.id);
          if (target) {
            target.thumbnail = thumb;
            this.renderOverrideList();
            this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
          }
        }
      }
    });
  }

  _checkAndPromptPanelOverlap(targetIndex) {
    const selection = this.boxDrawer?.getSelection?.();
    const polys = Array.isArray(selection?.polygons) ? selection.polygons : [];
    if (polys.length < 2) return;

    const group = findOverlappingPanelGroup(polys, targetIndex);
    if (!group) return;

    this.openOverlapMergePrompt({
      count: group.indices.length,
      typeLabel: 'Panel',
      rings: group.rings,
      onJoin: () => {
        const latestSel = this.boxDrawer?.getSelection?.();
        const latestPolys = Array.isArray(latestSel?.polygons) ? latestSel.polygons : [];
        const { polygons: mergedPolys, mergedPolygon } = joinPanelPolygonsAtIndices(
          latestPolys,
          group.indices
        );
        if (!mergedPolygon) return;
        this.boxDrawer.setSelection({
          polygons: mergedPolys,
          polygon: mergedPolys[0] || null,
          contextBbox: latestSel?.contextBbox || null,
          contextPolygon: latestSel?.contextPolygon || null,
          shapeType: 'polygon'
        });
        this.renderOverrideList();
        this.refreshModificationState();
        this.newProfileWizard?.refresh?.();
        this.showToast(`Joined ${group.indices.length} panel areas into one shape`, 'success');
      }
    });
  }

  resetVisualVisibility() {
    this.hiddenPanelIndices = new Set();
    this.hiddenBuildingIds = new Set();
    this.buildingEditOpacity = 1.0;
    this._syncVisualVisibility();
  }

  _syncVisualVisibility() {
    const selection = this.boxDrawer?.getSelection?.();
    const panelPolys = Array.isArray(selection?.polygons) ? selection.polygons : [];
    const prunedPanels = new Set();
    const hiddenPanelPolygons = [];
    for (const idx of this.hiddenPanelIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < panelPolys.length) {
        prunedPanels.add(idx);
        hiddenPanelPolygons.push(panelPolys[idx]);
      }
    }
    this.hiddenPanelIndices = prunedPanels;

    const validBuildingIds = new Set(
      (this.currentOverrides || []).filter((ov) => ov && ov.type === 'building').map((ov) => ov.id)
    );
    const prunedBuildings = new Set();
    for (const id of this.hiddenBuildingIds) {
      if (validBuildingIds.has(id)) {
        prunedBuildings.add(id);
      }
    }
    this.hiddenBuildingIds = prunedBuildings;

    this.boxDrawer?.setHiddenPanelIndices?.(this.hiddenPanelIndices);
    this.boxDrawer?.setHiddenOverrideIds?.(this.hiddenBuildingIds);
    this.building3DLayer?.setHiddenBuildingIds?.(this.hiddenBuildingIds);
    this.onVisualVisibilityChange({
      hiddenPanelIndices: new Set(this.hiddenPanelIndices),
      hiddenPanelPolygons,
      hiddenBuildingIds: new Set(this.hiddenBuildingIds)
    });
  }

  togglePanelVisibility(index) {
    if (this.hiddenPanelIndices.has(index)) {
      this.hiddenPanelIndices.delete(index);
    } else {
      this.hiddenPanelIndices.add(index);
    }
    this._syncVisualVisibility();
    this.renderOverrideList();
  }

  toggleBuildingVisibility(overrideId) {
    if (this.hiddenBuildingIds.has(overrideId)) {
      this.hiddenBuildingIds.delete(overrideId);
    } else {
      this.hiddenBuildingIds.add(overrideId);
    }
    this._syncVisualVisibility();
    this.renderOverrideList();
  }

  deleteOverride(overrideId) {
    this.closeOverlapMergePrompt();
    recordClientAction('override_delete');
    this.boxDrawer?.setHoveredOverrideId?.(null);
    this.hiddenBuildingIds.delete(overrideId);
    this.currentOverrides = this.currentOverrides.filter((ov) => ov.id !== overrideId);
    this.boxDrawer?.setShadeOverrides?.(this.currentOverrides);
    this._syncVisualVisibility();
    this.renderOverrideList();
    this.refreshModificationState();
    this.onOverridesChange(this.cloneOverrides(this.currentOverrides));
    this.newProfileWizard?.refresh?.();
  }

  deletePanelArea(index) {
    this.closeOverlapMergePrompt();
    recordClientAction('panel_area_delete');
    const selection = this.boxDrawer?.getSelection?.();
    const polys = selection?.polygons || [];
    if (polys.length <= 1) {
      this.isBlankEditSession = true;
    }
    const nextHidden = new Set();
    for (const idx of this.hiddenPanelIndices) {
      if (idx < index) nextHidden.add(idx);
      else if (idx > index) nextHidden.add(idx - 1);
    }
    this.hiddenPanelIndices = nextHidden;
    this.boxDrawer?.removePolygonAt?.(index);
    this._syncVisualVisibility();
    this.renderOverrideList();
    this.refreshModificationState();
    this.newProfileWizard?.refresh?.();
  }

  setEditSubView(subView) {
    const valid =
      subView === 'shadow_border' ||
      subView === 'panels' ||
      subView === 'to_geology' ||
      subView === 'building' ||
      subView === 'already_cleared' ||
      subView === 'remove_canopy';
    const next = valid ? subView : null;
    if (this.editSubView !== next) {
      this.closeWandPreviewAdjuster();
      this.closeOverlapMergePrompt();
      this.closeRoofAnalysisPrompt();
      this.buildingBuilder?.close?.(true);
      if (this.boxDrawer?.isMoveMode) {
        this.boxDrawer.stopMoveMode();
      }
      if (this.boxDrawer?.isDrawingActive) {
        this.boxDrawer.cancelDrawing({ preserveHistory: false });
      }
      this._clearOverrideButtonStates();
      this._selectedHighlightKey = null;
      this.boxDrawer?.setEditingOverrideId?.(null);
      this.boxDrawer?.setHoveredOverrideId?.(null);
      this.boxDrawer?.setHoveredPanelIndex?.(null);
      this.boxDrawer?.setHoveredSelectionType?.(null);
    }

    this.editSubView = next;

    if (this.editHubEl) {
      this.editHubEl.style.display = next ? 'none' : 'flex';
    }
    if (this.editSubscreenEl) {
      this.editSubscreenEl.style.display = next ? 'flex' : 'none';
    }

    const titles = {
      shadow_border: 'Shadow Border',
      panels: 'Panel Areas',
      to_geology: 'Mark Geology',
      building: 'Add Buildings',
      already_cleared: 'Already Cleared',
      remove_canopy: 'Remove Canopy'
    };
    if (this.editSubscreenTitleEl) {
      this.editSubscreenTitleEl.textContent = next ? (titles[next] || '') : '';
    }

    (this.editSubscreenActions || []).forEach((el) => {
      el.style.display = el.getAttribute('data-for') === next ? 'flex' : 'none';
    });

    const visibleOverrideType = (
      next === 'to_geology' ||
      next === 'building' ||
      next === 'already_cleared' ||
      next === 'remove_canopy'
    )
      ? next
      : null;
    this.boxDrawer?.setVisibleOverrideType?.(visibleOverrideType);
    this.onSetRoadOverlayVisible(next === 'remove_canopy');
    if (next === 'building') {
      this.building3DLayer?.setOpacity?.(this.buildingEditOpacity);
    } else {
      this.building3DLayer?.setOpacity?.(1.0);
    }

    this.renderOverrideList();
  }

  _getPanelAreaListItems() {
    const selection = this.boxDrawer?.getSelection?.();
    const panelPolys = Array.isArray(selection?.polygons) ? selection.polygons : [];
    if (!this._panelAreaThumbs) this._panelAreaThumbs = new Map();
    return panelPolys.map((poly, pIdx) => {
      const title = panelPolys.length > 1 ? `Panels ${pIdx + 1}` : 'Panels';
      const polyKey = JSON.stringify(normalizePolygon(poly));
      const thumbUrl = this._panelAreaThumbs.get(polyKey) || null;
      if (!thumbUrl) {
        this._ensurePanelAreaThumb(poly, polyKey);
      }
      const dims = computePolygonDimensions(poly);
      return {
        index: pIdx,
        title,
        thumbnail: thumbUrl,
        areaM2: dims?.areaM2 || 0
      };
    });
  }

  _getOverrideListItemsByType(type) {
    const labelMap = {
      to_geology: 'Geology',
      already_cleared: 'Already Cleared',
      remove_canopy: 'Removed'
    };
    return (this.currentOverrides || [])
      .filter((ov) => ov && ov.type === type)
      .map((ov) => {
        let areaM2 = 0;
        if (Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
          areaM2 = computePolygonDimensions(ov.polygon)?.areaM2 || 0;
        } else if (Number.isFinite(ov.radius_m) && ov.radius_m > 0) {
          areaM2 = Math.PI * ov.radius_m * ov.radius_m;
        }
        let subtitle = '';
        let label = labelMap[ov.type] || ov.label || 'Area';
        if (ov.type === 'building') {
          label = formatBuildingSummary(ov.building);
          if (ov.building?.mode === 'simulated' && Array.isArray(ov.polygon)) {
            const m = computeBuildingMetrics(ov.polygon, ov.building);
            subtitle = `${m.peakHeightM.toFixed(1)} m peak`;
          }
        }
        return {
          id: ov.id,
          type: ov.type,
          label,
          subtitle,
          isSimulatedBuilding: Boolean(ov.type === 'building' && ov.building?.mode === 'simulated'),
          thumbnail: ov.thumbnail || null,
          areaM2
        };
      });
  }

  _updateEditHubBadges(panelCount) {
    if (!this.element) return;
    const sel = this.boxDrawer?.getSelection?.();
    const hasContext = Boolean(sel?.contextPolygon || sel?.contextBbox);
    const counts = {
      shadow_border: hasContext ? 1 : 0,
      panels: panelCount,
      to_geology: (this.currentOverrides || []).filter((ov) => ov?.type === 'to_geology').length,
      building: (this.currentOverrides || []).filter((ov) => ov?.type === 'building').length,
      already_cleared: (this.currentOverrides || []).filter((ov) => ov?.type === 'already_cleared').length,
      remove_canopy: (this.currentOverrides || []).filter((ov) => ov?.type === 'remove_canopy').length
    };
    Object.entries(counts).forEach(([key, count]) => {
      const badge = this.element.querySelector(`[data-edit-badge="${key}"]`);
      if (badge) {
        badge.textContent = key === 'shadow_border' ? '✓' : String(count);
        badge.style.display = count > 0 ? 'inline-flex' : 'none';
      }
    });
  }

  _ensurePanelAreaThumb(poly, polyKey) {
    try {
      if (!this._panelAreaThumbs) this._panelAreaThumbs = new Map();
      if (!this._panelAreaThumbsPending) this._panelAreaThumbsPending = new Set();
      if (this._panelAreaThumbs.has(polyKey) || this._panelAreaThumbsPending.has(polyKey)) return;
      const dims = computePolygonDimensions(poly);
      if (!dims || !dims.bbox) return;
      this._panelAreaThumbsPending.add(polyKey);
      Promise.resolve(captureShapeThumbnail(dims.bbox, poly, 100))
        .then((thumb) => {
          this._panelAreaThumbsPending.delete(polyKey);
          if (thumb) {
            this._panelAreaThumbs.set(polyKey, thumb);
            this.renderOverrideList();
            this.newProfileWizard?.refresh?.();
          }
        })
        .catch(() => {
          this._panelAreaThumbsPending.delete(polyKey);
        });
    } catch (_) {
      this._panelAreaThumbsPending?.delete?.(polyKey);
    }
  }

  renderOverrideList() {
    const selection = this.boxDrawer?.getSelection?.();
    const panelPolys = Array.isArray(selection?.polygons) ? selection.polygons : [];
    this._updateEditHubBadges(panelPolys.length);

    if (!this.overrideList) return;
    this.overrideList.innerHTML = '';

    if (!this.editSubView) {
      this.overrideList.style.display = 'none';
      return;
    }

    this.overrideList.style.display = 'flex';
    if (!this._panelAreaThumbs) this._panelAreaThumbs = new Map();

    if (this.editSubView === 'shadow_border') {
      const sel = this.boxDrawer?.getSelection?.();
      const ctxPoly = sel?.contextPolygon || null;
      const ctxBbox = sel?.contextBbox || null;
      if (!ctxPoly && !ctxBbox) {
        const empty = document.createElement('div');
        empty.className = 'subscreen-empty';
        empty.textContent = 'No shadow border set.';
        this.overrideList.appendChild(empty);
        return;
      }

      const ring = ctxPoly || (ctxBbox ? [
        [ctxBbox[0], ctxBbox[1]],
        [ctxBbox[2], ctxBbox[1]],
        [ctxBbox[2], ctxBbox[3]],
        [ctxBbox[0], ctxBbox[3]],
        [ctxBbox[0], ctxBbox[1]]
      ] : null);
      const areaM2 = ring ? (computePolygonDimensions(ring)?.areaM2 || 0) : 0;

      const item = document.createElement('div');
      item.className = 'override-item shadow-border-item';
      item.innerHTML = `
        <button class="btn btn-sm btn-square-icon btn-delete-override" title="Remove shadow border">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
          </svg>
        </button>
        <div class="override-item-title">
          <span class="override-item-name">Shadow Border</span>
          ${areaM2 > 0 ? `<span class="subscreen-item-area">${Math.round(areaM2).toLocaleString('en-US')} m²</span>` : ''}
        </div>
      `;
      this.overrideList.appendChild(item);

      item.querySelector('.btn-delete-override').addEventListener('click', (e) => {
        e.stopPropagation();
        const currentPanels = this._getPanelAreaListItems();
        if (currentPanels.length === 0) {
          this.isBlankEditSession = true;
          this.boxDrawer?.clearContext?.(true);
          this.refreshModificationState();
          this.renderOverrideList();
          this.showToast('Removed shadow border', 'info');
          return;
        }
        // Removing the shadow border requires removing existing solar panels too
        const existingConfirm = this.overrideList.querySelector('.shadow-border-remove-confirm');
        if (existingConfirm) return;
        const confirmBox = document.createElement('div');
        confirmBox.className = 'shadow-border-remove-confirm';
        confirmBox.innerHTML = `
          <div class="shadow-border-confirm-text">Removing the shadow border will also remove ${currentPanels.length} solar panel area${currentPanels.length > 1 ? 's' : ''}.</div>
          <div class="shadow-border-confirm-actions">
            <button type="button" class="btn btn-sm btn-accent btn-confirm-remove-border-panels">Remove Border &amp; Panels</button>
            <button type="button" class="btn btn-sm btn-cancel-remove-border">Cancel</button>
          </div>
        `;
        confirmBox.querySelector('.btn-confirm-remove-border-panels').addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.isBlankEditSession = true;
          this.boxDrawer?.clearContext?.(false);
          this.boxDrawer?.clearBox?.();
          this.boxDrawer?.notifySelection?.();
          this.refreshModificationState();
          this.renderOverrideList();
          this.showToast('Removed shadow border and solar panels', 'info');
        });
        confirmBox.querySelector('.btn-cancel-remove-border').addEventListener('click', (ev) => {
          ev.stopPropagation();
          confirmBox.remove();
        });
        this.overrideList.appendChild(confirmBox);
      });
      return;
    }

    if (this.editSubView === 'panels') {
      if (panelPolys.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'subscreen-empty';
        empty.textContent = 'No panel areas placed yet.';
        this.overrideList.appendChild(empty);
        return;
      }

      panelPolys.forEach((poly, pIdx) => {
        const item = document.createElement('div');
        const highlightKey = `panel:${pIdx}`;
        const isSelected = this._selectedHighlightKey === highlightKey;
        const isHidden = this.hiddenPanelIndices.has(pIdx);
        item.className = `override-item panel-area-item${isSelected ? ' is-selected-highlight' : ''}${isHidden ? ' is-visual-hidden' : ''}`;
        const title = panelPolys.length > 1 ? `Panels ${pIdx + 1}` : 'Panels';
        const polyKey = JSON.stringify(normalizePolygon(poly));
        const thumbUrl = this._panelAreaThumbs.get(polyKey) || null;
        if (!thumbUrl) {
          this._ensurePanelAreaThumb(poly, polyKey);
        }
        const areaM2 = computePolygonDimensions(poly)?.areaM2 || 0;
        const mountMode = detectDeploymentModeForPolygons([poly], this.currentOverrides);
        const mountBadge = mountMode === 'rooftop'
          ? '<span class="panel-mount-badge is-rooftop">Rooftop</span>'
          : '<span class="panel-mount-badge is-ground">Ground-Mount</span>';
        const eyeIcon = isHidden
          ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`
          : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;

        item.innerHTML = `
          <button class="btn btn-sm btn-square-icon btn-delete-override" title="Remove panel area">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
          </button>
          <button class="btn btn-sm btn-square-icon btn-toggle-visibility${isHidden ? ' is-hidden-active' : ''}" title="${isHidden ? 'Show panel area on map' : 'Hide panel area on map (calculations unchanged)'}" aria-pressed="${isHidden ? 'true' : 'false'}">
            ${eyeIcon}
          </button>
          <div class="override-item-title">
            <span class="override-item-name"></span>
            <span class="subscreen-item-meta">
              ${mountBadge}
              ${areaM2 > 0 ? `<span class="subscreen-item-area">${Math.round(areaM2).toLocaleString('en-US')} m²${isHidden ? ' · Hidden' : ''}</span>` : (isHidden ? '<span class="subscreen-item-area">Hidden</span>' : '')}
              <span class="mobile-tap-locate-hint">${isSelected ? 'Highlighted' : 'Tap to locate'}</span>
            </span>
          </div>
          <div class="view-item-thumb"></div>
        `;

        item.querySelector('.override-item-name').textContent = title;
        const thumbEl = item.querySelector('.view-item-thumb');
        if (thumbUrl) {
          const img = document.createElement('img');
          img.src = thumbUrl;
          img.alt = title;
          thumbEl.appendChild(img);
        } else {
          thumbEl.classList.add('is-placeholder');
        }

        item.addEventListener('mouseenter', () => {
          this.boxDrawer?.setHoveredPanelIndex?.(pIdx);
        });
        item.addEventListener('mouseleave', () => {
          if (this._selectedHighlightKey && this._selectedHighlightKey.startsWith('panel:')) {
            const selIdx = parseInt(this._selectedHighlightKey.slice(6), 10);
            this.boxDrawer?.setHoveredPanelIndex?.(Number.isFinite(selIdx) ? selIdx : null);
          } else {
            this.boxDrawer?.setHoveredPanelIndex?.(null);
          }
        });
        item.addEventListener('click', (e) => {
          if (e.target.closest('.btn-delete-override') || e.target.closest('.btn-toggle-visibility')) return;
          e.stopPropagation();
          this._selectedHighlightKey = isSelected ? null : highlightKey;
          this.boxDrawer?.setHoveredPanelIndex?.(this._selectedHighlightKey ? pIdx : null);
          this.renderOverrideList();
        });

        item.querySelector('.btn-toggle-visibility').addEventListener('click', (e) => {
          e.stopPropagation();
          this.togglePanelVisibility(pIdx);
        });

        item.querySelector('.btn-delete-override').addEventListener('click', (e) => {
          e.stopPropagation();
          this._selectedHighlightKey = null;
          this.boxDrawer?.setHoveredPanelIndex?.(null);
          this.deletePanelArea(pIdx);
        });

        this.overrideList.appendChild(item);
      });
      return;
    }

    const matchingOverrides = (this.currentOverrides || []).filter((ov) => ov && ov.type === this.editSubView);
    if (matchingOverrides.length === 0) {
      this.boxDrawer?.setHoveredOverrideId?.(null);
      const empty = document.createElement('div');
      empty.className = 'subscreen-empty';
      empty.textContent = 'No areas selected yet.';
      this.overrideList.appendChild(empty);
      return;
    }

    matchingOverrides.forEach((ov, idx) => {
      const item = document.createElement('div');
      const highlightKey = `ov:${ov.id}`;
      const isSelected = this._selectedHighlightKey === highlightKey;
      const isBuilding = ov.type === 'building';
      const isHidden = isBuilding && this.hiddenBuildingIds.has(ov.id);
      item.className = `override-item${isSelected ? ' is-selected-highlight' : ''}${isHidden ? ' is-visual-hidden' : ''}`;

      const baseTitle = ov.type === 'to_geology'
        ? 'Geology'
        : ov.type === 'already_cleared'
          ? 'Already Cleared'
          : ov.type === 'building'
            ? formatBuildingSummary(ov.building)
            : 'Removed';
      const title = ov.type === 'building'
        ? baseTitle
        : (matchingOverrides.length > 1 ? `${baseTitle} ${idx + 1}` : baseTitle);
      const areaM2 = Array.isArray(ov.polygon) && ov.polygon.length >= 3
        ? (computePolygonDimensions(ov.polygon)?.areaM2 || 0)
        : (Number.isFinite(ov.radius_m) ? Math.PI * ov.radius_m * ov.radius_m : 0);
      const isSimBuilding = ov.type === 'building' && (ov.building?.mode === 'simulated' || ov.building?.mode === 'custom_mesh');
      let peakStr = '';
      if (ov.type === 'building' && ov.building?.mode === 'custom_mesh') {
        const verts = transformCustomRoofVertices(ov.building);
        const pk = verts.reduce((m, v) => Math.max(m, v[2]), 0);
        if (pk > 0) peakStr = ` · ${pk.toFixed(1)} m`;
      } else if (isSimBuilding && Array.isArray(ov.polygon)) {
        peakStr = ` · ${computeBuildingMetrics(ov.polygon, ov.building).peakHeightM.toFixed(1)} m`;
      }
      const eyeIcon = isHidden
        ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`
        : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;

      item.innerHTML = `
        <button class="btn btn-sm btn-square-icon btn-delete-override" title="Remove modification">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
          </svg>
        </button>
        ${isBuilding ? `
          <button class="btn btn-sm btn-square-icon btn-toggle-visibility${isHidden ? ' is-hidden-active' : ''}" title="${isHidden ? 'Show building on map' : 'Hide building on map (calculations unchanged)'}" aria-pressed="${isHidden ? 'true' : 'false'}">
            ${eyeIcon}
          </button>
        ` : ''}
        ${isSimBuilding ? `
          <button class="btn btn-sm btn-square-icon btn-edit-building-3d" title="Edit 3D building shape">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M12 20h9"></path>
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
            </svg>
          </button>
        ` : ''}
        <div class="override-item-title">
          <span class="override-item-name"></span>
          <span class="subscreen-item-meta">
            ${areaM2 > 0 ? `<span class="subscreen-item-area">${Math.round(areaM2).toLocaleString('en-US')} m²${peakStr}${isHidden ? ' · Hidden' : ''}</span>` : (isHidden ? '<span class="subscreen-item-area">Hidden</span>' : '')}
            <span class="mobile-tap-locate-hint">${isSelected ? ((ov.type === 'remove_canopy' || ov.type === 'already_cleared') ? 'Editing shape' : 'Highlighted') : ((ov.type === 'remove_canopy' || ov.type === 'already_cleared') ? 'Tap to edit' : 'Tap to locate')}</span>
          </span>
        </div>
        <div class="view-item-thumb"></div>
      `;

      item.querySelector('.override-item-name').textContent = title;
      const toggleVisBtn = item.querySelector('.btn-toggle-visibility');
      if (toggleVisBtn) {
        toggleVisBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleBuildingVisibility(ov.id);
        });
      }
      const editBtn = item.querySelector('.btn-edit-building-3d');
      if (editBtn) {
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.editSimulatedBuilding(ov.id);
        });
      }

      const thumbEl = item.querySelector('.view-item-thumb');
      if (ov.thumbnail) {
        const img = document.createElement('img');
        img.src = ov.thumbnail;
        img.alt = title;
        thumbEl.appendChild(img);
      } else {
        thumbEl.classList.add('is-placeholder');
      }

      item.addEventListener('mouseenter', () => {
        this.boxDrawer?.setHoveredOverrideId?.(ov.id);
      });
      item.addEventListener('mouseleave', () => {
        if (this._selectedHighlightKey && this._selectedHighlightKey.startsWith('ov:')) {
          this.boxDrawer?.setHoveredOverrideId?.(this._selectedHighlightKey.slice(3));
        } else {
          this.boxDrawer?.setHoveredOverrideId?.(null);
        }
      });
      item.addEventListener('click', (e) => {
        if (e.target.closest('.btn-delete-override') || e.target.closest('.btn-edit-building-3d') || e.target.closest('.btn-toggle-visibility')) return;
        e.stopPropagation();
        this._selectedHighlightKey = isSelected ? null : highlightKey;
        const nextId = this._selectedHighlightKey ? ov.id : null;
        this.boxDrawer?.setHoveredOverrideId?.(nextId);
        if ((ov.type === 'remove_canopy' || ov.type === 'already_cleared') && Array.isArray(ov.polygon) && ov.polygon.length >= 3) {
          this.boxDrawer?.setEditingOverrideId?.(nextId);
        } else {
          this.boxDrawer?.setEditingOverrideId?.(null);
        }
        this.renderOverrideList();
      });

      item.querySelector('.btn-delete-override').addEventListener('click', (e) => {
        e.stopPropagation();
        if (this._selectedHighlightKey === highlightKey) {
          this._selectedHighlightKey = null;
          this.boxDrawer?.setEditingOverrideId?.(null);
          this.boxDrawer?.setHoveredOverrideId?.(null);
        }
        this.deleteOverride(ov.id);
      });

      this.overrideList.appendChild(item);
    });
  }

  deleteView(id) {
    recordClientAction('shape_delete');
    const deleted = this.savedViews.find(v => v.id === id);
    this.savedViews = this.savedViews.filter(v => v.id !== id);
    if (this.activeViewId === id) {
      this.setActiveViewId(null);
      this.loadedShapeSnapshot = null;
      this.loadedViewSnapshot = null;
      this.refreshModificationState();
    }
    this.saveToStorage(this.savedViews);
    void deleteEmailProfile(id).catch(() => {});
    this.renderSavedList();
    if (deleted) {
      this.showToast(`Removed saved shape "${deleted.name}"`, 'info');
    }
  }
}
