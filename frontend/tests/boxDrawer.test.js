import test from 'node:test';
import assert from 'node:assert/strict';

// Setup minimal DOM polyfill for BoxDrawer instantiation in Node.js
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    createElement: () => ({
      className: '',
      style: {},
      innerHTML: '',
      addEventListener: () => {},
      appendChild: () => {},
      classList: { add: () => {}, remove: () => {} }
    }),
    body: { appendChild: () => {} }
  };
}
if (typeof globalThis.window === 'undefined') {
  const winListeners = {};
  globalThis.window = {
    _listeners: winListeners,
    addEventListener: (evt, fn) => {
      if (!winListeners[evt]) winListeners[evt] = [];
      winListeners[evt].push(fn);
    },
    removeEventListener: (evt, fn) => {
      if (!winListeners[evt]) return;
      winListeners[evt] = winListeners[evt].filter((f) => f !== fn);
    },
    dispatchEvent: (evt) => {
      for (const fn of (winListeners[evt.type] || [])) {
        fn(evt);
      }
    }
  };
}

import { BoxDrawer } from '../src/components/BoxDrawer.js';

function createMockMap(bearing = 0) {
  const eventHandlers = {};
  const sources = {};
  const layers = {};
  const rad = (bearing * Math.PI) / 180;
  const cosB = Math.cos(rad);
  const sinB = Math.sin(rad);

  return {
    isStyleLoaded: () => true,
    getSource: (id) => sources[id],
    addSource: (id, data) => {
      sources[id] = {
        data,
        setData: (d) => { sources[id].data = d; }
      };
    },
    addLayer: (layer) => {
      layers[layer.id] = {
        ...layer,
        layout: { ...(layer.layout || {}) }
      };
    },
    getLayer: (id) => layers[id],
    setLayoutProperty: (id, prop, val) => {
      if (layers[id]) {
        layers[id].layout[prop] = val;
      }
    },
    setFeatureState: () => {},
    getCanvas: () => ({ style: {} }),
    dragPan: { disable: () => {}, enable: () => {} },
    doubleClickZoom: { disable: () => {}, enable: () => {} },
    on: (evt, ...args) => {
      const handler = typeof args[0] === 'function' ? args[0] : args[1];
      if (!handler) return;
      if (!eventHandlers[evt]) eventHandlers[evt] = [];
      eventHandlers[evt].push(handler);
    },
    off: (evt, ...args) => {
      const handler = typeof args[0] === 'function' ? args[0] : args[1];
      if (handler && eventHandlers[evt]) {
        eventHandlers[evt] = eventHandlers[evt].filter(h => h !== handler);
      }
    },
    trigger: (evt, data) => {
      if (eventHandlers[evt]) {
        eventHandlers[evt].forEach(h => h(data));
      }
    },
    project: (lngLat) => {
      const lng = lngLat.lng !== undefined ? lngLat.lng : lngLat[0];
      const lat = lngLat.lat !== undefined ? lngLat.lat : lngLat[1];
      const gx = (lng - (-73.60)) / 0.000013;
      const gy = (45.50 - lat) / 0.000009;
      const sx = gx * cosB - gy * sinB + 500;
      const sy = gx * sinB + gy * cosB + 500;
      return { x: sx, y: sy };
    },
    unproject: (point) => {
      const ptX = point.x !== undefined ? point.x : point[0];
      const ptY = point.y !== undefined ? point.y : point[1];
      const sx = ptX - 500;
      const sy = ptY - 500;
      const gx = sx * cosB + sy * sinB;
      const gy = -sx * sinB + sy * cosB;
      return {
        lng: -73.60 + gx * 0.000013,
        lat: 45.50 - gy * 0.000009
      };
    }
  };
}

test('BoxDrawer click-and-hold (drag to draw) creates screen-parallel rectangle', () => {
  const map = createMockMap(0);
  let selectionResult = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionResult = sel;
  });

  drawer.startDrawing('rectangle');
  assert.equal(drawer.isDrawingActive, true);
  assert.equal(drawer.drawMode, 'rectangle');
  assert.equal(drawer.rectState, 'idle');

  // Mouse down at screen (100, 100)
  const p1 = { x: 100, y: 100 };
  const lngLat1 = map.unproject(p1);
  map.trigger('mousedown', { point: p1, lngLat: lngLat1 });
  assert.equal(drawer.isRectMouseDown, true);

  // Mouse move to (200, 200) -> distance > 5px -> enters dragging state
  const p2 = { x: 200, y: 200 };
  const lngLat2 = map.unproject(p2);
  map.trigger('mousemove', { point: p2, lngLat: lngLat2, originalEvent: { clientX: 200, clientY: 200 } });
  assert.equal(drawer.rectState, 'dragging');
  assert.equal(drawer.rectMovedDuringDown, true);

  // Mouse up at (200, 200) -> finalizes drag
  map.trigger('mouseup', { point: p2, lngLat: lngLat2 });
  assert.equal(drawer.isDrawingActive, false);
  assert.equal(drawer.rectState, 'idle');
  assert.ok(selectionResult !== null);
  assert.equal(selectionResult.shapeType, 'polygon');
  assert.equal(selectionResult.isRectangle, false);
  assert.equal(selectionResult.polygon.length, 5); // 4 corners + closed ring
  assert.ok(selectionResult.dimensions.areaM2 > 0);
});

