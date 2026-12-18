/**
 * SparklineChart Component
 * SVG 24-hour solar power generation curve designed to sit flush on top of TimeScrubber
 * and morph upward from the scrubber bar with 4 stacked layers:
 *   1. Actual Power (filled with the scrubber's horizontal white -> dark-orange power gradient)
 *   2. Shade from Canopy (translucent green fill + dashed shell where non-zero)
 *   3. Shade from Geology / Terrain & Buildings (translucent slate fill + dashed shell where non-zero)
 *   4. Clear-Sky 100% Sunny Ceiling (dotted reference shell when cloud cover > 0%)
 */

import { interpolatePowerColor, computeDaylightWindow } from './TimeScrubber.js';

const LOSS_EPSILON_KW = 0.05;

/**
 * Builds an SVG path `d` string drawing only contiguous segments where `activeMask[i]` is true.
 * Returns empty string if no segments are active.
 */
export function buildMaskedShellPath(coords, activeMask) {
  if (!Array.isArray(coords) || coords.length < 2 || !Array.isArray(activeMask)) return '';
  const segments = [];
  let inRun = false;

  for (let i = 0; i < coords.length; i++) {
    const active = Boolean(activeMask[i]);
    if (active) {
      const [x, y] = coords[i];
      if (!inRun) {
        // Connect cleanly from previous point if available so shell meets the curve smoothly
        if (i > 0) {
          const [px, py] = coords[i - 1];
          segments.push(`M ${px.toFixed(1)},${py.toFixed(1)} L ${x.toFixed(1)},${y.toFixed(1)}`);
        } else {
          segments.push(`M ${x.toFixed(1)},${y.toFixed(1)}`);
        }
        inRun = true;
      } else {
        segments.push(`L ${x.toFixed(1)},${y.toFixed(1)}`);
      }
    } else if (inRun) {
      // Close smoothly down to the point where loss returns to zero
      const [x, y] = coords[i];
      segments.push(`L ${x.toFixed(1)},${y.toFixed(1)}`);
      inRun = false;
    }
  }

  return segments.join(' ');
}

export class SparklineChart {
  constructor(container, onSeek = () => {}) {
    this.container = container;
    this.onSeek = onSeek;
    this.timeseries = [];
    this.clearSkyTimeseries = null;
    this.width = 520;
    this.height = 80;
    this.maxPowerKw = 1.0;
    this.currentIndex = 0;
    this.windowStartIdx = 0;
    this.windowEndIdx = 0;
    this.currentScaleFactor = 1.0;
    this.isCollapsed = false;
    this.isLegendCollapsed = false;
    this.hasCanopyLoss = false;
    this.hasGeologyLoss = false;
    this.render();
  }

