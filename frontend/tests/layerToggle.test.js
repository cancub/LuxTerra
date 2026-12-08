import test from 'node:test';
import assert from 'node:assert/strict';
import { LayerToggle } from '../src/components/LayerToggle.js';

function createMockElement(tag = 'div') {
  const listeners = {};
  const classSet = new Set();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    disabled: false,
    title: '',
    textContent: '',
    _innerHTML: '',
    set innerHTML(val) {
      this._innerHTML = val;
    },
    get innerHTML() {
      return this._innerHTML;
    },
    classList: {
      add: (...cls) => cls.forEach((c) => classSet.add(c)),
      remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c);
          else classSet.add(c);
        } else if (force) classSet.add(c);
        else classSet.delete(c);
      },
      contains: (c) => classSet.has(c)
    },
    setAttribute: () => {},
    contains: (target) => target === el || children.includes(target),
    appendChild: (ch) => { children.push(ch); return ch; },
    addEventListener: (ev, fn) => {
      listeners[ev] = listeners[ev] || [];
      listeners[ev].push(fn);
    },
    dispatchEvent: (ev) => {
      const fns = listeners[ev.type] || [];
      fns.forEach((fn) => fn(ev));
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
  return el;
}

function buildMockDOM() {
  const buttons = [];
  const makeTileBtn = (attrs) => {
    const btn = createMockElement('button');
    btn.dataset = { ...attrs };
    const thumb = createMockElement('div');
    btn.querySelector = (sel) => (sel === '.layer-tile-thumb' ? thumb : null);
    buttons.push(btn);
    return btn;
  };
  const wrapper = createMockElement('div');
  const drawer = createMockElement('div');
  const primaryBtn = createMockElement('button');
  const primaryThumb = createMockElement('div');
  const mobileExpand = createMockElement('button');
  const labelsBtn = createMockElement('button');
  const geoBtn = makeTileBtn({ overlay: 'geology' });
  const canopyBtn = makeTileBtn({ overlay: 'canopy' });
  const shadowsBtn = makeTileBtn({ overlay: 'shadows' });
  const potentialBtn = makeTileBtn({ overlay: 'potential' });

  wrapper.querySelector = (sel) => {
    if (sel === '.layers-drawer') return drawer;
    if (sel === '.layers-primary-btn') return primaryBtn;
    if (sel === '.layers-primary-thumb') return primaryThumb;
    if (sel === '.layers-mobile-expand') return mobileExpand;
    if (sel === '[data-satellite-labels]') return labelsBtn;
    return null;
  };
  wrapper.querySelectorAll = (sel) => {
    if (sel === '[data-overlay]') return [geoBtn, canopyBtn, shadowsBtn, potentialBtn];
    return [];
  };

  return { wrapper, primaryBtn, primaryThumb, labelsBtn, geoBtn, canopyBtn, shadowsBtn, potentialBtn };
}

test('LayerToggle single-click toggles Map <-> Satellite and manages Shadow Box overlay mutual exclusivity', () => {
  const origDoc = global.document;
  const dom = buildMockDOM();
  global.document = {
    createElement: (tag) => (tag === 'img' ? createMockElement('img') : dom.wrapper),
    addEventListener: () => {}
  };
  try {
    const layoutProps = {};
    const mockMap = {
      getLayer: () => true,
      setLayoutProperty: (id, prop, val) => { layoutProps[`${id}:${prop}`] = val; },
      triggerRepaint: () => {}
    };
    const container = createMockElement('div');
    let latestLayer = null;
    let latestOverlays = null;

    const toggle = new LayerToggle(mockMap, container, {
      initialLayer: 'osm',
      onLayerChange: (l) => { latestLayer = l; },
      onOverlaysChange: (o) => { latestOverlays = o; }
    });

    // Primary thumbnail shows alternate layer (Satellite SVG when currently in Map)
    assert.ok(dom.primaryThumb.innerHTML.includes('#1e3a24'));
    assert.equal(toggle.getOverlays().shadows, true);

    // Before simulation, all Shadow Box overlay tiles are disabled
    assert.equal(dom.shadowsBtn.disabled, true);
    assert.equal(dom.potentialBtn.disabled, true);

    // Single click on primary button swaps osm -> esri
    dom.primaryBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.equal(latestLayer, 'esri');
    assert.equal(layoutProps['esri-layer:visibility'], 'visible');
    assert.ok(dom.primaryThumb.innerHTML.includes('#dbeafe')); // alternate is now Street

    // Enable simulation with Shadow Box + Canopy + Geology + Potential
    toggle.setOverlayAvailability({
      hasSim: true,
      hasContextBox: true,
      hasCanopy: true,
      hasGeology: true,
      hasPotential: true
    });
    assert.equal(dom.geoBtn.disabled, false);
    assert.equal(dom.canopyBtn.disabled, false);
    assert.equal(dom.shadowsBtn.disabled, false);
    assert.equal(dom.potentialBtn.disabled, false);

    // Geology + Canopy + Shadows are stackable
    dom.geoBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    dom.canopyBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.deepEqual(latestOverlays, { geology: true, canopy: true, shadows: true, potential: false });

    // Potential is mutually exclusive with Shadows/Geology/Canopy (auto-swaps cleanly)
    dom.potentialBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.deepEqual(latestOverlays, { geology: false, canopy: false, shadows: false, potential: true });

    // Clicking Geology turns Potential back off
    dom.geoBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.deepEqual(latestOverlays, { geology: true, canopy: false, shadows: false, potential: false });

    // Live satellite layer thumbnails replace SVG art when set and fall back when cleared
    toggle.setOverlayThumbnails({ geology: 'data:image/png;base64,AAA', shadows: 'data:image/png;base64,BBB' });
    assert.equal(dom.geoBtn.querySelector('.layer-tile-thumb').innerHTML, '');
    toggle.setOverlayThumbnails({});
    assert.ok(dom.geoBtn.querySelector('.layer-tile-thumb').innerHTML.includes('<svg'));

    // Primary button live preview updates and falls back cleanly
    toggle.setPrimaryThumbnail('data:image/png;base64,CCC');
    assert.equal(dom.primaryThumb.innerHTML, '');
    toggle.setPrimaryThumbnail(null);
    assert.ok(dom.primaryThumb.innerHTML.includes('#dbeafe'));

    // Satellite Labels default to on, enabled only in Satellite mode, and toggle both label layers
    assert.equal(toggle.satelliteLabels, true);
    assert.equal(dom.labelsBtn.disabled, false);
    assert.equal(layoutProps['esri-labels-roads-layer:visibility'], 'visible');
    assert.equal(layoutProps['esri-labels-places-layer:visibility'], 'visible');

    dom.labelsBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.equal(toggle.satelliteLabels, false);
    assert.equal(layoutProps['esri-labels-roads-layer:visibility'], 'none');
    assert.equal(layoutProps['esri-labels-places-layer:visibility'], 'none');

    dom.labelsBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    assert.equal(toggle.satelliteLabels, true);
    assert.equal(layoutProps['esri-labels-roads-layer:visibility'], 'visible');
    assert.equal(layoutProps['esri-labels-places-layer:visibility'], 'visible');

    toggle.setLayer('osm');
    assert.equal(dom.labelsBtn.disabled, true);
    assert.equal(layoutProps['esri-labels-roads-layer:visibility'], 'none');
    assert.equal(layoutProps['esri-labels-places-layer:visibility'], 'none');
  } finally {
    global.document = origDoc;
  }
});
