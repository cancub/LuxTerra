/**
 * stateStorage.js
 * Persistent state management for LuxTerra application.
 * Synchronizes camera orientation (center, zoom, pitch, bearing), base layer (osm/esri),
 * active selection (rectangle/oblong coordinates & shapeType), and date to localStorage.
 */

import { logTelemetryEvent } from './telemetry.js';
import { computePolygonDimensions } from './geometry.js';
import {
  mergeOverlappingOverrides,
  mergeOverlappingPanelPolygons
} from './polygonMerge.js';

export const APP_STATE_STORAGE_KEY = 'luxterra_app_state';

export const QUEBEC_CENTER = [-71.208, 46.813];
export const DEFAULT_ZOOM = 6;
export const DEFAULT_TIMEZONE = 'America/Toronto';

export const DEFAULT_APP_STATE = Object.freeze({
  version: 1,
  map: Object.freeze({
    center: Object.freeze([...QUEBEC_CENTER]),
    zoom: DEFAULT_ZOOM,
    pitch: 0,
    bearing: 0
  }),
  layer: 'osm', // 'osm' | 'esri'
  selection: null, // { bbox: [minLon, minLat, maxLon, maxLat], polygon: [[lon, lat], ...], shapeType: 'rectangle'|'polygon' }
  shadeOverrides: Object.freeze([]),
  date: '2026-06-21',
  cloudCover: 0.0
});

/**
 * Safely access localStorage in browser or fallback to null in non-browser/restricted environments.
 */
function getStorage(customStorage) {
  if (customStorage) return customStorage;
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  return null;
}

/**
 * Validate map camera center coordinates [lon, lat]
 */
export function isValidCenter(center) {
  return (
    Array.isArray(center) &&
    center.length === 2 &&
    typeof center[0] === 'number' &&
    typeof center[1] === 'number' &&
    Number.isFinite(center[0]) &&
    Number.isFinite(center[1]) &&
    center[0] >= -180 &&
    center[0] <= 180 &&
    center[1] >= -90 &&
    center[1] <= 90
  );
}

/**
 * Validate zoom level
 */
export function isValidZoom(zoom) {
  return typeof zoom === 'number' && Number.isFinite(zoom) && zoom >= 0 && zoom <= 24;
}

/**
 * Validate pitch angle
 */
export function isValidPitch(pitch) {
  return typeof pitch === 'number' && Number.isFinite(pitch) && pitch >= 0 && pitch <= 85;
}

/**
 * Validate bearing angle
 */
export function isValidBearing(bearing) {
  return typeof bearing === 'number' && Number.isFinite(bearing) && bearing >= -180 && bearing <= 180;
}

/**
 * Validate base layer identifier
 */
export function isValidLayer(layer) {
  return layer === 'osm' || layer === 'esri';
}

/**
 * Validate date string (YYYY-MM-DD)
 */
export function isValidDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
}

/**
 * Validate bounding box [minLon, minLat, maxLon, maxLat]
 */
export function isValidBbox(bbox) {
  return (
    Array.isArray(bbox) &&
    bbox.length === 4 &&
    bbox.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    bbox[0] < bbox[2] &&
    bbox[1] < bbox[3] &&
    bbox[0] >= -180 &&
    bbox[2] <= 180 &&
    bbox[1] >= -90 &&
    bbox[3] <= 90
  );
}

/**
 * Validate polygon coordinate ring
 */
export function isValidPolygon(polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  return polygon.every(
    (pt) =>
      Array.isArray(pt) &&
      pt.length >= 2 &&
      typeof pt[0] === 'number' &&
      typeof pt[1] === 'number' &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1]) &&
      pt[0] >= -180 &&
      pt[0] <= 180 &&
      pt[1] >= -90 &&
      pt[1] <= 90
  );
}

/**
 * Validate and sanitize selection object
 */