test('BoxDrawer click-and-release (click to start, click to finish) mode', () => {
  const map = createMockMap(0);
  let selectionResult = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionResult = sel;
  });

  drawer.startDrawing('rectangle');

  // First click: down and up at same location (< 5px movement)
  const p1 = { x: 150, y: 150 };
  const lngLat1 = map.unproject(p1);
  map.trigger('mousedown', { point: p1, lngLat: lngLat1 });
  map.trigger('mouseup', { point: p1, lngLat: lngLat1, originalEvent: { clientX: 150, clientY: 150 } });

  // Should transition to expanding mode!
  assert.equal(drawer.isDrawingActive, true);
  assert.equal(drawer.rectState, 'expanding');

  // Mouse move freely across the map without holding mouse button
  const p2 = { x: 300, y: 250 };
  const lngLat2 = map.unproject(p2);
  map.trigger('mousemove', { point: p2, lngLat: lngLat2, originalEvent: { clientX: 300, clientY: 250 } });
  assert.equal(drawer.rectState, 'expanding');

  // Second click: mouse down at current position completes rectangle
  map.trigger('mousedown', { point: p2, lngLat: lngLat2 });
  assert.equal(drawer.isDrawingActive, false);
  assert.equal(drawer.rectState, 'idle');
  assert.ok(selectionResult !== null);
  assert.equal(selectionResult.shapeType, 'polygon');
  assert.equal(selectionResult.isRectangle, false);
  assert.equal(selectionResult.polygon.length, 5);
});

test('BoxDrawer ignores double click in rectangle mode', () => {
  const map = createMockMap(0);
  let completed = false;
  const drawer = new BoxDrawer(map, null, () => {
    completed = true;
  });

  drawer.startDrawing('rectangle');

  let defaultPrevented = false;
  let propagationStopped = false;
  const mockDblClickEvent = {
    preventDefault: () => { defaultPrevented = true; },
    stopPropagation: () => { propagationStopped = true; }
  };

  map.trigger('dblclick', mockDblClickEvent);

  assert.equal(defaultPrevented, true);
  assert.equal(propagationStopped, true);
  assert.equal(drawer.isDrawingActive, true); // Still active, not prematurely terminated or broken
  assert.equal(completed, false);
});

test('BoxDrawer follows map orientation under rotated bearing (bearing 45)', () => {
  const bearing = 45;
  const map = createMockMap(bearing);
  let selectionResult = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionResult = sel;
  });

  drawer.startDrawing('rectangle');

  // Click & drag on screen from (200, 200) to (400, 350)
  const p1 = { x: 200, y: 200 };
  const p2 = { x: 400, y: 350 };
  const lngLat1 = map.unproject(p1);
  const lngLat2 = map.unproject(p2);

  map.trigger('mousedown', { point: p1, lngLat: lngLat1 });
  map.trigger('mousemove', { point: p2, lngLat: lngLat2, originalEvent: { clientX: 400, clientY: 350 } });
  map.trigger('mouseup', { point: p2, lngLat: lngLat2 });

  assert.ok(selectionResult !== null);
  assert.equal(selectionResult.shapeType, 'polygon');

  // Project the 4 resulting polygon corners back to screen coordinates
  const screenCorners = selectionResult.polygon.slice(0, 4).map(pt => map.project(pt));

  // The 4 screen corners must form a screen-parallel rectangle:
  // Top edge: y coordinates match (horizontal)
  assert.ok(Math.abs(screenCorners[0].y - screenCorners[1].y) < 0.01, 'Top edge is strictly horizontal on screen');
  // Right edge: x coordinates match (vertical)
  assert.ok(Math.abs(screenCorners[1].x - screenCorners[2].x) < 0.01, 'Right edge is strictly vertical on screen');
  // Bottom edge: y coordinates match (horizontal)
  assert.ok(Math.abs(screenCorners[2].y - screenCorners[3].y) < 0.01, 'Bottom edge is strictly horizontal on screen');
  // Left edge: x coordinates match (vertical)
  assert.ok(Math.abs(screenCorners[3].x - screenCorners[0].x) < 0.01, 'Left edge is strictly vertical on screen');
});

test('BoxDrawer oblong shape: delete vertex connects points on either side', () => {
  const map = createMockMap(0);
  let selectionResult = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionResult = sel;
  });

  // Setup initial 4-point oblong quadrilateral: A -> B -> C -> D -> A
  // Kept within MAX_PATCH_AREA_M2 (~34,000 m2) so clamping is not triggered
  const pA = [-73.619, 45.502];
  const pB = [-73.617, 45.502];
  const pC = [-73.617, 45.504];
  const pD = [-73.619, 45.504];
  drawer.setPolygon([pA, pB, pC, pD, pA], 'polygon');

  assert.equal(drawer.shapeType, 'polygon');
  assert.equal(drawer.currentPolygon.length, 5); // 4 unique + closed

  // Delete vertex 1 (point B)
  drawer.deletePolygonVertex(1);

  assert.equal(drawer.currentPolygon.length, 4); // 3 unique + closed: A -> C -> D -> A
  assert.deepEqual(drawer.currentPolygon[0], pA);
  assert.deepEqual(drawer.currentPolygon[1], pC); // Point A now directly connects to Point C!
  assert.deepEqual(drawer.currentPolygon[2], pD);
  assert.deepEqual(drawer.currentPolygon[3], pA); // Closed ring
  assert.equal(selectionResult.shapeType, 'polygon');
  assert.equal(selectionResult.polygon.length, 4);
});