  render() {
    this.element = document.createElement('div');
    this.element.className = 'power-curve-panel';
    this.element.style.width = '100%';
    this.element.style.boxSizing = 'border-box';
    this.element.style.display = 'flex';
    this.element.style.flexDirection = 'column';
    this.element.style.gap = '0';
    this.element.style.padding = '0';
    this.element.style.marginBottom = '0';
    this.element.style.borderBottom = 'none';

    this.element.innerHTML = `
      <!-- Header hidden: power curve morphs directly out of the scrubber bar -->
      <div class="power-curve-header" style="display: none;">
        <button class="curve-collapse-btn" title="Toggle 24-Hour Power Curve"><svg class="curve-chevron-icon"></svg></button>
      </div>

      <!-- Morphing Chart Body (baseline y=height sits flush on the scrubber bar) -->
      <div class="power-curve-body" style="display: flex; flex-direction: column; width: 100%;">
        <div class="sparkline-wrapper" style="width: 100%; position: relative; cursor: pointer;">
          <svg class="sparkline-svg" viewBox="0 0 ${this.width} ${this.height}" preserveAspectRatio="none" style="width: 100%; height: ${this.height}px; display: block; overflow: visible;">
            <defs>
              <linearGradient id="powerGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#cbd5e1" stop-opacity="0" />
                <stop offset="50%" stop-color="#ea580c" stop-opacity="1" />
                <stop offset="100%" stop-color="#cbd5e1" stop-opacity="0" />
              </linearGradient>
              <linearGradient id="curveGlassSheen" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24" />
                <stop offset="65%" stop-color="#ffffff" stop-opacity="0.06" />
                <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
              </linearGradient>
              <linearGradient id="canopyLossGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#10b981" stop-opacity="0.34" />
                <stop offset="100%" stop-color="#059669" stop-opacity="0.14" />
              </linearGradient>
              <linearGradient id="geologyLossGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#475569" stop-opacity="0.30" />
                <stop offset="100%" stop-color="#334155" stop-opacity="0.12" />
              </linearGradient>
            </defs>

            <!-- Layer 3: Shade from Geology / Terrain & Buildings (top stacked layer) -->
            <polygon class="geology-loss-area" points="" fill="url(#geologyLossGradient)" style="display: none;" />
            <path class="geology-shell-line potential-line" d="" fill="none" stroke="#475569" stroke-width="1.4" stroke-dasharray="3,2.5" stroke-opacity="0.88" style="display: none;" />

            <!-- Layer 2: Shade from Canopy (middle stacked layer) -->
            <polygon class="canopy-loss-area" points="" fill="url(#canopyLossGradient)" style="display: none;" />
            <path class="canopy-shell-line" d="" fill="none" stroke="#059669" stroke-width="1.4" stroke-dasharray="3,2.5" stroke-opacity="0.90" style="display: none;" />

            <!-- Layer 1: Actual Power (bottom layer, seamless horizontal scrubber gradient + subtle glass sheen) -->
            <polygon class="chart-area" points="" fill="url(#powerGradient)" />
            <polygon class="chart-area-sheen" points="" fill="url(#curveGlassSheen)" />
            <path class="chart-line" d="" fill="none" stroke="#ea580c" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display: none;" />

            <!-- Layer 4: 100% Sunny Clear-Sky Ceiling (dotted shell when cloud cover > 0%) -->
            <polyline class="clear-sky-line" points="" fill="none" stroke="#0284c7" stroke-width="1.4" stroke-dasharray="2,3" stroke-opacity="0.78" style="display: none;" />

            <!-- Playhead Vertical Drop Line -->
            <line class="playhead-drop-line" x1="0" y1="0" x2="0" y2="0" stroke="#059669" stroke-width="1.4" stroke-dasharray="2,2" style="display: none;" />

            <!-- Playhead Line -->
            <line class="playhead-line" x1="0" y1="0" x2="0" y2="${this.height}" stroke="#ea580c" stroke-width="1.4" stroke-dasharray="2,2" stroke-opacity="0.8" style="display: none;" />

            <!-- Playhead Potential Dot -->
            <circle class="playhead-potential-dot" cx="0" cy="0" r="2.5" fill="#475569" stroke="#ffffff" stroke-width="1" style="display: none;" />

            <!-- Playhead Actual Dot -->
            <circle class="playhead-dot" cx="0" cy="0" r="3.2" fill="#ea580c" stroke="#ffffff" stroke-width="1.4" style="display: none;" />
          </svg>
        </div>
      </div>
    `;

    this.wrapper = this.element.querySelector('.sparkline-wrapper');
    this.curveHeader = this.element.querySelector('.power-curve-header');
    this.curveBody = this.element.querySelector('.power-curve-body');
    this.curveChevron = this.element.querySelector('.curve-chevron-icon');

    this.svg = this.element.querySelector('.sparkline-svg');
    this.powerGradientEl = this.element.querySelector('#powerGradient');
    this.area = this.element.querySelector('.chart-area');
    this.areaSheen = this.element.querySelector('.chart-area-sheen');
    this.line = this.element.querySelector('.chart-line');
    this.clearSkyLine = this.element.querySelector('.clear-sky-line');
    this.canopyLossArea = this.element.querySelector('.canopy-loss-area');
    this.canopyShellLine = this.element.querySelector('.canopy-shell-line');
    this.geologyLossArea = this.element.querySelector('.geology-loss-area');
    this.potentialLine = this.element.querySelector('.potential-line');
    this.playheadLine = this.element.querySelector('.playhead-line');
    this.playheadDot = this.element.querySelector('.playhead-dot');
    this.playheadPotentialDot = this.element.querySelector('.playhead-potential-dot');
    this.playheadDropLine = this.element.querySelector('.playhead-drop-line');

    this.curveHeader.addEventListener('click', () => {
      this.toggleCurveCollapse();
    });

    this.svg.addEventListener('click', (e) => {
      if (this.timeseries.length === 0) return;
      const rect = this.svg.getBoundingClientRect();
      if (rect.width <= 0) return;
      const clickX = e.clientX - rect.left;
      const pct = Math.max(0, Math.min(1, clickX / rect.width));
      const span = Math.max(0, this.windowEndIdx - this.windowStartIdx);
      const targetIndex = Math.round(this.windowStartIdx + pct * span);
      this.onSeek(targetIndex);
    });

    this.container.appendChild(this.element);
  }