export function validateSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;

  const validBbox = isValidBbox(selection.bbox) ? [...selection.bbox] : null;
  const validPolygon = isValidPolygon(selection.polygon)
    ? selection.polygon.map((p) => [p[0], p[1]])
    : null;
  const validPolygons = Array.isArray(selection.polygons)
    ? selection.polygons
        .filter((poly) => isValidPolygon(poly))
        .map((poly) => poly.map((p) => [p[0], p[1]]))
    : null;
  const validContextBbox = isValidBbox(selection.contextBbox) ? [...selection.contextBbox] : null;
  const validContextPolygon = isValidPolygon(selection.contextPolygon)
    ? selection.contextPolygon.map((p) => [p[0], p[1]])
    : null;

  if (!validBbox && !validPolygon && (!validPolygons || validPolygons.length === 0)) return null;

  return {
    bbox: validBbox,
    polygon: validPolygon || (validPolygons && validPolygons[0]) || null,
    polygons: validPolygons && validPolygons.length > 0 ? validPolygons : (validPolygon ? [validPolygon] : null),
    contextBbox: validContextBbox,
    contextPolygon: validContextPolygon,
    shapeType: 'polygon'
  };
}

/**
 * Validate and sanitize map camera object
 */
export function validateMapState(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') {
    return { ...DEFAULT_APP_STATE.map, center: [...DEFAULT_APP_STATE.map.center] };
  }

  const center = isValidCenter(mapObj.center)
    ? [Number(mapObj.center[0].toFixed(6)), Number(mapObj.center[1].toFixed(6))]
    : [...DEFAULT_APP_STATE.map.center];

  const zoom = isValidZoom(mapObj.zoom)
    ? Number(mapObj.zoom.toFixed(2))
    : DEFAULT_APP_STATE.map.zoom;

  const pitch = isValidPitch(mapObj.pitch)
    ? Number(mapObj.pitch.toFixed(1))
    : DEFAULT_APP_STATE.map.pitch;

  const bearing = isValidBearing(mapObj.bearing)
    ? Number(mapObj.bearing.toFixed(1))
    : DEFAULT_APP_STATE.map.bearing;

  return { center, zoom, pitch, bearing };
}

function defaultAppStateCopy() {
  return {
    version: DEFAULT_APP_STATE.version,
    map: { ...DEFAULT_APP_STATE.map, center: [...DEFAULT_APP_STATE.map.center] },
    layer: DEFAULT_APP_STATE.layer,
    satelliteLabels: DEFAULT_APP_STATE.satelliteLabels,
    selection: null,
    shadeOverrides: [],
    date: DEFAULT_APP_STATE.date,
    cloudCover: DEFAULT_APP_STATE.cloudCover
  };
}

const VALID_ROOF_TYPES = new Set(['flat', 'shed', 'gable', 'hip', 'gambrel', 'a_frame']);

function validateBuildingSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  if (spec.mode === 'custom_mesh' && Array.isArray(spec.mesh_vertices) && spec.mesh_vertices.length >= 3) {
    const mesh_vertices = spec.mesh_vertices
      .filter((v) => Array.isArray(v) && v.length >= 3 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1])) && Number.isFinite(Number(v[2])))
      .slice(0, 2000)
      .map((v) => [Number(v[0]), Number(v[1]), Number(v[2])]);
    if (mesh_vertices.length < 3) return null;
    const mesh_faces = Array.isArray(spec.mesh_faces)
      ? spec.mesh_faces
          .filter((f) => Array.isArray(f) && f.length >= 3 && f.every((i) => Number.isInteger(Number(i)) && Number(i) >= 0 && Number(i) < mesh_vertices.length))
          .slice(0, 4000)
          .map((f) => [Number(f[0]), Number(f[1]), Number(f[2])])
      : [];
    const mesh_hull_indices = Array.isArray(spec.mesh_hull_indices)
      ? spec.mesh_hull_indices
          .map((i) => Number(i))
          .filter((i) => Number.isInteger(i) && i >= 0 && i < mesh_vertices.length)
          .slice(0, 500)
      : [];
    const anchor_lng_lat = Array.isArray(spec.anchor_lng_lat) && spec.anchor_lng_lat.length >= 2 &&
      Number.isFinite(Number(spec.anchor_lng_lat[0])) && Number.isFinite(Number(spec.anchor_lng_lat[1]))
      ? [Number(spec.anchor_lng_lat[0]), Number(spec.anchor_lng_lat[1])]
      : null;
    const rotation_deg = Number.isFinite(Number(spec.rotation_deg))
      ? ((Number(spec.rotation_deg) % 360) + 360) % 360
      : 0;
    const scale = Number.isFinite(Number(spec.scale))
      ? Math.min(10, Math.max(0.1, Number(spec.scale)))
      : 1;
    const scale_z = spec.scale_z !== false;
    const eave_offset_m = Number.isFinite(Number(spec.eave_offset_m))
      ? Math.min(30, Math.max(-20, Number(spec.eave_offset_m)))
      : 0;
    const eave_height_m = Number.isFinite(Number(spec.eave_height_m))
      ? Math.min(35, Math.max(1, Number(spec.eave_height_m)))
      : 6;
    return {
      mode: 'custom_mesh',
      ...(typeof spec.name === 'string' && spec.name.trim() ? { name: spec.name.trim().slice(0, 120) } : {}),
      mesh_vertices,
      mesh_faces,
      mesh_hull_indices,
      ...(anchor_lng_lat ? { anchor_lng_lat } : {}),
      rotation_deg,
      scale,
      scale_z,
      eave_offset_m,
      eave_height_m,
    };
  }
  const mode = spec.mode === 'from_canopy' ? 'from_canopy' : 'simulated';
  const storeys = Number.isFinite(Number(spec.storeys))
    ? Math.min(10, Math.max(0.5, Number(spec.storeys)))
    : 2;
  const eave_height_m = Number.isFinite(Number(spec.eave_height_m))
    ? Math.min(35, Math.max(1, Number(spec.eave_height_m)))
    : 6;
  const roof_type = VALID_ROOF_TYPES.has(spec.roof_type) ? spec.roof_type : 'gable';
  const roof_pitch_deg = Number.isFinite(Number(spec.roof_pitch_deg))
    ? Math.min(65, Math.max(0, Number(spec.roof_pitch_deg)))
    : 30;
  const ridge_azimuth_deg = Number.isFinite(Number(spec.ridge_azimuth_deg))
    ? ((Number(spec.ridge_azimuth_deg) % 360) + 360) % 360
    : 0;
  const ridge_line = Array.isArray(spec.ridge_line)
    ? spec.ridge_line
        .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])))
        .slice(0, 20)
        .map((pt) => [Number(pt[0]), Number(pt[1])])
    : null;
  const use_denoised_roof = Boolean(spec.use_denoised_roof);
  return {
    mode,
    storeys,
    eave_height_m,
    roof_type,
    roof_pitch_deg,
    ridge_azimuth_deg,
    ...(ridge_line && ridge_line.length >= 2 ? { ridge_line } : {}),
    ...(use_denoised_roof ? { use_denoised_roof: true } : {}),
  };
}

function validateShadeOverrides(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (
        item.type !== 'to_geology' &&
        item.type !== 'already_cleared' &&
        item.type !== 'remove_canopy' &&
        item.type !== 'building'
      ) return false;
      if (Array.isArray(item.polygon) && item.polygon.length >= 3) {
        return item.polygon.every(
          (pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))
        );
      }
      if (!Array.isArray(item.center) || item.center.length !== 2) return false;
      const [lon, lat] = item.center;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
      return Number.isFinite(item.radius_m) && item.radius_m > 0 && item.radius_m <= 5000;
    })
    .map((item) => {
      const base = {
        id: typeof item.id === 'string' && item.id ? item.id : `ov_${Math.random().toString(36).slice(2, 9)}`,
        type: item.type,
        label: typeof item.label === 'string' ? item.label : '',
        thumbnail: typeof item.thumbnail === 'string' ? item.thumbnail : null
      };
      if (Array.isArray(item.polygon) && item.polygon.length >= 3) {
        base.polygon = item.polygon.map((pt) => [Number(pt[0]), Number(pt[1])]);
        if (Array.isArray(item.bbox) && item.bbox.length === 4) {
          base.bbox = item.bbox.map(Number);
        }
      } else {
        base.center = [Number(item.center[0]), Number(item.center[1])];
        base.radius_m = Number(item.radius_m);
      }
      if (item.type === 'building') {
        const bSpec = validateBuildingSpec(item.building);
        if (bSpec) base.building = bSpec;
      }
      return base;
    });
}

