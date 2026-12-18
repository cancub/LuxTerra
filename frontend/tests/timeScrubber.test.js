import test from 'node:test';
import assert from 'node:assert/strict';

import {
  interpolatePowerColor,
  computePowerTrackGradient,
  computeDaylightWindow
} from '../src/components/TimeScrubber.js';
import { formatPlaybackSpeed } from '../src/components/PlaybackEngine.js';

test('formatPlaybackSpeed formats continuous 15..60 min/s range cleanly', () => {
  assert.equal(formatPlaybackSpeed(10), '15 min/s');
  assert.equal(formatPlaybackSpeed(15), '15 min/s');
  assert.equal(formatPlaybackSpeed(32.4), '32 min/s');
  assert.equal(formatPlaybackSpeed(60), '1 h/s');
  assert.equal(formatPlaybackSpeed(90), '1 h/s');
});

test('interpolatePowerColor maps 0 -> white and 1 -> dark orange', () => {
  assert.equal(interpolatePowerColor(0), 'rgb(255, 255, 255)');
  assert.equal(interpolatePowerColor(0.5), 'rgb(251, 146, 60)');
  assert.equal(interpolatePowerColor(1), 'rgb(234, 88, 12)');
});

test('computePowerTrackGradient shades daylight relative to clear-sky unimpeded peak', () => {
  const clearSky = [
    { is_daylight: false, power_kw: 0, unshaded_power_kw: 0 },
    { is_daylight: true, power_kw: 5, unshaded_power_kw: 5 },
    { is_daylight: true, power_kw: 10, unshaded_power_kw: 10 },
    { is_daylight: true, power_kw: 5, unshaded_power_kw: 5 },
    { is_daylight: false, power_kw: 0, unshaded_power_kw: 0 }
  ];

  // Unimpeded sunny day hits full dark orange at noon
  const sunnyGrad = computePowerTrackGradient(clearSky, clearSky, 5);
  assert.match(sunnyGrad, /#cbd5e1 0\.0%/);
  assert.match(sunnyGrad, /rgb\(234, 88, 12\) 50\.0%/);

  // Fully geology-blocked day (0 kW actual vs 10 kW unimpeded potential) renders white in daylight
  const blocked = clearSky.map((d) => ({ ...d, power_kw: 0 }));
  const blockedGrad = computePowerTrackGradient(blocked, clearSky, 5);
  assert.match(blockedGrad, /rgb\(255, 255, 255\) 50\.0%/);
  assert.doesNotMatch(blockedGrad, /rgb\(234, 88, 12\)/);

  // Heavy cloud day (10% of clear-sky peak) stays close to white, not bright orange
  const cloudy = clearSky.map((d) => ({ ...d, power_kw: d.power_kw * 0.1 }));
  const cloudyGrad = computePowerTrackGradient(cloudy, clearSky, 5);
  assert.doesNotMatch(cloudyGrad, /rgb\(234, 88, 12\)/);
  assert.match(cloudyGrad, /rgb\(254, 233, 216\) 50\.0%/);
});

test('computeDaylightWindow trims night and keeps 30m dawn/dusk twilight buffer', () => {
  const baseMs = Date.parse('2026-12-21T00:00:00-05:00');
  // 96 steps (15 min each), daylight from 07:30 (idx 30) to 16:15 (idx 65)
  const ts = Array.from({ length: 96 }, (_, i) => ({
    timestamp: new Date(baseMs + i * 15 * 60000).toISOString(),
    is_daylight: i >= 30 && i <= 65
  }));
  const win = computeDaylightWindow(ts, 30);
  assert.equal(win.startIdx, 28); // 07:00
  assert.equal(win.endIdx, 67);   // 16:45
});