test('BoxDrawer oblong shape: enforces minimum of 3 points for deletion', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map);

  // Setup 3-point triangle: A -> B -> C -> A
  const triangle = [
    [-73.619, 45.502],
    [-73.617, 45.502],
    [-73.618, 45.504],
    [-73.619, 45.502]
  ];
  drawer.setPolygon(triangle, 'polygon');
  assert.equal(drawer.getUniqueVertexCount(), 3);

  // Attempt to delete vertex 0 from 3-point triangle
  drawer.deletePolygonVertex(0);

  // Polygon must remain untouched (still 3 unique points)
  assert.equal(drawer.getUniqueVertexCount(), 3);
  assert.equal(drawer.currentPolygon.length, 4);
});

test('BoxDrawer oblong shape: hovering line displays semi-opaque midpoint', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map);

  const pA = [-73.619, 45.502];
  const pB = [-73.617, 45.502];
  const pC = [-73.618, 45.504];
  drawer.setPolygon([pA, pB, pC, pA], 'polygon');

  // Compute screen coordinate of segment 0 (A -> B) midpoint
  const sA = map.project(pA);
  const sB = map.project(pB);
  const screenMidpoint = {
    x: (sA.x + sB.x) / 2,
    y: (sA.y + sB.y) / 2
  };

  // Find closest segment near the midpoint
  const segData = drawer.findClosestSegment(screenMidpoint);
  assert.ok(segData !== null);
  assert.equal(segData.segmentIndex, 0);
  assert.ok(segData.distancePx < 1.0);

  // Trigger showMidpoint
  drawer.showMidpoint(segData.segmentIndex, segData.midpoint);
  assert.ok(drawer.activeMidpoint !== null);
  assert.equal(drawer.activeMidpoint.segmentIndex, 0);

  const midpointSource = map.getSource('draw-midpoint-source');
  assert.ok(midpointSource);
  assert.equal(midpointSource.data.features.length, 1);
  assert.equal(midpointSource.data.features[0].properties.isMidpoint, true);
});

test('BoxDrawer oblong shape: click & drag midpoint adds new vertex and supports subsequent delete', () => {
  const map = createMockMap(0);
  let selectionResult = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionResult = sel;
  });

  const pA = [-73.619, 45.502];
  const pB = [-73.617, 45.502];
  const pC = [-73.618, 45.504];
  drawer.setPolygon([pA, pB, pC, pA], 'polygon');
  assert.equal(drawer.getUniqueVertexCount(), 3);

  // Midpoint of segment 0 (A -> B)
  const midAB = [
    (pA[0] + pB[0]) / 2,
    (pA[1] + pB[1]) / 2
  ];

  // Insert vertex at segment 0 and start dragging
  drawer.insertVertexAndStartDrag(0, midAB);

  // Polygon now has 4 unique vertices (inserted at index 1 between A and B)
  assert.equal(drawer.getUniqueVertexCount(), 4);
  assert.equal(drawer.isResizing, true);
  assert.equal(drawer.activeVertexIndex, 1);

  // Drag the newly inserted vertex to a new position
  const draggedLngLat = { lng: -73.618, lat: 45.501 };
  drawer.onVertexDrag(draggedLngLat);
  assert.deepEqual(drawer.currentPolygon[1], [-73.618, 45.501]);

  // Finish dragging
  drawer.onVertexDragEnd();
  assert.equal(drawer.isResizing, false);
  assert.equal(drawer.activeVertexIndex, null);
  assert.equal(selectionResult.polygon.length, 5); // 4 unique + closed
  assert.deepEqual(selectionResult.polygon[1], [-73.618, 45.501]);

  // Now delete this newly added vertex with Shift + Click
  drawer.deletePolygonVertex(1);
  assert.equal(drawer.getUniqueVertexCount(), 3);
  assert.deepEqual(drawer.currentPolygon[0], pA);
  assert.deepEqual(drawer.currentPolygon[1], pB);
  assert.deepEqual(drawer.currentPolygon[2], pC);
  assert.deepEqual(drawer.currentPolygon[3], pA);
});

test('BoxDrawer: restores saved selection when style finishes loading', () => {
  let styleLoaded = false;
  const eventHandlers = {};
  const sources = {};
  const mockMap = {
    isStyleLoaded: () => styleLoaded,
    getSource: (id) => sources[id],
    addSource: (id, data) => {
      sources[id] = {
        data,
        setData: (d) => { sources[id].data = d; }
      };
    },
    addLayer: () => {},
    setFeatureState: () => {},
    getCanvas: () => ({ style: {} }),
    dragPan: { disable: () => {}, enable: () => {} },
    doubleClickZoom: { disable: () => {}, enable: () => {} },
    on: (evt, ...args) => {
      const handler = typeof args[0] === 'function' ? args[0] : args[1];
      if (!eventHandlers[evt]) eventHandlers[evt] = [];
      eventHandlers[evt].push(handler);
    },
    off: () => {}
  };

  const drawer = new BoxDrawer(mockMap);
  const savedSelection = {
    bbox: [-73.619, 45.502, -73.617, 45.504],
    polygon: [
      [-73.619, 45.502],
      [-73.617, 45.502],
      [-73.617, 45.504],
      [-73.619, 45.504],
      [-73.619, 45.502]
    ],
    shapeType: 'rectangle'
  };

  // Restore selection while style is not yet loaded
  drawer.setSelection(savedSelection);
  assert.equal(drawer.currentPolygon.length, 5);

  // Now simulate map style 'load' event
  styleLoaded = true;
  eventHandlers['load']?.forEach((fn) => fn());

  // Sources must now exist and draw-box-source must contain the restored feature
  assert.ok(mockMap.getSource('draw-box-source'));
  assert.equal(mockMap.getSource('draw-box-source').data.features.length, 1);
  assert.ok(mockMap.getSource('draw-handles-source'));
  assert.equal(mockMap.getSource('draw-handles-source').data.features.length, 4);
});