/**
 * Load persisted app state from localStorage.
 * Falls back to default state if not found or corrupted.
 */
let _cachedRawDefault = null;
let _cachedDefaultState = null;

export function loadAppState(customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) {
    return defaultAppStateCopy();
  }

  try {
    const raw = storage.getItem(APP_STATE_STORAGE_KEY);
    if (!raw) {
      if (!customStorage) {
        _cachedRawDefault = null;
        _cachedDefaultState = null;
      }
      return defaultAppStateCopy();
    }
    if (!customStorage && raw === _cachedRawDefault && _cachedDefaultState) {
      return {
        ..._cachedDefaultState,
        map: { ..._cachedDefaultState.map, center: [..._cachedDefaultState.map.center] }
      };
    }

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return defaultAppStateCopy();
    }

    let selection = validateSelection(parsed.selection);
    let shadeOverrides = validateShadeOverrides(parsed.shadeOverrides);
    let didMigrate = false;

    if (selection && Array.isArray(selection.polygons) && selection.polygons.length > 1) {
      const polyRes = mergeOverlappingPanelPolygons(selection.polygons);
      if (polyRes.changed) {
        let minLon = Infinity;
        let minLat = Infinity;
        let maxLon = -Infinity;
        let maxLat = -Infinity;
        for (const ring of polyRes.polygons) {
          const dims = computePolygonDimensions(ring);
          if (dims.bbox) {
            minLon = Math.min(minLon, dims.bbox[0]);
            minLat = Math.min(minLat, dims.bbox[1]);
            maxLon = Math.max(maxLon, dims.bbox[2]);
            maxLat = Math.max(maxLat, dims.bbox[3]);
          }
        }
        selection = {
          ...selection,
          polygons: polyRes.polygons,
          polygon: polyRes.polygons[0] || null,
          bbox: Number.isFinite(minLon) ? [minLon, minLat, maxLon, maxLat] : selection.bbox
        };
        didMigrate = true;
      }
    }

    if (shadeOverrides.length > 1) {
      const ovRes = mergeOverlappingOverrides(shadeOverrides);
      if (ovRes.changed) {
        shadeOverrides = ovRes.overrides;
        didMigrate = true;
      }
    }

    const loaded = {
      version: parsed.version || 1,
      map: validateMapState(parsed.map),
      layer: isValidLayer(parsed.layer) ? parsed.layer : DEFAULT_APP_STATE.layer,
      satelliteLabels: typeof parsed.satelliteLabels === 'boolean' ? parsed.satelliteLabels : true,
      selection,
      shadeOverrides,
      date: isValidDate(parsed.date) ? parsed.date : DEFAULT_APP_STATE.date,
      cloudCover: typeof parsed.cloudCover === 'number' && Number.isFinite(parsed.cloudCover)
        ? Math.min(1.0, Math.max(0.0, parsed.cloudCover))
        : DEFAULT_APP_STATE.cloudCover
    };

    if (didMigrate) {
      saveAppState(loaded, storage);
    }

    return loaded;
  } catch (err) {
    console.warn('Failed to parse app state from localStorage:', err);
    logTelemetryEvent('WARN', 'Failed to parse app state from localStorage; falling back to defaults');
    return {
      version: DEFAULT_APP_STATE.version,
      map: { ...DEFAULT_APP_STATE.map },
      layer: DEFAULT_APP_STATE.layer,
      selection: null,
      shadeOverrides: [],
      date: DEFAULT_APP_STATE.date,
      cloudCover: DEFAULT_APP_STATE.cloudCover
    };
  }
}

/**
 * Save complete app state to localStorage.
 */