  toggleCurveCollapse() {
    this.isCollapsed = !this.isCollapsed;
    if (this.curveBody) {
      this.curveBody.style.display = this.isCollapsed ? 'none' : 'flex';
    }
    if (this.curveChevron) {
      this.curveChevron.style.transform = this.isCollapsed ? 'rotate(180deg)' : 'rotate(0deg)';
    }
  }

  _updateHorizontalPowerGradient(powers, maxUnimpededKw) {
    if (!this.powerGradientEl || typeof this.powerGradientEl.innerHTML === 'undefined') return;
    const n = this.timeseries.length;
    if (n === 0) return;

    const startIdx = Math.max(0, this.windowStartIdx);
    const endIdx = Math.min(n - 1, Math.max(startIdx, this.windowEndIdx));
    const span = Math.max(0, endIdx - startIdx);
    const stopsCount = Math.max(2, Math.min(64, span + 1));
    const fillStops = [];
    for (let k = 0; k < stopsCount; k++) {
      const frac = stopsCount > 1 ? k / (stopsCount - 1) : 0;
      const idx = Math.min(endIdx, Math.round(startIdx + frac * span));
      const item = this.timeseries[idx];
      const pct = (frac * 100).toFixed(1);

      if (!item || item.is_daylight === false) {
        fillStops.push(`<stop offset="${pct}%" stop-color="#cbd5e1" stop-opacity="0" />`);
      } else {
        const ratio = maxUnimpededKw > 1e-6 ? Math.max(0, Math.min(1, powers[idx] / maxUnimpededKw)) : 0;
        const col = interpolatePowerColor(ratio);
        fillStops.push(`<stop offset="${pct}%" stop-color="${col}" stop-opacity="1" />`);
      }
    }
    this.powerGradientEl.innerHTML = fillStops.join('');
  }