test('BoxDrawer: edge vertex handles only appear when mouse hovers within 10px shell of shape', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map, null, () => {});

  // Create a rectangle from screen (500, 500) to (600, 600)
  const p0 = map.unproject({ x: 500, y: 500 });
  const p1 = map.unproject({ x: 600, y: 500 });
  const p2 = map.unproject({ x: 600, y: 600 });
  const p3 = map.unproject({ x: 500, y: 600 });

  drawer.setSelection({
    polygon: [
      [p0.lng, p0.lat],
      [p1.lng, p1.lat],
      [p2.lng, p2.lat],
      [p3.lng, p3.lat],
      [p0.lng, p0.lat]
    ],
    shapeType: 'polygon'
  });

  // Initially (no mouse hover), handles must be hidden
  assert.equal(drawer.handlesVisible, false);
  assert.equal(map.getLayer('draw-handles-core').layout.visibility, 'none');

  // Mouse > 10px outside the shape (e.g. 15px left of x=500 -> x=485, y=550) => hidden
  map.trigger('mousemove', { point: { x: 485, y: 550 }, lngLat: map.unproject({ x: 485, y: 550 }) });
  assert.equal(drawer.handlesVisible, false);
  assert.equal(map.getLayer('draw-handles-core').layout.visibility, 'none');

  // Mouse inside the 10px outside shell (e.g. 8px left of x=500 -> x=492, y=550) => visible
  map.trigger('mousemove', { point: { x: 492, y: 550 }, lngLat: map.unproject({ x: 492, y: 550 }) });
  assert.equal(drawer.handlesVisible, true);
  assert.equal(map.getLayer('draw-handles-core').layout.visibility, 'visible');

  // Mouse inside the shape (550, 550) => visible
  map.trigger('mousemove', { point: { x: 550, y: 550 }, lngLat: map.unproject({ x: 550, y: 550 }) });
  assert.equal(drawer.handlesVisible, true);

  // Mouse moves > 10px outside again (480, 550) => hidden
  map.trigger('mousemove', { point: { x: 480, y: 550 }, lngLat: map.unproject({ x: 480, y: 550 }) });
  assert.equal(drawer.handlesVisible, false);
  assert.equal(map.getLayer('draw-handles-core').layout.visibility, 'none');

  // Mouse enters shell then leaves map => hidden
  map.trigger('mousemove', { point: { x: 505, y: 505 }, lngLat: map.unproject({ x: 505, y: 505 }) });
  assert.equal(drawer.handlesVisible, true);
  map.trigger('mouseout', {});
  assert.equal(drawer.handlesVisible, false);
});

test('BoxDrawer: shape fill only appears when hovering within 30px band centered on border', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map, null, () => {});

  // Create a rectangle from screen (500, 500) to (600, 600)
  const p0 = map.unproject({ x: 500, y: 500 });
  const p1 = map.unproject({ x: 600, y: 500 });
  const p2 = map.unproject({ x: 600, y: 600 });
  const p3 = map.unproject({ x: 500, y: 600 });

  drawer.setSelection({
    polygon: [
      [p0.lng, p0.lat],
      [p1.lng, p1.lat],
      [p2.lng, p2.lat],
      [p3.lng, p3.lat],
      [p0.lng, p0.lat]
    ],
    shapeType: 'polygon'
  });

  // Initially hidden
  assert.equal(drawer.fillVisible, false);
  assert.equal(map.getLayer('draw-box-fill').layout.visibility, 'none');

  // Deep inside the shape (50px from border -> 550, 550) => hidden
  map.trigger('mousemove', { point: { x: 550, y: 550 }, lngLat: map.unproject({ x: 550, y: 550 }) });
  assert.equal(drawer.fillVisible, false);
  assert.equal(map.getLayer('draw-box-fill').layout.visibility, 'none');

  // Inside within 15px of border (e.g. 10px inside x=500 -> x=510, y=550) => visible
  map.trigger('mousemove', { point: { x: 510, y: 550 }, lngLat: map.unproject({ x: 510, y: 550 }) });
  assert.equal(drawer.fillVisible, true);
  assert.equal(map.getLayer('draw-box-fill').layout.visibility, 'visible');

  // Outside within 15px of border (e.g. 12px outside x=500 -> x=488, y=550) => visible
  map.trigger('mousemove', { point: { x: 488, y: 550 }, lngLat: map.unproject({ x: 488, y: 550 }) });
  assert.equal(drawer.fillVisible, true);
  assert.equal(map.getLayer('draw-box-fill').layout.visibility, 'visible');

  // Outside > 15px from border (e.g. 20px outside x=500 -> x=480, y=550) => hidden
  map.trigger('mousemove', { point: { x: 480, y: 550 }, lngLat: map.unproject({ x: 480, y: 550 }) });
  assert.equal(drawer.fillVisible, false);
  assert.equal(map.getLayer('draw-box-fill').layout.visibility, 'none');

  // Mouseout hides fill
  map.trigger('mousemove', { point: { x: 505, y: 550 }, lngLat: map.unproject({ x: 505, y: 550 }) });
  assert.equal(drawer.fillVisible, true);
  map.trigger('mouseout', {});
  assert.equal(drawer.fillVisible, false);
});

