import test from 'node:test';
import assert from 'node:assert/strict';
import { ShadowRenderer } from '../src/components/ShadowRenderer.js';
import { ShadowCanvasLayer } from '../src/components/ShadowCanvasLayer.js';
import {
  TERRAIN_SHADOW_WORD,
  CANOPY_SHADOW_WORD,
  SUN_PIXEL_WORD,
  SOLAR_POTENTIAL_LUT,
  SOLAR_POTENTIAL_COLORBLIND_LUT,
  GEOLOGY_LUT,
  CANOPY_HEIGHT_LUT,
  decodeSolarPotentialToImageData
} from '../src/utils/maskDecoder.js';
import { computeCloudWeightedSolarPotential } from '../src/utils/cloudModel.js';

test('ShadowRenderer instantiates and manages offscreen canvas', () => {
  const renderer = new ShadowRenderer();
  assert.ok(renderer);
  assert.equal(renderer.rows, 0);
  assert.equal(renderer.cols, 0);
});

test('ShadowRenderer renderMask handles single bitmask', () => {
  const renderer = new ShadowRenderer();
  // 10110010
  const b64 = Buffer.from([0b10110010]).toString('base64');
  const imgData = renderer.renderMask(b64, 1, 8);
  assert.ok(imgData);
  assert.equal(renderer.currentMaskBase64, b64);
});

test('ShadowRenderer renderMask handles dual-surface terrain and canopy', () => {
  const renderer = new ShadowRenderer();
  // Terrain: 11001100
  const tB64 = Buffer.from([0b11001100]).toString('base64');
  // Canopy:  10101010
  const cB64 = Buffer.from([0b10101010]).toString('base64');

  const result = renderer.renderMask(tB64, 1, 8, cB64);
  assert.ok(result);
  assert.equal(renderer.currentMaskBase64, tB64);
  assert.equal(renderer.currentCanopyBase64, cB64);
});

test('ShadowRenderer renderFullShade sets state and clears', () => {
  const renderer = new ShadowRenderer();
  renderer.renderFullShade(10, 10);
  assert.equal(renderer.currentMaskBase64, '__FULL_SHADE__');

  renderer.clear();
  assert.equal(renderer.currentMaskBase64, null);
  assert.equal(renderer.currentCanopyBase64, null);
});

test('ShadowCanvasLayer toggles visibility and preserves state across layer attach', () => {
  const layoutProps = {};
  const addedLayers = [];
  const sources = {};
  const mockMap = {
    getSource: (id) => sources[id] || null,
    addSource: (id, spec) => { sources[id] = { ...spec, setCoordinates: () => {} }; },
    getLayer: (id) => addedLayers.find((l) => l.id === id) || null,
    addLayer: (spec) => { addedLayers.push(spec); },
    setLayoutProperty: (id, prop, val) => { layoutProps[`${id}:${prop}`] = val; },
    triggerRepaint: () => {}
  };

  const layer = new ShadowCanvasLayer(mockMap);
  assert.equal(layer.isVisible(), true);

  layer.setVisible(false);
  assert.equal(layer.isVisible(), false);

  layer.setPatchBounds([-73.6, 45.5, -73.59, 45.51]);
  assert.equal(addedLayers.length, 1);
  assert.equal(addedLayers[0].layout.visibility, 'none');

  layer.setVisible(true);
  assert.equal(layer.isVisible(), true);
  assert.equal(layoutProps['shadow-canvas-layer:visibility'], 'visible');
});