export function saveAppState(state, customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) return false;

  const sanitized = {
    version: 1,
    map: validateMapState(state.map),
    layer: isValidLayer(state.layer) ? state.layer : DEFAULT_APP_STATE.layer,
    satelliteLabels: typeof state.satelliteLabels === 'boolean'
      ? state.satelliteLabels
      : DEFAULT_APP_STATE.satelliteLabels,
    selection: validateSelection(state.selection),
    shadeOverrides: validateShadeOverrides(state.shadeOverrides),
    date: isValidDate(state.date) ? state.date : DEFAULT_APP_STATE.date,
    cloudCover: typeof state.cloudCover === 'number' && Number.isFinite(state.cloudCover)
      ? Math.min(1.0, Math.max(0.0, state.cloudCover))
      : DEFAULT_APP_STATE.cloudCover
  };
  try {
    const serialized = JSON.stringify(sanitized);
    storage.setItem(APP_STATE_STORAGE_KEY, serialized);
    if (!customStorage) {
      _cachedRawDefault = serialized;
      _cachedDefaultState = sanitized;
    }
    return true;
  } catch (err) {
    // Fallback on QuotaExceededError: strip base64 thumbnails from shadeOverrides and retry
    try {
      const compact = {
        ...sanitized,
        shadeOverrides: sanitized.shadeOverrides.map(({ thumbnail, ...rest }) => rest)
      };
      const compactStr = JSON.stringify(compact);
      storage.setItem(APP_STATE_STORAGE_KEY, compactStr);
      if (!customStorage) {
        _cachedRawDefault = compactStr;
        _cachedDefaultState = compact;
      }
      return true;
    } catch (retryErr) {
      console.warn('Failed to save app state to localStorage:', retryErr || err);
      return false;
    }
  }
}

/**
 * Update map camera parameters (orientation & zoom) in persistent storage.
 */
export function updateMapState(mapPartial, customStorage = null) {
  const current = loadAppState(customStorage);
  current.map = {
    ...current.map,
    ...mapPartial
  };
  return saveAppState(current, customStorage);
}

/**
 * Update active base layer (satellite/map) in persistent storage.
 */
export function updateLayerState(layer, customStorage = null) {
  const current = loadAppState(customStorage);
  current.layer = isValidLayer(layer) ? layer : 'osm';
  return saveAppState(current, customStorage);
}

/**
 * Update drawn rectangle/polygon selection in persistent storage.
 */
export function updateSelectionState(selection, customStorage = null) {
  const current = loadAppState(customStorage);
  current.selection = validateSelection(selection);
  return saveAppState(current, customStorage);
}

/**
 * Update shade overrides list in persistent storage.
 */
export function updateShadeOverridesState(shadeOverrides, customStorage = null) {
  const current = loadAppState(customStorage);
  current.shadeOverrides = validateShadeOverrides(shadeOverrides);
  return saveAppState(current, customStorage);
}

/**
 * Update selected date in persistent storage.
 */
export function updateDateState(date, customStorage = null) {
  const current = loadAppState(customStorage);
  if (isValidDate(date)) {
    current.date = date;
    return saveAppState(current, customStorage);
  }
  return false;
}

/**
 * Update cloud cover fraction (0..1) in persistent storage.
 */
export function updateCloudCoverState(cloudCover, customStorage = null) {
  const current = loadAppState(customStorage);
  const val = Number(cloudCover);
  if (Number.isFinite(val)) {
    current.cloudCover = Math.min(1.0, Math.max(0.0, val));
    return saveAppState(current, customStorage);
  }
  return false;
}

/**
 * Update satellite labels visibility preference in persistent storage.
 */
export function updateSatelliteLabelsState(enabled, customStorage = null) {
  const current = loadAppState(customStorage);
  current.satelliteLabels = Boolean(enabled);
  return saveAppState(current, customStorage);
}

/**
 * Clear persisted app state.
 */
export function clearAppState(customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) return false;
  try {
    storage.removeItem(APP_STATE_STORAGE_KEY);
    if (!customStorage) {
      _cachedRawDefault = null;
      _cachedDefaultState = null;
    }
    return true;
  } catch (err) {
    console.warn('Failed to clear app state from localStorage:', err);
    return false;
  }
}
