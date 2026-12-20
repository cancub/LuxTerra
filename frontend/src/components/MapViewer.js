/**
 * MapViewer Component
 * Initializes and manages the MapLibre GL JS map instance with OSM Street and ESRI Satellite raster layers.
 */

import maplibregl from 'maplibre-gl';
import { QUEBEC_CENTER, DEFAULT_ZOOM } from '../utils/stateStorage.js';

export { QUEBEC_CENTER, DEFAULT_ZOOM };

export function initMap(containerId = 'map', options = {}) {
  const center = options.center || QUEBEC_CENTER;
  const zoom = options.zoom !== undefined ? options.zoom : DEFAULT_ZOOM;
  const pitch = options.pitch !== undefined ? options.pitch : 0;
  const bearing = options.bearing !== undefined ? options.bearing : 0;
  const activeLayer = options.activeLayer === 'esri' ? 'esri' : 'osm';
  const showSatelliteLabels = options.satelliteLabels !== false;
  const satelliteLabelsVisibility = activeLayer === 'esri' && showSatelliteLabels ? 'visible' : 'none';

  const style = {
    version: 8,
    sources: {
      osm: {
        type: 'raster',
        tiles: [
          'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
        ],
        tileSize: 256,
        maxzoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
      },
      esri: {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
        ],
        tileSize: 256,
        // Cap source tiles at z=18 so MapLibre overzooms consistent summer Maxar imagery
        // instead of switching to Esri's shifted z=19 leaf-off ortho layer in Quebec.
        maxzoom: 18,
        attribution: '&copy; <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a>, Maxar, Earthstar Geographics'
      },
      'esri-labels-roads': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'
        ],
        tileSize: 256,
        maxzoom: 19
      },
      'esri-labels-places': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'
        ],
        tileSize: 256,
        maxzoom: 19
      }
    },
    layers: [
      {
        id: 'osm-layer',
        type: 'raster',
        source: 'osm',
        layout: { visibility: activeLayer === 'esri' ? 'none' : 'visible' },
        minzoom: 0
      },
      {
        id: 'esri-layer',
        type: 'raster',
        source: 'esri',
        layout: { visibility: activeLayer === 'esri' ? 'visible' : 'none' },
        minzoom: 0
      },
      {
        id: 'esri-labels-roads-layer',
        type: 'raster',
        source: 'esri-labels-roads',
        layout: { visibility: satelliteLabelsVisibility },
        minzoom: 0
      },
      {
        id: 'esri-labels-places-layer',
        type: 'raster',
        source: 'esri-labels-places',
        layout: { visibility: satelliteLabelsVisibility },
        minzoom: 0
      }
    ]
  };

  const map = new maplibregl.Map({
    container: containerId,
    style: style,
    center: center,
    zoom: zoom,
    maxPitch: 85,
    pitch: pitch,
    bearing: bearing,
    preserveDrawingBuffer: true,
    attributionControl: false
  });

  // Controls
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  map.once('load', () => {
    document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
  });

  return map;
}