test('BoxDrawer: rectangle-created shape can delete a vertex into a triangle and insert midpoints', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map, null, () => {});

  drawer.startDrawing('rectangle');
  const p1 = { x: 100, y: 100 };
  const p2 = { x: 200, y: 200 };
  map.trigger('mousedown', { point: p1, lngLat: map.unproject(p1) });
  map.trigger('mousemove', { point: p2, lngLat: map.unproject(p2), originalEvent: { clientX: 200, clientY: 200 } });
  map.trigger('mouseup', { point: p2, lngLat: map.unproject(p2) });

  assert.equal(drawer.currentPolygon.length, 5); // 4 corners + closing point

  // Delete one corner -> becomes a 3-vertex triangle (4 coords with closing point)
  drawer.deletePolygonVertex(1);
  assert.equal(drawer.currentPolygon.length, 4);

  // Hover near an edge -> midpoint appears and can be inserted
  const v0 = map.project(drawer.currentPolygon[0]);
  const v1 = map.project(drawer.currentPolygon[1]);
  const midPt = { x: (v0.x + v1.x) / 2, y: (v0.y + v1.y) / 2 };
  map.trigger('mousemove', { point: midPt, lngLat: map.unproject(midPt), originalEvent: { clientX: midPt.x, clientY: midPt.y } });
  assert.ok(drawer.activeMidpoint !== null, 'Midpoint handle must appear on edge of rectangle-originated shape');
});

test('BoxDrawer: touch vertex drag moves vertex and re-enables dragPan on touchend/touchcancel', () => {
  const map = createMockMap(0);
  let dragPanEnabled = true;
  map.dragPan = {
    disable() { dragPanEnabled = false; },
    enable() { dragPanEnabled = true; }
  };
  const drawer = new BoxDrawer(map, null, () => {});
  drawer.setSelection({
    bbox: [-73.618, 45.503, -73.617, 45.504],
    polygon: [
      [-73.618, 45.503],
      [-73.617, 45.503],
      [-73.617, 45.504],
      [-73.618, 45.504],
      [-73.618, 45.503]
    ],
    shapeType: 'polygon'
  });

  drawer.startVertexDrag(0, null, 'grab');
  assert.equal(dragPanEnabled, false);
  assert.equal(drawer.isResizing, true);

  const moved = { lng: -73.6182, lat: 45.5028 };
  map.trigger('touchmove', { lngLat: moved });
  assert.ok(Math.abs(drawer.currentPolygon[0][0] - moved.lng) < 1e-6);
  assert.ok(Math.abs(drawer.currentPolygon[0][1] - moved.lat) < 1e-6);

  map.trigger('touchcancel', {});
  assert.equal(drawer.isResizing, false);
  assert.equal(dragPanEnabled, true);
});

test('BoxDrawer: setShapeVisibility toggles actual handle and midpoint layer IDs', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map, null, () => {});

  drawer.setShapeVisibility(false);
  for (const id of ['draw-handles-glow', 'draw-handles-core', 'draw-handles-hit', 'draw-midpoint-core', 'draw-midpoint-hit', 'draw-box-fill']) {
    assert.equal(map.getLayer(id).layout.visibility, 'none', `Expected ${id} to be none`);
  }

  drawer.setShapeVisibility(true);
  for (const id of ['draw-handles-glow', 'draw-handles-core', 'draw-handles-hit', 'draw-midpoint-core', 'draw-midpoint-hit', 'draw-box-fill']) {
    assert.equal(map.getLayer(id).layout.visibility, 'visible', `Expected ${id} to be visible`);
  }
});

test('BoxDrawer: dblclick deduplicates trailing click vertex and Backspace to 0 clears preview', () => {
  const map = createMockMap(0);
  let completed = null;
  const drawer = new BoxDrawer(map, null, (sel) => { completed = sel; });

  drawer.startDrawing('polygon');
  const pts = [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }];
  for (const pt of pts) {
    map.trigger('click', { point: pt, lngLat: map.unproject(pt) });
  }
  // Simulate second click of dblclick at identical pixel before dblclick
  map.trigger('click', { point: { x: 200, y: 200 }, lngLat: map.unproject({ x: 200, y: 200 }) });
  assert.equal(drawer.points.length, 4);

  map.trigger('dblclick', { preventDefault() {}, stopPropagation() {} });
  assert.ok(completed !== null);
  assert.equal(completed.polygon.length, 4); // 3 unique vertices + closing point

  // Now test Backspace down to 0 vertices clears draw-box-source
  drawer.startDrawing('polygon');
  map.trigger('click', { point: { x: 100, y: 100 }, lngLat: map.unproject({ x: 100, y: 100 }) });
  assert.equal(map.getSource('draw-box-source').data.features.length > 0, true);
  globalThis.window.dispatchEvent({ type: 'keydown', key: 'Backspace' });
  assert.equal(drawer.points.length, 0);
  assert.equal(map.getSource('draw-box-source').data.features.length, 0);
});