test('SOLAR_POTENTIAL_LUT and SOLAR_POTENTIAL_COLORBLIND_LUT map 0->blue, 100->red, 255->transparent', () => {
  for (const [name, lut, scale] of [
    ['rainbow', SOLAR_POTENTIAL_LUT, 'rainbow'],
    ['colorblind', SOLAR_POTENTIAL_COLORBLIND_LUT, 'colorblind']
  ]) {
    const w0 = lut[0];
    const w100 = lut[100];
    assert.equal(lut[255], 0);
    const r0 = w0 & 0xFF;
    const b0 = (w0 >>> 16) & 0xFF;
    const r100 = w100 & 0xFF;
    const b100 = (w100 >>> 16) & 0xFF;
    assert.ok(b0 > r0, `${name} score 0 must be blue-dominant`);
    assert.ok(r100 > b100, `${name} score 100 must be red-dominant`);

    const imgData = decodeSolarPotentialToImageData(new Uint8Array([0, 50, 100, 255]), 2, 2, null, null, scale);
    const words = new Uint32Array(imgData.data.buffer);
    assert.equal(words[0], w0);
    assert.equal(words[2], w100);
    assert.equal(words[3], 0);
  }

  // Colorblind midpoint (50) must be neutral/achromatic (R ~= G ~= B) rather than green-dominant
  const w50Cb = SOLAR_POTENTIAL_COLORBLIND_LUT[50];
  const r50 = w50Cb & 0xFF;
  const g50 = (w50Cb >>> 8) & 0xFF;
  const b50 = (w50Cb >>> 16) & 0xFF;
  assert.ok(Math.abs(r50 - g50) < 20 && Math.abs(g50 - b50) < 20, 'colorblind midpoint must be neutral');

  // Cloud cover re-weighting scales relative to 0% cloud-cover clear-sky GHI (T_GHI(1.0) = 0.18)
  // with Hay-Davies anisotropic split (80% circumsolar directional, 20% isotropic dome)
  const sp = {
    direct_ratio_u8_b64: Buffer.from([100, 0, 255]).toString('base64'),
    diffuse_svf_u8_b64: Buffer.from([100, 80, 255]).toString('base64'),
    potential_u8_b64: Buffer.from([100, 16, 255]).toString('base64'),
    clear_sky_direct_wh_m2: 6000,
    clear_sky_diffuse_wh_m2: 1500
  };
  const clearGrid = computeCloudWeightedSolarPotential(sp, 0.0);
  const partlyGrid = computeCloudWeightedSolarPotential(sp, 0.5);
  const overcastGrid = computeCloudWeightedSolarPotential(sp, 1.0);
  assert.equal(clearGrid[0], 100);
  assert.equal(clearGrid[1], 16);
  assert.equal(clearGrid[2], 255);
  // Shaded pixel (direct=0, svf=80) gets only a modest isotropic dome boost at 50% clouds (16 -> 21, not 45+)
  assert.equal(partlyGrid[1], 21);
  // Unshaded pixel (direct=100, svf=100) at 100% overcast drops to 18% of clear-sky GHI; shaded pixel drops to 5
  assert.equal(overcastGrid[0], 18);
  assert.equal(overcastGrid[1], 5);
  assert.equal(overcastGrid[2], 255);
});

test('ShadowRenderer renderComposite stacks Geology, Canopy CHM, and Shadows cleanly', () => {
  const renderer = new ShadowRenderer();
  const geo = new Uint8Array([0, 128, 254, 255]); // 255 outside Shadow Box
  const chm = new Uint8Array([0, 20, 0, 0]);
  // 2x2 bitmask: first row shaded (0,0), second row unshaded (1,1) -> 0b00110000 = 0x30
  const maskB64 = Buffer.from([0b00110000]).toString('base64');

  const out = renderer.renderComposite({
    rows: 2,
    cols: 2,
    geologyBytes: geo,
    chmBytes: chm,
    shadowBase64: maskB64,
    shadowOpacity: 0.7
  });
  const words = new Uint32Array(out.data.buffer);
  // Pixel 2 is unshaded geology without canopy -> exact GEOLOGY_LUT[254]
  assert.equal(words[2], GEOLOGY_LUT[254]);
  // Pixel 3 is outside Shadow Box (255) and unshaded -> transparent (0)
  assert.equal(words[3], 0);
  // Pixel 0 is shaded geology -> darkened relative to pure GEOLOGY_LUT[0]
  assert.notEqual(words[0], GEOLOGY_LUT[0]);
  assert.notEqual(words[0], 0);
  // Pixel 1 has canopy (chm=20) + shadow -> green-shaded composite != pure CANOPY_HEIGHT_LUT[20]
  assert.notEqual(words[1], CANOPY_HEIGHT_LUT[20]);
  assert.notEqual(words[1], 0);
});
