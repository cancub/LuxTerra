import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_LEVELS,
  cloudDirectTransmittance,
  cloudGhiTransmittance,
  applyCloudCoverToSimulation,
  getCloudLevelInfo,
} from '../src/utils/cloudModel.js';

test('cloudModel exports 5 symbolic weather levels spanning 0% to 100%', () => {
  assert.equal(CLOUD_LEVELS.length, 5);
  assert.equal(CLOUD_LEVELS[0].pct, 0);
  assert.equal(CLOUD_LEVELS[4].pct, 100);
  assert.equal(getCloudLevelInfo(0.52).label, 'Partly Cloudy');
});

test('applyCloudCoverToSimulation preserves clear sky, enhances diffuse at 50%, and zeros direct beam at 100%', () => {
  const baseSim = {
    metadata: { time_step_minutes: 60, cloud_cover: 0.0 },
    daily_summary: { total_daily_kwh: 10.0, unshaded_daily_kwh: 12.0, peak_power_kw: 10.0 },
    timeseries: [
      {
        timestamp: '2026-06-21T11:00:00-04:00',
        solar_elevation_deg: 60.0,
        dni_w_m2: 800.0,
        dhi_w_m2: 120.0,
        incident_power_kw: 8.0,
        diffuse_power_kw: 2.0,
        geological_loss_kw: 1.0,
        canopy_loss_kw: 0.5,
        self_shading_loss_kw: 0.0,
        unshaded_power_kw: 10.0,
        power_kw: 8.5,
        is_daylight: true,
        is_diffuse_only: false,
      },
      {
        timestamp: '2026-06-21T12:00:00-04:00',
        solar_elevation_deg: 65.0,
        dni_w_m2: 820.0,
        dhi_w_m2: 125.0,
        incident_power_kw: 8.5,
        diffuse_power_kw: 2.1,
        geological_loss_kw: 0.5,
        canopy_loss_kw: 0.5,
        self_shading_loss_kw: 0.0,
        unshaded_power_kw: 10.6,
        power_kw: 9.6,
        is_daylight: true,
        is_diffuse_only: false,
      },
    ],
  };

  // Clear sky returns original reference unchanged
  assert.equal(applyCloudCoverToSimulation(baseSim, 0.0), baseSim);

  // Partly cloudy (50%): diffuse increases due to cloud scattering, direct & shadow losses decrease
  const sim50 = applyCloudCoverToSimulation(baseSim, 0.5);
  assert.ok(sim50.timeseries[0].diffuse_power_kw > baseSim.timeseries[0].diffuse_power_kw);
  assert.ok(sim50.timeseries[0].incident_power_kw < baseSim.timeseries[0].incident_power_kw * 0.4);
  assert.ok(sim50.timeseries[0].geological_loss_kw < baseSim.timeseries[0].geological_loss_kw * 0.4);

  // Heavy overcast (100%): zero direct beam, zero directional shadow losses, pure diffuse
  const sim100 = applyCloudCoverToSimulation(baseSim, 1.0);
  assert.equal(cloudDirectTransmittance(1.0), 0.0);
  assert.ok(Math.abs(cloudGhiTransmittance(1.0) - 0.18) < 1e-6);
  assert.equal(sim100.timeseries[0].incident_power_kw, 0.0);
  assert.equal(sim100.timeseries[0].geological_loss_kw, 0.0);
  assert.equal(sim100.timeseries[0].canopy_loss_kw, 0.0);
  assert.equal(sim100.timeseries[0].is_diffuse_only, true);
  assert.ok(sim100.timeseries[0].power_kw > 0.0);
  assert.ok(sim100.daily_summary.total_daily_kwh < sim50.daily_summary.total_daily_kwh);

  // Fully tree-shaded winter clearing (100% direct beam blocked) gets only the modest (~1.5x)
  // isotropic sky-dome diffuse boost at 50% clouds (blocking circumsolar halo) and drops below clear-sky at 100% clouds
  const shadedWinterSim = {
    metadata: { time_step_minutes: 60, cloud_cover: 0.0 },
    daily_summary: { total_daily_kwh: 1.2, unshaded_daily_kwh: 15.5, peak_power_kw: 1.2 },
    timeseries: [
      {
        timestamp: '2026-12-21T12:00:00-05:00',
        solar_elevation_deg: 20.4,
        dni_w_m2: 750.0,
        dhi_w_m2: 48.0,
        incident_power_kw: 14.3,
        diffuse_power_kw: 1.2,
        geological_loss_kw: 1.9,
        canopy_loss_kw: 12.4,
        self_shading_loss_kw: 0.0,
        unshaded_power_kw: 15.5,
        power_kw: 1.2,
        is_daylight: true,
        is_diffuse_only: false,
      },
    ],
  };
  const winter50 = applyCloudCoverToSimulation(shadedWinterSim, 0.5);
  const winter100 = applyCloudCoverToSimulation(shadedWinterSim, 1.0);
  assert.ok(winter50.timeseries[0].power_kw > 1.2 && winter50.timeseries[0].power_kw < 2.1);
  assert.ok(winter100.timeseries[0].power_kw < 1.2);

  // Cloud-adaptive row tilts interpolate per-row tilt angles and update table geometry + optimal_tilt_deg
  const simWithTilts = {
    ...baseSim,
    layout: {
      total_panels: 20,
      tables: [
        {
          table_id: 1,
          row_index: 0,
          panel_count: 10,
          tilt_deg: 40.0,
          slant_height_m: 4.56,
          depth_m: 3.49,
          center_wgs84: [-73.6175, 45.5032],
          corners_wgs84: [
            [-73.6176, 45.50318],
            [-73.6174, 45.50318],
            [-73.6174, 45.50322],
            [-73.6176, 45.50322],
          ],
        },
        {
          table_id: 2,
          row_index: 1,
          panel_count: 10,
          tilt_deg: 36.0,
          slant_height_m: 4.56,
          depth_m: 3.69,
          center_wgs84: [-73.6175, 45.5033],
          corners_wgs84: [
            [-73.6176, 45.50328],
            [-73.6174, 45.50328],
            [-73.6174, 45.50332],
            [-73.6176, 45.50332],
          ],
        },
      ],
      cloud_optimal_tilts: [
        { cloud_cover: 0.0, row_tilts: { 0: 40.0, 1: 36.0 }, avg_tilt_deg: 38.0, diffuse_gain_factor: 1.0 },
        { cloud_cover: 0.5, row_tilts: { 0: 24.0, 1: 20.0 }, avg_tilt_deg: 22.0, diffuse_gain_factor: 1.08 },
        { cloud_cover: 1.0, row_tilts: { 0: 4.0, 1: 2.0 }, avg_tilt_deg: 3.0, diffuse_gain_factor: 1.18 },
      ],
    },
  };
  const adapted75 = applyCloudCoverToSimulation(simWithTilts, 0.75);
  assert.equal(adapted75.daily_summary.optimal_tilt_deg, 12.5);
  assert.equal(adapted75.layout.tables[0].tilt_deg, 14.0);
  assert.equal(adapted75.layout.tables[1].tilt_deg, 11.0);
  assert.ok(adapted75.layout.tables[0].depth_m > simWithTilts.layout.tables[0].depth_m);
});