test('BoxDrawer: startObjectPickOverride captures clicked coordinate and exits pick mode', () => {
  const map = createMockMap(0);
  const drawer = new BoxDrawer(map);
  let picked = null;

  const started = drawer.startObjectPickOverride('to_geology', (res) => {
    picked = res;
  });
  assert.equal(started, true);
  assert.equal(drawer.isDrawingActive, true);
  assert.equal(drawer.drawMode, 'override-pick');

  map.trigger('click', { point: { x: 150, y: 150 }, lngLat: { lng: -73.61, lat: 45.51 } });
  assert.deepEqual(picked, { type: 'to_geology', lon: -73.61, lat: 45.51 });
  assert.equal(drawer.isDrawingActive, false);
  assert.equal(drawer.drawMode, 'polygon');
});

test('BoxDrawer: move mode locks map, defers selection callback until drop, and supports sticky click + Ctrl+Shift+drag + mobile touch', () => {
  const map = createMockMap(0);
  let dragPanEnabled = true;
  map.dragPan.disable = () => { dragPanEnabled = false; };
  map.dragPan.enable = () => { dragPanEnabled = true; };

  let selectionCalls = 0;
  let lastSelection = null;
  const drawer = new BoxDrawer(map, null, (sel) => {
    selectionCalls++;
    lastSelection = sel;
  });

  drawer.setSelection({
    bbox: [-73.620, 45.500, -73.618, 45.502],
    polygon: [
      [-73.620, 45.502],
      [-73.618, 45.502],
      [-73.618, 45.500],
      [-73.620, 45.500],
      [-73.620, 45.502],
    ],
    contextBbox: [-73.621, 45.499, -73.617, 45.503],
  });
  const initialCalls = selectionCalls;

  // 1. Toggle move mode -> locks map
  assert.equal(drawer.toggleMoveMode(), true);
  assert.equal(dragPanEnabled, false);

  // Drag inside shape: moves polygon + context without calling onSelectionComplete until mouseup
  map.trigger('mousedown', { point: { x: 100, y: 100 }, lngLat: { lng: -73.619, lat: 45.501 } });
  map.trigger('mousemove', { point: { x: 120, y: 120 }, lngLat: { lng: -73.617, lat: 45.502 } });
  assert.equal(selectionCalls, initialCalls);
  assert.ok(Math.abs(drawer.currentPolygon[0][0] - (-73.618)) < 1e-6);
  assert.ok(Math.abs(drawer.currentContextPolygon[0][0] - (-73.619)) < 1e-6);

  map.trigger('mouseup', { point: { x: 120, y: 120 }, lngLat: { lng: -73.617, lat: 45.502 } });
  assert.equal(selectionCalls, initialCalls + 1);
  assert.ok(Math.abs(lastSelection.bbox[0] - (-73.618)) < 1e-6);

  // 2. Sticky click-move-click in move mode
  map.trigger('mousedown', { point: { x: 120, y: 120 }, lngLat: { lng: -73.617, lat: 45.502 } });
  map.trigger('mouseup', { point: { x: 120, y: 120 }, lngLat: { lng: -73.617, lat: 45.502 } });
  assert.equal(drawer.moveClickSticky, true);
  assert.equal(selectionCalls, initialCalls + 1);

  map.trigger('mousemove', { point: { x: 140, y: 140 }, lngLat: { lng: -73.616, lat: 45.503 } });
  assert.equal(selectionCalls, initialCalls + 1);
  map.trigger('mousedown', { point: { x: 140, y: 140 }, lngLat: { lng: -73.616, lat: 45.503 } });
  assert.equal(drawer.moveClickSticky, false);
  assert.equal(selectionCalls, initialCalls + 2);

  // 3. Mobile touch tap-drag-drop in move mode (never sticky)
  map.trigger('touchstart', { point: { x: 140, y: 140 }, lngLat: { lng: -73.616, lat: 45.503 } });
  map.trigger('touchmove', { point: { x: 150, y: 150 }, lngLat: { lng: -73.615, lat: 45.504 } });
  assert.equal(selectionCalls, initialCalls + 2);
  map.trigger('touchend', { point: { x: 150, y: 150 }, lngLat: { lng: -73.615, lat: 45.504 } });
  assert.equal(drawer.moveClickSticky, false);
  assert.equal(selectionCalls, initialCalls + 3);

  // Exit move mode -> unlocks map
  assert.equal(drawer.toggleMoveMode(), false);
  assert.equal(dragPanEnabled, true);

  // 4. Desktop Ctrl+Shift+Click & drag without move mode active
  map.trigger('mousedown', {
    point: { x: 150, y: 150 },
    lngLat: { lng: -73.615, lat: 45.504 },
    originalEvent: { ctrlKey: true, shiftKey: true, preventDefault() {} },
  });
  assert.equal(dragPanEnabled, false);
  map.trigger('mousemove', { point: { x: 160, y: 160 }, lngLat: { lng: -73.614, lat: 45.505 } });
  assert.equal(selectionCalls, initialCalls + 3);
  map.trigger('mouseup', { point: { x: 160, y: 160 }, lngLat: { lng: -73.614, lat: 45.505 } });
  assert.equal(dragPanEnabled, true);
  assert.equal(selectionCalls, initialCalls + 4);
});