  setData(timeseries, scaleFactor = 1.0, clearSkyTimeseries = null) {
    this.timeseries = timeseries || [];
    this.clearSkyTimeseries =
      Array.isArray(clearSkyTimeseries) && clearSkyTimeseries.length === this.timeseries.length
        ? clearSkyTimeseries
        : null;
    this.currentScaleFactor = scaleFactor;

    if (this.timeseries.length === 0) {
      this.windowStartIdx = 0;
      this.windowEndIdx = 0;
      this.line.setAttribute('d', '');
      this.line.setAttribute('points', '');
      this.line.style.display = 'none';
      this.area.setAttribute('points', '');
      if (this.areaSheen) this.areaSheen.setAttribute('points', '');
      if (this.clearSkyLine) this.clearSkyLine.style.display = 'none';
      if (this.potentialLine) {
        this.potentialLine.setAttribute('d', '');
        this.potentialLine.style.display = 'none';
      }
      if (this.geologyLossArea) this.geologyLossArea.style.display = 'none';
      if (this.canopyLossArea) this.canopyLossArea.style.display = 'none';
      if (this.canopyShellLine) {
        this.canopyShellLine.setAttribute('d', '');
        this.canopyShellLine.style.display = 'none';
      }
      this.playheadLine.style.display = 'none';
      this.playheadDot.style.display = 'none';
      if (this.playheadPotentialDot) this.playheadPotentialDot.style.display = 'none';
      if (this.playheadDropLine) this.playheadDropLine.style.display = 'none';
      return;
    }

    const powers = this.timeseries.map((d) => Math.max(0, (d.power_kw || 0.0) * scaleFactor));
    const potentials = this.timeseries.map((d, i) => {
      const rawPot = d.unshaded_power_kw !== undefined ? d.unshaded_power_kw : d.power_kw;
      return Math.max(powers[i], (rawPot || 0.0) * scaleFactor);
    });
    const canopyLosses = this.timeseries.map((d) => Math.max(0, (d.canopy_loss_kw || 0.0) * scaleFactor));

    const canopyTopKws = potentials.map((pot, i) => Math.min(pot, powers[i] + canopyLosses[i]));
    const geologyLosses = potentials.map((pot, i) => Math.max(0, pot - canopyTopKws[i]));

    const clearSkyPotentials = this.clearSkyTimeseries
      ? this.clearSkyTimeseries.map((d) => {
          const rawPot = d.unshaded_power_kw !== undefined ? d.unshaded_power_kw : d.power_kw;
          return Math.max(0, (rawPot || 0.0) * scaleFactor);
        })
      : [];

    this.hasCanopyLoss = canopyLosses.some((loss) => loss > LOSS_EPSILON_KW);
    this.hasGeologyLoss = geologyLosses.some((loss) => loss > LOSS_EPSILON_KW);

    const maxUnimpeded = Math.max(
      0,
      ...potentials,
      ...clearSkyPotentials
    );
    this.maxPowerKw = Math.max(1.0, maxUnimpeded, ...powers);

    const win = computeDaylightWindow(this.timeseries);
    this.windowStartIdx = win.startIdx;
    this.windowEndIdx = win.endIdx;
    const span = Math.max(1, this.windowEndIdx - this.windowStartIdx);

    // Sync Layer 1 horizontal fill gradient with the scrubber bar colors
    this._updateHorizontalPowerGradient(powers, maxUnimpeded || this.maxPowerKw);

    const padTop = 6;
    const baseY = this.height; // Flush with the top edge of the scrubber bar!
    const usableH = this.height - padTop;

    const actualCoords = [];
    const canopyTopCoords = [];
    const potentialCoords = [];
    const clearSkyCoords = this.clearSkyTimeseries ? [] : null;
    const actualActiveMask = [];
    const canopyActiveMask = [];
    const geologyActiveMask = [];

    for (let i = this.windowStartIdx; i <= this.windowEndIdx; i++) {
      const x = ((i - this.windowStartIdx) / span) * this.width;

      const yActual = baseY - (powers[i] / this.maxPowerKw) * usableH;
      actualCoords.push([x, yActual]);
      actualActiveMask.push(powers[i] > LOSS_EPSILON_KW);

      const yCanopy = baseY - (canopyTopKws[i] / this.maxPowerKw) * usableH;
      canopyTopCoords.push([x, yCanopy]);
      canopyActiveMask.push(canopyLosses[i] > LOSS_EPSILON_KW);

      const yPot = baseY - (potentials[i] / this.maxPowerKw) * usableH;
      potentialCoords.push([x, yPot]);
      geologyActiveMask.push(geologyLosses[i] > LOSS_EPSILON_KW);

      if (clearSkyCoords) {
        const yClear = baseY - (clearSkyPotentials[i] / this.maxPowerKw) * usableH;
        clearSkyCoords.push([x, yClear]);
      }
    }

    const toPtsStr = (arr) => arr.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const actualLineStr = toPtsStr(actualCoords);
    const canopyTopStr = toPtsStr(canopyTopCoords);
    const potentialStr = toPtsStr(potentialCoords);

    // Layer 1: Actual Power filled area + masked solid top stroke (omits flat zero/night line)
    const actualPath = buildMaskedShellPath(actualCoords, actualActiveMask);
    this.line.setAttribute('d', actualPath);
    this.line.setAttribute('points', actualLineStr);
    this.line.style.display = actualPath ? 'block' : 'none';
    const areaPts = `0,${baseY} ${actualLineStr} ${this.width},${baseY}`;
    this.area.setAttribute('points', areaPts);
    if (this.areaSheen) {
      this.areaSheen.setAttribute('points', areaPts);
    }

    // Layer 2: Shade from Canopy (fill + dashed top shell only where canopy loss > 0)
    if (this.canopyLossArea) {
      if (this.hasCanopyLoss) {
        const reversedActual = toPtsStr([...actualCoords].reverse());
        this.canopyLossArea.setAttribute('points', `${canopyTopStr} ${reversedActual}`);
        this.canopyLossArea.style.display = 'block';
      } else {
        this.canopyLossArea.setAttribute('points', '');
        this.canopyLossArea.style.display = 'none';
      }
    }
    if (this.canopyShellLine) {
      const canopyPath = this.hasCanopyLoss ? buildMaskedShellPath(canopyTopCoords, canopyActiveMask) : '';
      this.canopyShellLine.setAttribute('d', canopyPath);
      this.canopyShellLine.style.display = canopyPath ? 'block' : 'none';
    }

    // Layer 3: Shade from Geology / Terrain & Buildings (fill + dashed top shell only where geo loss > 0)
    if (this.geologyLossArea) {
      if (this.hasGeologyLoss) {
        const reversedCanopyTop = toPtsStr([...canopyTopCoords].reverse());
        this.geologyLossArea.setAttribute('points', `${potentialStr} ${reversedCanopyTop}`);
        this.geologyLossArea.style.display = 'block';
      } else {
        this.geologyLossArea.setAttribute('points', '');
        this.geologyLossArea.style.display = 'none';
      }
    }
    if (this.potentialLine) {
      const geoPath = this.hasGeologyLoss ? buildMaskedShellPath(potentialCoords, geologyActiveMask) : '';
      this.potentialLine.setAttribute('d', geoPath);
      this.potentialLine.setAttribute('points', potentialStr);
      this.potentialLine.style.display = geoPath ? 'block' : 'none';
    }

    // Layer 4: 100% Sunny Clear-Sky Ceiling (dotted shell when cloud cover > 0%)
    if (this.clearSkyLine) {
      const hasCloudDelta =
        clearSkyCoords &&
        clearSkyPotentials.some((cs, i) => cs - potentials[i] > LOSS_EPSILON_KW);
      if (hasCloudDelta) {
        this.clearSkyLine.setAttribute('points', toPtsStr(clearSkyCoords));
        this.clearSkyLine.style.display = 'block';
      } else {
        this.clearSkyLine.setAttribute('points', '');
        this.clearSkyLine.style.display = 'none';
      }
    }

    this.playheadLine.style.display = 'block';
    this.playheadDot.style.display = 'block';
    this.setPlayhead(this.currentIndex, scaleFactor);
  }

