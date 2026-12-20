import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDailyPowerCurveSvg,
  buildMonthlyProductionSvg,
  buildProfileReportHtml
} from '../src/utils/profileReport.js';
import { estimateSystemCost } from '../src/utils/costEstimator.js';

test('buildDailyPowerCurveSvg renders daylight-windowed SVG with kWh and peak kW', () => {
  const ts = [];
  for (let h = 0; h < 24; h++) {
    const isDay = h >= 8 && h <= 16;
    const kw = isDay ? Math.max(0, 12 * Math.sin(((h - 8) / 8) * Math.PI)) : 0;
    ts.push({
      timestamp: `2026-12-21T${String(h).padStart(2, '0')}:00:00`,
      solar_elevation_deg: isDay ? 15 : -10,
      power_kw: kw,
      canopy_loss_kw: isDay ? 1.5 : 0,
      geological_loss_kw: isDay ? 0.5 : 0,
      unshaded_power_kw: kw + (isDay ? 2.0 : 0)
    });
  }
  const html = buildDailyPowerCurveSvg(ts, { title: 'Winter Solstice', dateLabel: 'Dec 21' });
  assert.ok(html.includes('<svg'));
  assert.ok(html.includes('Winter Solstice'));
  assert.ok(html.includes('kWh</strong>/day'));
  assert.ok(html.includes('Peak <strong>12.0 kW</strong>'));
});

test('buildMonthlyProductionSvg renders 12-month production vs demand chart', () => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((label, i) => ({
    label,
    solarKwh: 500 + i * 100,
    loadKwh: 1200
  }));
  const svg = buildMonthlyProductionSvg(months);
  assert.ok(svg.includes('<svg'));
  assert.ok(svg.includes('Jan'));
  assert.ok(svg.includes('Dec'));
  // Ensure blue household demand bars have non-zero height when using loadKwh
  assert.ok(svg.includes('fill="#3b82f6"'));
  assert.ok(!svg.includes('height="0.0" rx="2.5" fill="#3b82f6"'));
});

test('buildProfileReportHtml includes all visuals, cost breakdown, and regulatory checks', () => {
  const lot = [
    [-74.270, 45.776],
    [-74.268, 45.776],
    [-74.268, 45.778],
    [-74.270, 45.778],
    [-74.270, 45.776]
  ];
  const est = estimateSystemCost({
    panelCount: 48,
    installedDcKw: 26.4,
    acCapacityKw: 20.0,
    contextPolygon: lot,
    shadeOverrides: [
      {
        type: 'remove_canopy',
        polygon: [[-74.2695, 45.7765], [-74.2690, 45.7765], [-74.2690, 45.7770], [-74.2695, 45.7770], [-74.2695, 45.7765]]
      }
    ]
  });

  const html = buildProfileReportHtml({
    profileName: 'Gore <Test> Lot',
    generatedAt: '2026-12-19',
    location: { name: 'Gore', region: 'Laurentides' },
    system: {
      panelCount: 48,
      installedDcKw: 26.4,
      acCapacityKw: 20.0,
      dcAcRatio: 1.32,
      deploymentMode: 'ground_mount'
    },
    estimate: est,
    overridesSummary: [{ label: 'Remove Canopy', color: '#ef4444', count: 1, areaM2: 2150 }],
    visuals: {
      siteOverview: 'data:image/jpeg;base64,AAA',
      winterSolarPotential: 'data:image/jpeg;base64,BBB1',
      winterSolarPotentialRefKwhM2: 2.35,
      summerSolarPotential: 'data:image/jpeg;base64,BBB2',
      summerSolarPotentialRefKwhM2: 7.82,
      potentialScale: 'colorblind',
      canopyGeology: 'data:image/jpeg;base64,CCC',
      winterShadows: [{ dataUrl: 'data:image/jpeg;base64,DDD', label: '12:00 PM', caption: 'AC Output: 11.2 kW' }],
      summerShadows: [{ dataUrl: 'data:image/jpeg;base64,EEE', label: '12:00 PM', caption: 'AC Output: 18.9 kW' }]
    }
  });

  assert.ok(html.includes('Gore &lt;Test&gt; Lot'));
  assert.ok(html.includes('data:image/jpeg;base64,AAA'));
  assert.ok(html.includes('data:image/jpeg;base64,BBB1'));
  assert.ok(html.includes('data:image/jpeg;base64,BBB2'));
  assert.ok(html.includes('2. Winter Solstice Solar Potential (Dec 21)'));
  assert.ok(html.includes('3. Summer Solstice Solar Potential (Jun 21)'));
  assert.ok(html.includes('Already Cleared'));
  assert.ok(html.includes('Planned Clearings'));
  assert.ok(html.includes('What the colors show:'));
  assert.ok(html.includes('What it is relative to:'));
  assert.ok(html.includes('2.35 kWh/m²'));
  assert.ok(html.includes('7.82 kWh/m²'));
  assert.ok(html.includes('Unverified — Québec GIS constraints data unavailable'));
  assert.ok(html.includes('/W DC net'));
  assert.ok(html.includes('data:image/jpeg;base64,DDD'));
  assert.ok(html.includes('data:image/jpeg;base64,EEE'));
  assert.ok(html.includes('Cost Breakdown &amp; 25-Year Financial Analysis'));
  assert.ok(html.includes('Hydro-Québec LogisVert Grant'));
  assert.ok(html.includes('Service Entrance Upgrade Likely'));
  assert.ok(html.includes('btn-download-html'));
  assert.ok(html.includes('Print / Save PDF'));
});