test('BoxDrawer: supports adding multiple panel areas (append mode), removing individual panel areas, and capping total area', () => {
  const map = createMockMap(0);
  let lastSel = null;
  const drawer = new BoxDrawer(map, null, (sel) => { lastSel = sel; });

  const poly1 = [
    [-73.6180, 45.5025],
    [-73.6174, 45.5025],
    [-73.6174, 45.5030],
    [-73.6180, 45.5030],
    [-73.6180, 45.5025],
  ];
  drawer.setPolygon(poly1);
  assert.equal(drawer.getSelection().polygons.length, 1);

  // Append a second panel area via startDrawing('polygon', { append: true })
  assert.equal(drawer.startDrawing('polygon', { append: true }), true);
  const poly2 = [
    [-73.6170, 45.5031],
    [-73.6164, 45.5031],
    [-73.6164, 45.5036],
    [-73.6170, 45.5036],
  ];
  drawer.finalizePolygon(poly2);
  assert.equal(lastSel.polygons.length, 2);
  assert.equal(map.getSource('draw-box-source').data.features.length, 2);

  // Removing the first panel area leaves the second panel area active
  drawer.removePolygonAt(0);
  assert.equal(lastSel.polygons.length, 1);
  assert.equal(map.getSource('draw-box-source').data.features.length, 1);

  // Removing the last panel area clears selection
  drawer.removePolygonAt(0);
  assert.equal(lastSel.polygons, null);
  assert.equal(lastSel.bbox, null);
});

test('BoxDrawer: click-and-drag in append mode preserves existing panel areas', () => {
  const map = createMockMap(0);
  let lastSel = null;
  const drawer = new BoxDrawer(map, null, (sel) => { lastSel = sel; });

  const poly1 = [
    [-73.6180, 45.5025],
    [-73.6174, 45.5025],
    [-73.6174, 45.5030],
    [-73.6180, 45.5030],
    [-73.6180, 45.5025],
  ];
  drawer.setPolygon(poly1);
  assert.equal(drawer.getSelection().polygons.length, 1);

  assert.equal(drawer.startDrawing('polygon', { append: true }), true);
  map.trigger('mousedown', { point: { x: 100, y: 100 }, lngLat: { lng: -73.616, lat: 45.504 } });
  map.trigger('mousemove', { point: { x: 140, y: 140 }, lngLat: { lng: -73.615, lat: 45.5035 } });
  assert.equal(map.getSource('draw-box-source').data.features.length, 2);

  map.trigger('mouseup', { point: { x: 140, y: 140 }, lngLat: { lng: -73.615, lat: 45.5035 } });
  assert.equal(lastSel.polygons.length, 2);
  assert.equal(map.getSource('draw-box-source').data.features.length, 2);
});

test('BoxDrawer: initializes layers on styledata and renders context border + hovered panel outline', () => {
  const map = createMockMap();
  map._styleLoaded = false;
  map.isStyleLoaded = () => map._styleLoaded;
  map.getStyle = () => ({ version: 8 });

  const drawer = new BoxDrawer(map, null);
  const poly = [
    [-73.618, 45.5025],
    [-73.6174, 45.5025],
    [-73.6174, 45.5030],
    [-73.6180, 45.5030],
    [-73.6180, 45.5025],
  ];
  const ctxPoly = [
    [-73.619, 45.5015],
    [-73.6164, 45.5015],
    [-73.6164, 45.5040],
    [-73.6190, 45.5040],
    [-73.6190, 45.5015],
  ];
  drawer.setSelection({ polygons: [poly], contextPolygon: ctxPoly });
  drawer.setHoveredPanelIndex(0);

  // Simulate styledata firing (without load)
  map._styleLoaded = true;
  map.trigger('styledata');

  assert.equal(map.getSource('draw-box-source').data.features.length, 1);
  assert.equal(map.getSource('draw-context-source').data.features.length, 1);
  assert.equal(map.getSource('draw-overlap-highlight-source').data.features.length, 1);
});