  setPlayhead(stepIndex, scaleFactor = 1.0) {
    if (this.timeseries.length === 0) return;
    const minIdx = Math.max(0, this.windowStartIdx);
    const maxIdx = Math.min(this.timeseries.length - 1, Math.max(minIdx, this.windowEndIdx));
    this.currentIndex = Math.max(minIdx, Math.min(stepIndex, maxIdx));
    this.currentScaleFactor = scaleFactor;
    const span = Math.max(1, maxIdx - minIdx);

    const x = ((this.currentIndex - minIdx) / span) * this.width;
    const m = this.timeseries[this.currentIndex];
    const power = Math.max(0, (m.power_kw || 0) * scaleFactor);
    const potential = Math.max(
      power,
      ((m.unshaded_power_kw !== undefined ? m.unshaded_power_kw : m.power_kw) || 0) * scaleFactor
    );

    const padTop = 6;
    const baseY = this.height;
    const usableH = this.height - padTop;

    const yActual = baseY - (power / this.maxPowerKw) * usableH;
    const yPot = baseY - (potential / this.maxPowerKw) * usableH;

    this.playheadLine.setAttribute('x1', x.toFixed(1));
    this.playheadLine.setAttribute('x2', x.toFixed(1));

    this.playheadDot.setAttribute('cx', x.toFixed(1));
    this.playheadDot.setAttribute('cy', yActual.toFixed(1));

    if (potential - power > LOSS_EPSILON_KW && this.playheadPotentialDot && this.playheadDropLine) {
      this.playheadPotentialDot.style.display = 'block';
      this.playheadPotentialDot.setAttribute('cx', x.toFixed(1));
      this.playheadPotentialDot.setAttribute('cy', yPot.toFixed(1));

      this.playheadDropLine.style.display = 'block';
      this.playheadDropLine.setAttribute('x1', x.toFixed(1));
      this.playheadDropLine.setAttribute('y1', yPot.toFixed(1));
      this.playheadDropLine.setAttribute('x2', x.toFixed(1));
      this.playheadDropLine.setAttribute('y2', yActual.toFixed(1));
    } else {
      if (this.playheadPotentialDot) this.playheadPotentialDot.style.display = 'none';
      if (this.playheadDropLine) this.playheadDropLine.style.display = 'none';
    }
  }
}
