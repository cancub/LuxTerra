import test from 'node:test';
import assert from 'node:assert/strict';

import { NewProfileWizard } from '../src/components/NewProfileWizard.js';

function createMockContainer() {
  const listeners = new Map();
  let html = '';
  const root = {
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val);
      listeners.clear();
    },
    querySelector(sel) {
      return root.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      // Minimal attribute / class matcher sufficient to verify rendered controls
      const matches = [];
      if (sel === '[data-open-subview]') {
        const re = /data-open-subview="([^"]+)"/g;
        let m;
        while ((m = re.exec(html))) {
          const val = m[1];
          matches.push({
            getAttribute: (a) => (a === 'data-open-subview' ? val : null),
            addEventListener: (ev, fn) => {
              listeners.set(`open:${val}:${ev}`, fn);
            }
          });
        }
      } else if (sel === '.wizard-btn-subscreen-back' && html.includes('wizard-btn-subscreen-back')) {
        matches.push({
          addEventListener: (ev, fn) => listeners.set(`back:${ev}`, fn)
        });
      } else if (sel === '.wizard-btn-step3-done' && html.includes('wizard-btn-step3-done')) {
        matches.push({
          addEventListener: (ev, fn) => listeners.set(`done:${ev}`, fn)
        });
      } else if (sel === '.wizard-btn-del-ov') {
        const re = /data-del-ov-id="([^"]+)"/g;
        let m;
        while ((m = re.exec(html))) {
          const id = m[1];
          matches.push({
            getAttribute: (a) => (a === 'data-del-ov-id' ? id : null),
            addEventListener: (ev, fn) => listeners.set(`delOv:${id}:${ev}`, fn)
          });
        }
      }
      return matches;
    },
    _trigger(key) {
      const fn = listeners.get(key);
      assert.ok(fn, `Expected listener for "${key}"`);
      fn({ stopPropagation() {} });
    }
  };
  return root;
}

test('NewProfileWizard Step 3 hub navigates across selection sub-screens and filters items by type', () => {
  const container = createMockContainer();
  const visibleTypes = [];
  const hoveredTypes = [];
  const overlayHistory = [];
  const overrides = [
    { id: 'geo1', type: 'to_geology', label: 'Geology', thumbnail: null, areaM2: 120 },
    { id: 'can1', type: 'remove_canopy', label: 'Removed', thumbnail: null, areaM2: 450 },
    { id: 'can2', type: 'remove_canopy', label: 'Removed', thumbnail: null, areaM2: 310 }
  ];

  const wizard = new NewProfileWizard({
    map: { on() {}, off() {}, getCanvas() { return { style: {} }; } },
    container,
    boxDrawer: {
      isDrawingActive: false,
      setVisibleOverrideType: (t) => visibleTypes.push(t),
      setHoveredSelectionType: (t) => hoveredTypes.push(t),
      setHoveredOverrideId: () => {}
    },
    onSetOverlays: (ov) => overlayHistory.push(ov),
    onGetOverrideCounts: () => ({
      geology: overrides.filter((o) => o.type === 'to_geology').length,
      alreadyCleared: overrides.filter((o) => o.type === 'already_cleared').length,
      canopy: overrides.filter((o) => o.type === 'remove_canopy').length
    }),
    onGetOverridesByType: (type) => overrides.filter((o) => o.type === type),
    onDeleteOverride: (id) => {
      const idx = overrides.findIndex((o) => o.id === id);
      if (idx >= 0) overrides.splice(idx, 1);
      wizard.refresh();
    },
    onGetPanelCount: () => 1,
    onGetPanelAreas: () => [{ index: 0, title: 'Panels', thumbnail: null, areaM2: 80 }]
  });

  wizard.isActive = true;
  wizard._enterStep3SelectionsHub();

  // Hub shows Step 3 of 6 and all 4 sub-screen entries
  assert.match(container.innerHTML, /Step 3 of 6/);
  assert.match(container.innerHTML, /data-open-subview="to_geology"/);
  assert.match(container.innerHTML, /data-open-subview="already_cleared"/);
  assert.match(container.innerHTML, /data-open-subview="remove_canopy"/);
  assert.match(container.innerHTML, /data-open-subview="panels"/);

  // Hovering a hub button highlights all locations of that type on the map
  container._trigger('open:remove_canopy:mouseenter');
  assert.equal(hoveredTypes[hoveredTypes.length - 1], 'remove_canopy');
  container._trigger('open:remove_canopy:mouseleave');
  assert.equal(hoveredTypes[hoveredTypes.length - 1], null);
  container._trigger('open:panels:mouseenter');
  assert.equal(hoveredTypes[hoveredTypes.length - 1], 'panels');
  container._trigger('open:panels:mouseleave');
  assert.equal(hoveredTypes[hoveredTypes.length - 1], null);

  // Drill into Clear Canopy
  container._trigger('open:remove_canopy:click');
  assert.equal(wizard.selectionSubView, 'remove_canopy');
  assert.equal(visibleTypes[visibleTypes.length - 1], 'remove_canopy');
  assert.match(container.innerHTML, /data-del-ov-id="can1"/);
  assert.match(container.innerHTML, /data-del-ov-id="can2"/);
  assert.doesNotMatch(container.innerHTML, /data-del-ov-id="geo1"/);

  // Delete one canopy clearing right inside the sub-screen
  container._trigger('delOv:can1:click');
  assert.equal(overrides.filter((o) => o.type === 'remove_canopy').length, 1);
  assert.doesNotMatch(container.innerHTML, /data-del-ov-id="can1"/);
  assert.match(container.innerHTML, /data-del-ov-id="can2"/);

  // Go Back to hub -> clears visibleOverrideType
  container._trigger('back:click');
  assert.equal(wizard.selectionSubView, null);
  assert.equal(visibleTypes[visibleTypes.length - 1], null);

  // Drill into Mark Buildings (Geology)
  container._trigger('open:to_geology:click');
  assert.equal(wizard.selectionSubView, 'to_geology');
  assert.equal(visibleTypes[visibleTypes.length - 1], 'to_geology');
  assert.match(container.innerHTML, /data-del-ov-id="geo1"/);
  assert.doesNotMatch(container.innerHTML, /data-del-ov-id="can2"/);

  // Back to hub and click Done -> advances to Step 4 (Pin Your House)
  container._trigger('back:click');
  container._trigger('done:click');
  assert.equal(wizard.step, 4);
  assert.match(container.innerHTML, /Step 4 of 6/);
  assert.match(container.innerHTML, /Pin Your House/);
});

test('NewProfileWizard.start shifts to winter solstice (2026-12-21) and sunny day (cloudCover=0)', () => {
  const container = createMockContainer();
  let activeDate = '2026-06-21';
  let activeCloudCover = 0.55;
  const wizard = new NewProfileWizard({
    container,
    map: null,
    boxDrawer: { setVisibleOverrideType: () => {} },
    onSetDate: async (d) => { activeDate = d; },
    onSetCloudCover: (c) => { activeCloudCover = c; }
  });
  wizard.start();
  assert.equal(activeDate, '2026-12-21');
  assert.equal(activeCloudCover, 0);
});