test('BoxDrawer: setEditingOverrideId supports dragging, validating/reverting, and deleting vertices', () => {
  const map = createMockMap();
  const drawer = new BoxDrawer(map);
  const ovPoly = [
    [-73.618, 45.502],
    [-73.617, 45.502],
    [-73.617, 45.503],
    [-73.618, 45.503],
    [-73.618, 45.502],
  ];
  drawer.setShadeOverrides([{ id: 'ov_clear_1', type: 'remove_canopy', polygon: ovPoly }]);
  drawer.setEditingOverrideId('ov_clear_1');

  assert.equal(drawer.activeEditTarget, 'override');
  assert.equal(drawer.handlesVisible, true);
  assert.equal(drawer.getUniqueVertexCount(), 4);

  let lastEdit = null;
  drawer.onOverridePolygonEdited = (id, poly, _bbox, meta) => {
    lastEdit = { id, poly, meta };
  };

  // Drag vertex 1 slightly east (valid)
  drawer.startVertexDrag(1, null, 'grabbing');
  drawer.onVertexDrag({ lng: -73.6168, lat: 45.502 });
  drawer.onVertexDragEnd();
  assert.equal(lastEdit.id, 'ov_clear_1');
  assert.ok(Math.abs(lastEdit.poly[1][0] - (-73.6168)) < 1e-6);

  // Drag vertex 1 into a blocked zone (invalid -> reverts)
  drawer.onValidateOverridePolygonEdit = () => ({ valid: false, message: 'Blocked by road buffer' });
  drawer.startVertexDrag(1, null, 'grabbing');
  drawer.onVertexDrag({ lng: -73.6160, lat: 45.502 });
  drawer.onVertexDragEnd();
  assert.equal(lastEdit.meta?.reverted, true);
  assert.ok(Math.abs(lastEdit.poly[1][0] - (-73.6168)) < 1e-6);

  // Delete vertex 2 (4 -> 3 vertices)
  drawer.onValidateOverridePolygonEdit = () => ({ valid: true });
  drawer.deletePolygonVertex(2);
  assert.equal(drawer.getUniqueVertexCount(), 3);

  // Exit edit mode restores panel target
  drawer.setEditingOverrideId(null);
  assert.equal(drawer.activeEditTarget, 'panel');

  // Viewing remove_canopy also displays already_cleared polygons (even while hovering/selecting a clearing)
  const clearedPoly = [
    [-73.619, 45.502],
    [-73.6182, 45.502],
    [-73.6182, 45.503],
    [-73.619, 45.503],
    [-73.619, 45.502],
  ];
  drawer.setShadeOverrides([
    { id: 'ov_clear_1', type: 'remove_canopy', polygon: ovPoly },
    { id: 'ov_already_1', type: 'already_cleared', polygon: clearedPoly },
    { id: 'ov_geo_1', type: 'to_geology', polygon: clearedPoly },
  ]);
  drawer.setVisibleOverrideType('remove_canopy');
  drawer.setHoveredOverrideId('ov_clear_1');
  const renderedTypes = map.getSource('draw-overrides-source').data.features.map((f) => f.properties.overrideType);
  assert.ok(renderedTypes.includes('remove_canopy'));
  assert.ok(renderedTypes.includes('already_cleared'));
  assert.ok(!renderedTypes.includes('to_geology'));
});

test('BoxDrawer: Shift+Click deletes panel vertex (disabling boxZoom) and togglePanelsMoveMode moves only panel shape', () => {
  const map = createMockMap();
  const container = document.createElement('div');
  let boxZoomDisabled = false;
  map.boxZoom = { disable: () => { boxZoomDisabled = true; } };
  const drawer = new BoxDrawer(map, container, () => {});
  assert.equal(boxZoomDisabled, true);

  const panelPoly = [
    [-73.619, 45.502],
    [-73.618, 45.502],
    [-73.618, 45.503],
    [-73.619, 45.503],
    [-73.619, 45.502],
  ];
  const ctxPoly = [
    [-73.621, 45.500],
    [-73.616, 45.500],
    [-73.616, 45.505],
    [-73.621, 45.505],
    [-73.621, 45.500],
  ];
  drawer.setSelection({ polygon: panelPoly, contextPolygon: ctxPoly });
  drawer.setHandlesVisible(true);
  assert.equal(drawer.getUniqueVertexCount(), 4);

  // Shift+Click firing BOTH map mousedown and draw-handles-hit mousedown with same originalEvent deletes ONLY 1 vertex
  const v1Pt = map.project(panelPoly[1]);
  const sharedOrigEvent = { shiftKey: true, ctrlKey: false, preventDefault() {} };
  map.trigger('mousedown', {
    point: { x: v1Pt.x + 2, y: v1Pt.y - 2 },
    lngLat: { lng: panelPoly[1][0], lat: panelPoly[1][1] },
    originalEvent: sharedOrigEvent,
    preventDefault() {}
  });
  map.trigger('mousedown', 'draw-handles-hit', {
    point: { x: v1Pt.x + 2, y: v1Pt.y - 2 },
    lngLat: { lng: panelPoly[1][0], lat: panelPoly[1][1] },
    features: [{ properties: { vertexIndex: 1 } }],
    originalEvent: sharedOrigEvent,
    preventDefault() {}
  });
  assert.equal(drawer.getUniqueVertexCount(), 3);

  // togglePanelsMoveMode moves only the panel polygon, leaving shadow border stationary
  const moved = drawer.togglePanelsMoveMode();
  assert.equal(moved, true);
  assert.equal(drawer.movePanelsOnly, true);
  const startLngLat = { lng: -73.6187, lat: 45.5027 };
  const endLngLat = { lng: -73.6177, lat: 45.5032 };
  map.trigger('mousedown', {
    point: map.project([startLngLat.lng, startLngLat.lat]),
    lngLat: startLngLat,
    originalEvent: { preventDefault() {} },
    preventDefault() {}
  });
  map.trigger('mousemove', {
    point: map.project([endLngLat.lng, endLngLat.lat]),
    lngLat: endLngLat,
    originalEvent: {}
  });
  drawer._finishShapeMove();

  // Panel moved by (+0.001, +0.0005), context border did NOT move
  assert.ok(Math.abs(drawer.currentPolygon[0][0] - (-73.618)) < 1e-6);
  assert.ok(Math.abs(drawer.currentPolygon[0][1] - 45.5025) < 1e-6);
  assert.equal(drawer.currentContextPolygon[0][0], ctxPoly[0][0]);
  assert.equal(drawer.currentContextPolygon[0][1], ctxPoly[0][1]);

  // Deleting the last panel area clears panels but preserves the shadow border (contextPolygon)
  drawer.removePolygonAt(0);
  assert.equal(drawer.currentPolygon, null);
  assert.equal(drawer.currentPolygons.length, 0);
  assert.ok(Array.isArray(drawer.currentContextPolygon));
  assert.equal(drawer.currentContextPolygon[0][0], ctxPoly[0][0]);
});



