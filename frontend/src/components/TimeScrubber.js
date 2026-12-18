/**
 * TimeScrubber Component
 * 24-hour timeline scrubber slider with power-proportional track shading,
 * hover/drag-expanding 24-hour power curve (double-click to pin), and playback/weather controls.
 */

import { DEFAULT_TIMEZONE } from '../utils/stateStorage.js';
import { CLOUD_LEVELS, clampCloudCover, getCloudLevelInfo } from '../utils/cloudModel.js';
import { openMobileExpandedPicker } from '../utils/mobilePicker.js';

const TORONTO_TIME_FMT = new Intl.DateTimeFormat('fr-CA', {
  timeZone: DEFAULT_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const TORONTO_TICK_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: DEFAULT_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const NIGHT_COLOR = '#cbd5e1';

/**
 * Computes the [startIdx, endIdx] slice of a timeseries covering sunup to sundown
 * plus a dawn/dusk ambient twilight margin on each side.
 * @param {Array} timeseries
 * @param {number} twilightPadMinutes
 * @returns {{ startIdx: number, endIdx: number }}
 */
export function computeDaylightWindow(timeseries, twilightPadMinutes = 30) {
  if (!Array.isArray(timeseries) || timeseries.length === 0) {
    return { startIdx: 0, endIdx: 0 };
  }
  const n = timeseries.length;
  let firstDayIdx = -1;
  let lastDayIdx = -1;
  for (let i = 0; i < n; i++) {
    if (timeseries[i]?.is_daylight) {
      if (firstDayIdx === -1) firstDayIdx = i;
      lastDayIdx = i;
    }
  }
  if (firstDayIdx === -1) {
    return { startIdx: 0, endIdx: n - 1 };
  }

  let stepMinutes = 15;
  if (n >= 2 && timeseries[0]?.timestamp && timeseries[1]?.timestamp) {
    const dtMin = (new Date(timeseries[1].timestamp) - new Date(timeseries[0].timestamp)) / 60000;
    if (Number.isFinite(dtMin) && dtMin > 0) {
      stepMinutes = dtMin;
    }
  }
  const padSteps = Math.max(1, Math.round(twilightPadMinutes / stepMinutes));
  return {
    startIdx: Math.max(0, firstDayIdx - padSteps),
    endIdx: Math.min(n - 1, lastDayIdx + padSteps)
  };
}

/**
 * Interpolates a daylight scrubber color from white (0 = fully blocked / zero output)
 * through soft orange (0.5) to rich dark orange #ea580c (1.0 = full unimpeded sunny potential).
 * @param {number} ratio Value in [0, 1]
 * @returns {string} rgb(...) CSS color string
 */
export function interpolatePowerColor(ratio) {
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  let c0, c1, t;
  if (r <= 0.5) {
    c0 = [255, 255, 255]; // #ffffff (no power / fully shaded or heavily overcast)
    c1 = [251, 146, 60];  // #fb923c (moderate output)
    t = r * 2;
  } else {
    c0 = [251, 146, 60];  // #fb923c
    c1 = [234, 88, 12];   // #ea580c (full unimpeded sunny peak)
    t = (r - 0.5) * 2;
  }
  const red = Math.round(c0[0] + (c1[0] - c0[0]) * t);
  const green = Math.round(c0[1] + (c1[1] - c0[1]) * t);
  const blue = Math.round(c0[2] + (c1[2] - c0[2]) * t);
  return `rgb(${red}, ${green}, ${blue})`;
}

/**
 * Builds a CSS linear-gradient string for the 24-hour scrubber track where
 * daylight regions are shaded from white (blocked/cloudy) to dark orange (unimpeded sunny)
 * relative to the day's peak unimpeded clear-sky incident potential.
 */
export function computePowerTrackGradient(timeseries, clearSkyTimeseries = null, sampleCount = 64, startIdx = null, endIdx = null) {
  if (!Array.isArray(timeseries) || timeseries.length === 0) {
    return `linear-gradient(to right, ${NIGHT_COLOR} 0%, ${NIGHT_COLOR} 100%)`;
  }

  const refSeries =
    Array.isArray(clearSkyTimeseries) && clearSkyTimeseries.length === timeseries.length
      ? clearSkyTimeseries
      : timeseries;

  let maxUnimpededKw = 0;
  for (let i = 0; i < refSeries.length; i++) {
    const item = refSeries[i];
    if (!item) continue;
    const pot =
      item.unshaded_power_kw !== undefined && item.unshaded_power_kw !== null
        ? Number(item.unshaded_power_kw)
        : Number(item.power_kw || 0);
    if (Number.isFinite(pot) && pot > maxUnimpededKw) {
      maxUnimpededKw = pot;
    }
  }

  const n = timeseries.length;
  const win = (startIdx === null || endIdx === null)
    ? computeDaylightWindow(timeseries)
    : { startIdx: Math.max(0, startIdx), endIdx: Math.min(n - 1, endIdx) };
  const span = Math.max(0, win.endIdx - win.startIdx);
  const stopsCount = Math.max(2, Math.min(sampleCount, span + 1));
  const stops = [];

  for (let k = 0; k < stopsCount; k++) {
    const frac = stopsCount > 1 ? k / (stopsCount - 1) : 0;
    const idx = Math.min(win.endIdx, Math.round(win.startIdx + frac * span));
    const item = timeseries[idx];
    const pct = (frac * 100).toFixed(1);

    if (!item || !item.is_daylight) {
      stops.push(`${NIGHT_COLOR} ${pct}%`);
    } else if (maxUnimpededKw <= 1e-6) {
      stops.push(`${interpolatePowerColor(0)} ${pct}%`);
    } else {
      const actualKw = Math.max(0, Number(item.power_kw) || 0);
      const ratio = Math.max(0, Math.min(1, actualKw / maxUnimpededKw));
      stops.push(`${interpolatePowerColor(ratio)} ${pct}%`);
    }
  }

  return `linear-gradient(to right, ${stops.join(', ')})`;
}

export class TimeScrubber {
  constructor(container, onTimeChange = () => {}, options = {}) {
    this.container = container;
    this.onTimeChange = onTimeChange;
    this.onCloudCoverChange = options.onCloudCoverChange || (() => {});
    this.onCloudCoverCommit = options.onCloudCoverCommit || (() => {});
    this.cloudCover = clampCloudCover(options.initialCloudCover || 0.0);
    this.timeseries = [];
    this.clearSkyTimeseries = null;
    this.dailySummary = null;
    this.currentIndex = 0;
    this.windowStartIdx = 0;
    this.windowEndIdx = 0;

    this.isPowerCurveHovered = false;
    this.isPowerCurveDragging = false;
    this.isPowerCurvePinned = false;
    this.isPowerCurveEnabled = false;
    this.isCardEnabled = false;
    this.isHoverExpansionDisabled = false;
    this._hoverLeaveTimer = null;

    this.render();
  }

  render() {
    this.element = document.createElement('div');
    this.element.className = 'glass-panel timeline-panel';
    this.element.style.padding = '12px 18px';
    this.element.style.display = 'flex';
    this.element.style.flexDirection = 'column';
    this.element.style.gap = '8px';
    this.element.style.width = '100%';
    this.element.style.maxWidth = '660px';
    this.element.style.boxSizing = 'border-box';

    this.element.innerHTML = `
      <span class="time-readout scrubber-time-readout" style="font-family: var(--font-mono); font-size: 1.05rem; font-weight: 700; color: var(--accent-sun);">12:00</span>
      <button type="button" class="scrubber-pin-badge" title="Click to pin 24-hour power curve">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none">
          <path d="M16 3l5 5-3 3 1 5-2 2-4-4-5 5-1 1-1-1 5-5-4-4 2-2 5 1 3-3z"></path>
        </svg>
        <span>Pinned</span>
      </button>
      <div class="scrubber-hover-zone">
        <div class="scrubber-power-curve-drawer" aria-hidden="true">
          <div class="scrubber-power-curve-mount" id="scrubber-power-curve-mount" style="width: 100%;"></div>
        </div>

        <div class="slider-container" title="Drag to scrub · Double-click to pin 24-hour power curve" style="position: relative; width: 100%; height: 16px; display: flex; align-items: center;">
          <div class="sky-gradient-track" style="position: absolute; left: 0; right: 0; height: 8px; border-radius: 4px; background: linear-gradient(to right, #cbd5e1 0%, #cbd5e1 100%); pointer-events: none; z-index: 1; box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.16);"></div>
          <div class="timeline-thumb-visual" aria-hidden="true"></div>
          <input type="range" class="timeline-slider" min="0" max="1439" step="any" value="720" style="width: calc(100% + 18px); margin: 0 -9px; height: 16px; z-index: 3; cursor: pointer;" />
        </div>

        <div class="timeline-ticks" style="display: flex; justify-content: space-between; font-size: 0.72rem; font-family: var(--font-mono); color: var(--text-secondary); font-weight: 500;">
          <span>00:00</span>
          <span>04:00</span>
          <span>08:00</span>
          <span>12:00</span>
          <span>16:00</span>
          <span>20:00</span>
          <span>24:00</span>
        </div>
      </div>

      <div class="timeline-header" style="display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px; font-size: 0.85rem;">
        <button type="button" class="btn btn-sm scrubber-power-btn" title="Toggle Instantaneous AC Power breakdown" aria-pressed="false">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
          </svg>
          <span class="scrubber-power-label">0.0 kW</span>
        </button>
        <div class="cloud-indicators cloud-indicators-inline" role="group" aria-label="Cloud cover presets">
          ${CLOUD_LEVELS.map((lvl) => `
            <button type="button" class="cloud-indicator-btn" data-cloud-pct="${lvl.pct}" title="${lvl.label} (${lvl.pct}%)" aria-label="${lvl.label} (${lvl.pct}%)">
              ${lvl.icon}
            </button>
          `).join('')}
        </div>
        <button type="button" class="btn btn-sm mobile-cloud-picker-btn" title="Choose sky / sunniness" aria-label="Sunniness" aria-haspopup="dialog" aria-expanded="false"></button>
        <div class="playback-inline-mount" id="playback-controls-mount" style="display: inline-flex; align-items: center;"></div>
        <div class="speed-inline-mount" id="speed-slider-mount" style="display: inline-flex; align-items: center;"></div>
        <button type="button" class="btn btn-sm scrubber-date-btn" title="Choose simulation date" aria-haspopup="dialog" aria-expanded="false">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
            <line x1="16" y1="2" x2="16" y2="6"></line>
            <line x1="8" y1="2" x2="8" y2="6"></line>
            <line x1="3" y1="10" x2="21" y2="10"></line>
          </svg>
          <span class="scrubber-date-label">Jun 21</span>
        </button>
        <button type="button" class="btn btn-sm scrubber-mobile-edit-btn" title="Edit site profile" aria-label="Edit site profile">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 20h9"></path>
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
          </svg>
          <span>Edit</span>
        </button>
      </div>
    `;

    this.hoverZone = this.element.querySelector('.scrubber-hover-zone');
    this.powerCurveDrawer = this.element.querySelector('.scrubber-power-curve-drawer');
    this.pinBadge = this.element.querySelector('.scrubber-pin-badge');
    this.pinBadgeLabel = this.pinBadge?.querySelector('span') || null;
    this.powerCurveMount = this.element.querySelector('.scrubber-power-curve-mount');
    this.playbackMount = this.element.querySelector('.playback-inline-mount');
    this.speedMount = this.element.querySelector('.speed-inline-mount');
    this.timeReadout = this.element.querySelector('.time-readout');
    this.sliderContainer = this.element.querySelector('.slider-container');
    this.slider = this.element.querySelector('.timeline-slider');
    this.thumbVisual = this.element.querySelector('.timeline-thumb-visual');
    this.skyTrack = this.element.querySelector('.sky-gradient-track');
    this.ticksEl = this.element.querySelector('.timeline-ticks');
    this.powerBtn = this.element.querySelector('.scrubber-power-btn');
    this.powerLabel = this.element.querySelector('.scrubber-power-label');
    this.dateBtn = this.element.querySelector('.scrubber-date-btn');
    this.mobileEditBtn = this.element.querySelector('.scrubber-mobile-edit-btn');
    this.mobileCloudBtn = this.element.querySelector('.mobile-cloud-picker-btn');
    this.cloudIndicatorBtns = Array.from(this.element.querySelectorAll('.cloud-indicator-btn'));

    this.cloudIndicatorBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const pct = parseInt(btn.dataset.cloudPct, 10);
        this.setCloudCover(pct / 100, true, true);
      });
    });

    if (this.mobileCloudBtn) {
      this.mobileCloudBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.mobileCloudBtn.disabled) return;
        const activeInfo = getCloudLevelInfo(this.cloudCover);
        const content = document.createElement('div');
        content.className = 'mobile-cloud-picker-grid';
        content.innerHTML = CLOUD_LEVELS.map((lvl) => {
          const isActive = lvl.pct === activeInfo.pct;
          return `
            <button type="button" class="mobile-cloud-option-btn${isActive ? ' active' : ''}" data-cloud-pct="${lvl.pct}">
              <span class="mobile-cloud-option-icon">${lvl.icon}</span>
              <span class="mobile-cloud-option-label">${lvl.label}</span>
            </button>
          `;
        }).join('');
        this.mobileCloudBtn.setAttribute('aria-expanded', 'true');
        this.mobileCloudBtn.classList.add('active');
        const picker = openMobileExpandedPicker({
          anchorEl: this.mobileCloudBtn,
          contentEl: content,
          onClose: () => {
            this.mobileCloudBtn?.setAttribute('aria-expanded', 'false');
            this.mobileCloudBtn?.classList.remove('active');
          }
        });
        content.querySelectorAll('.mobile-cloud-option-btn').forEach((optBtn) => {
          optBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const pct = parseInt(optBtn.dataset.cloudPct, 10);
            this.setCloudCover(pct / 100, true, true);
            picker.close();
          });
        });
      });
    }

    this.updateCloudUI();

    this._bindPowerCurveExpansionEvents();

    this.slider.addEventListener('input', (e) => {
      const rawVal = Number(e.target.value);
      const minIdx = this.windowStartIdx;
      const maxIdx = Math.max(minIdx, this.windowEndIdx);
      this.currentIndex = Math.max(minIdx, Math.min(maxIdx, Math.round(rawVal)));
      this._updateThumbVisual(rawVal);
      this.updateDisplay();
      if (this.timeseries[this.currentIndex]) {
        this.onTimeChange(this.currentIndex, this.timeseries[this.currentIndex]);
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('keydown', (e) => {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) {
          return; // Don't intercept when user is typing in an input
        }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          if (!this.isCardEnabled || !this.timeseries || this.timeseries.length === 0) return;
          e.preventDefault();
          const delta = e.key === 'ArrowRight' ? 1 : -1;
          this.setStep(this.currentIndex + delta);
        }
      });
    }

    this.syncPowerCurveDrawerState();
    this.setCardEnabled(false);
    this.container.appendChild(this.element);
  }

  _bindPowerCurveExpansionEvents() {
    if (!this.hoverZone || !this.slider) return;

    this._lastTouchAt = 0;
    this.isSliderHovered = false;

    const isRecentTouch = () => (Date.now() - this._lastTouchAt) < 700;

    const onHoverEnter = () => {
      if (isRecentTouch() || this._isTouchDevice()) return;
      if (this._hoverLeaveTimer) {
        clearTimeout(this._hoverLeaveTimer);
        this._hoverLeaveTimer = null;
      }
      if (this.isHoverExpansionDisabled || !this.canExpandPowerCurve()) return;
      this.isPowerCurveHovered = true;
      this.syncPowerCurveDrawerState();
    };

    const onHoverLeave = () => {
      if (this._hoverLeaveTimer) clearTimeout(this._hoverLeaveTimer);
      this._hoverLeaveTimer = setTimeout(() => {
        this._hoverLeaveTimer = null;
        this.isPowerCurveHovered = false;
        this.isSliderHovered = false;
        this.syncPowerCurveDrawerState();
      }, 150);
    };

    const isPointerOverThumb = (e) => {
      if (!this.sliderContainer || !this.slider || !Number.isFinite(e?.clientX)) return false;
      const rect = this.sliderContainer.getBoundingClientRect();
      if (!rect || rect.width <= 0) return false;
      const min = Number(this.slider.min || 0);
      const max = Number(this.slider.max || 1439);
      const val = Number(this.slider.value || 0);
      const frac = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
      const thumbCenterX = rect.left + frac * rect.width;
      return Math.abs(e.clientX - thumbCenterX) <= 16;
    };

    const onSliderMove = (e) => {
      if (isRecentTouch() || this._isTouchDevice()) return;
      if (this._sliderLeaveTimer) {
        clearTimeout(this._sliderLeaveTimer);
        this._sliderLeaveTimer = null;
      }
      if (this.isHoverExpansionDisabled || !this.canExpandPowerCurve()) {
        if (this.isSliderHovered) {
          this.isSliderHovered = false;
          this.syncPowerCurveDrawerState();
        }
        return;
      }
      const nextHovered = isPointerOverThumb(e);
      if (nextHovered !== this.isSliderHovered) {
        this.isSliderHovered = nextHovered;
        this.syncPowerCurveDrawerState();
      }
    };

    const onSliderLeave = () => {
      if (this._sliderLeaveTimer) clearTimeout(this._sliderLeaveTimer);
      this._sliderLeaveTimer = setTimeout(() => {
        this._sliderLeaveTimer = null;
        if (this.isSliderHovered) {
          this.isSliderHovered = false;
          this.syncPowerCurveDrawerState();
        }
      }, 100);
    };

    this.hoverZone.addEventListener('mouseenter', onHoverEnter);
    this.hoverZone.addEventListener('mouseleave', onHoverLeave);
    this.pinBadge?.addEventListener('mouseenter', onHoverEnter);
    this.pinBadge?.addEventListener('mouseleave', onHoverLeave);
    this.sliderContainer?.addEventListener('mouseenter', onSliderMove);
    this.sliderContainer?.addEventListener('mousemove', onSliderMove);
    this.sliderContainer?.addEventListener('mouseleave', onSliderLeave);

    const startDrag = () => {
      if (!this.canExpandPowerCurve()) return;
      this.isPowerCurveDragging = true;
      this.syncPowerCurveDrawerState();
    };
    const endDrag = () => {
      if (!this.isPowerCurveDragging) return;
      this.isPowerCurveDragging = false;
      try {
        if (this.sliderContainer && !this.sliderContainer.matches(':hover')) {
          this.isSliderHovered = false;
        }
        if (this.hoverZone && !this.hoverZone.matches(':hover')) {
          this.isPowerCurveHovered = false;
        }
      } catch (_) {}
      this.syncPowerCurveDrawerState();
    };

    const clearHoverStates = () => {
      if (!this.isPowerCurveHovered && !this.isSliderHovered && !this.isPowerCurveDragging) return;
      this.isPowerCurveHovered = false;
      this.isSliderHovered = false;
      this.isPowerCurveDragging = false;
      this.syncPowerCurveDrawerState();
    };

    this.slider.addEventListener('pointerdown', startDrag);
    this.slider.addEventListener('mousedown', startDrag);
    this.slider.addEventListener('touchstart', startDrag, { passive: true });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('touchend', endDrag);
      window.addEventListener('blur', clearHoverStates);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', (e) => {
        if (this.element && !this.element.contains(e.target)) {
          clearHoverStates();
        }
      });
    }

    let touchStartX = null;
    let touchStartY = null;
    let touchSwipeHandled = false;

    const getTouchPoint = (e) => {
      const t = e?.touches?.[0] || e?.changedTouches?.[0];
      return t ? { x: t.clientX, y: t.clientY } : null;
    };

    const onTouchStartSwipe = (e) => {
      this._lastTouchAt = Date.now();
      const pt = getTouchPoint(e);
      if (!pt) return;
      touchStartX = pt.x;
      touchStartY = pt.y;
      touchSwipeHandled = false;
    };

    const onTouchMoveSwipe = (e) => {
      this._lastTouchAt = Date.now();
      if (touchStartY === null || touchSwipeHandled) return;
      const pt = getTouchPoint(e);
      if (!pt) return;
      const dx = pt.x - touchStartX;
      const dy = pt.y - touchStartY;
      // Horizontal scrubbing cancels vertical swipe-to-pin detection
      if (Math.abs(dx) > 12 && Math.abs(dx) >= Math.abs(dy)) {
        touchStartY = null;
        return;
      }
      if (dy <= -28 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        touchSwipeHandled = true;
        this.setPowerCurvePinned(true);
      } else if (this.isPowerCurvePinned && dy >= 28 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        touchSwipeHandled = true;
        this.setPowerCurvePinned(false);
      }
    };

    const onTouchEndSwipe = () => {
      this._lastTouchAt = Date.now();
      touchStartX = null;
      touchStartY = null;
      touchSwipeHandled = false;
    };

    this.hoverZone?.addEventListener('touchstart', onTouchStartSwipe, { passive: true });
    this.hoverZone?.addEventListener('touchmove', onTouchMoveSwipe, { passive: true });
    this.hoverZone?.addEventListener('touchend', onTouchEndSwipe, { passive: true });
    this.hoverZone?.addEventListener('touchcancel', onTouchEndSwipe, { passive: true });

    const onDoubleClick = (e) => {
      e.stopPropagation();
      if (this._isTouchDevice()) {
        return;
      }
      this.togglePowerCurvePinned();
    };
    this.sliderContainer?.addEventListener('dblclick', onDoubleClick);

    this.pinBadge?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePowerCurvePinned();
      if (!this.isPowerCurvePinned) {
        this.isPowerCurveHovered = false;
        this.isSliderHovered = false;
        this.isPowerCurveDragging = false;
        this.syncPowerCurveDrawerState();
      }
    });
  }

  setCardEnabled(enabled) {
    this.isCardEnabled = Boolean(enabled);
    if (this.element) {
      this.element.classList.toggle('is-disabled', !this.isCardEnabled);
      this.element.setAttribute('aria-disabled', String(!this.isCardEnabled));
    }
    if (this.slider) this.slider.disabled = !this.isCardEnabled;
    if (this.dateBtn) this.dateBtn.disabled = !this.isCardEnabled;
    if (this.mobileCloudBtn) this.mobileCloudBtn.disabled = !this.isCardEnabled;
    if (this.powerBtn) this.powerBtn.disabled = !this.isCardEnabled || !this.isPowerCurveEnabled;
    if (this.cloudIndicatorBtns) {
      this.cloudIndicatorBtns.forEach((btn) => {
        btn.disabled = !this.isCardEnabled;
      });
    }
    if (!this.isCardEnabled) {
      this.setPowerCurveEnabled(false);
    }
  }

  canExpandPowerCurve() {
    return Boolean(
      this.isCardEnabled &&
      this.isPowerCurveEnabled &&
      Array.isArray(this.timeseries) &&
      this.timeseries.length > 0
    );
  }

  setPowerCurveEnabled(enabled) {
    this.isPowerCurveEnabled = Boolean(enabled);
    if (!this.isPowerCurveEnabled) {
      this.isPowerCurveHovered = false;
      this.isSliderHovered = false;
      this.isPowerCurveDragging = false;
      this.isPowerCurvePinned = false;
    }
    this.syncPowerCurveDrawerState();
  }

  togglePowerCurvePinned() {
    if (!this.canExpandPowerCurve()) return;
    this.setPowerCurvePinned(!this.isPowerCurvePinned);
  }

  setPowerCurvePinned(pinned) {
    if (pinned && !this.canExpandPowerCurve()) return;
    this.isPowerCurvePinned = Boolean(pinned);
    this.syncPowerCurveDrawerState();
  }

  setHoverExpansionDisabled(disabled) {
    this.isHoverExpansionDisabled = Boolean(disabled);
    if (this.isHoverExpansionDisabled) {
      if (this._hoverLeaveTimer) {
        clearTimeout(this._hoverLeaveTimer);
        this._hoverLeaveTimer = null;
      }
      this.isPowerCurveHovered = false;
      this.isSliderHovered = false;
    }
    this.syncPowerCurveDrawerState();
  }

  _isTouchDevice() {
    const isCoarsePointer = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
    return Boolean(isCoarsePointer || (Date.now() - this._lastTouchAt) < 700);
  }

  syncPowerCurveDrawerState() {
    const expanded = this.canExpandPowerCurve() && Boolean(
      this.isPowerCurvePinned ||
      (!this.isHoverExpansionDisabled && this.isPowerCurveHovered) ||
      this.isPowerCurveDragging
    );
    if (this.powerCurveDrawer) {
      this.powerCurveDrawer.classList.toggle('is-expanded', expanded);
      this.powerCurveDrawer.classList.toggle('is-pinned', this.isPowerCurvePinned);
      this.powerCurveDrawer.setAttribute('aria-hidden', String(!expanded));
    }
    if (this.sliderContainer) {
      this.sliderContainer.classList.toggle('is-thumb-hovered', Boolean(!this.isHoverExpansionDisabled && this.isSliderHovered));
      this.sliderContainer.classList.toggle('is-thumb-dragging', Boolean(this.isPowerCurveDragging));
    }
    if (this.pinBadge) {
      const isInteractingWithSlider = (!this.isHoverExpansionDisabled && this.isSliderHovered) || this.isPowerCurveDragging;
      const showBadge = expanded && (this.isPowerCurvePinned || isInteractingWithSlider);
      this.pinBadge.classList.toggle('is-visible', showBadge);
      this.pinBadge.classList.toggle('is-hint', !this.isPowerCurvePinned);
      const isTouch = this._isTouchDevice();
      if (this.pinBadgeLabel) {
        this.pinBadgeLabel.textContent = this.isPowerCurvePinned
          ? 'Pinned'
          : (isTouch ? 'Swipe up to pin' : 'Double-click to pin');
      }
      this.pinBadge.title = this.isPowerCurvePinned
        ? (isTouch ? 'Pinned — swipe down or tap to unpin' : 'Pinned — click or double-click scrubber to unpin')
        : 'Click to pin 24-hour power curve';
    }
  }

  getPowerCurveMount() {
    return this.powerCurveMount;
  }

  getPlaybackMount() {
    return this.playbackMount;
  }

  getSpeedMount() {
    return this.speedMount;
  }

  getPowerButton() {
    return this.powerBtn;
  }

  setPowerValue(powerKw) {
    if (!this.powerLabel) return;
    const val = Number.isFinite(Number(powerKw)) ? Math.max(0, Number(powerKw)) : 0;
    this.powerLabel.textContent = `${val.toFixed(1)} kW`;
  }

  getDateButton() {
    return this.dateBtn;
  }

  getMobileEditButton() {
    return this.mobileEditBtn;
  }

  _updateTrackGradient() {
    if (!this.skyTrack) return;
    this.skyTrack.style.background = computePowerTrackGradient(
      this.timeseries,
      this.clearSkyTimeseries,
      64,
      this.windowStartIdx,
      this.windowEndIdx
    );
  }

  _updateTimelineTicks() {
    if (!this.ticksEl) return;
    if (!Array.isArray(this.timeseries) || this.timeseries.length === 0) {
      this.ticksEl.innerHTML = '<span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>';
      return;
    }
    const startIdx = this.windowStartIdx;
    const endIdx = Math.max(startIdx, this.windowEndIdx);
    const span = endIdx - startIdx;
    const tickCount = 5;
    const labels = [];
    for (let k = 0; k < tickCount; k++) {
      const idx = Math.min(endIdx, Math.round(startIdx + (k / (tickCount - 1)) * span));
      const ts = this.timeseries[idx]?.timestamp;
      labels.push(ts ? `<span>${TORONTO_TICK_FMT.format(new Date(ts))}</span>` : '<span>--:--</span>');
    }
    this.ticksEl.innerHTML = labels.join('');
  }

  setTimeseries(timeseries, dailySummary, clearSkyTimeseries = null) {
    this.timeseries = timeseries || [];
    this.clearSkyTimeseries = clearSkyTimeseries || null;
    this.dailySummary = dailySummary || null;

    if (this.timeseries.length === 0) {
      this.currentIndex = 0;
      this.windowStartIdx = 0;
      this.windowEndIdx = 0;
      this.slider.min = 0;
      this.slider.max = 0;
      this.slider.value = 0;
      this.timeReadout.textContent = '-- h --';
      this._updateTrackGradient();
      this._updateTimelineTicks();
      this.syncPowerCurveDrawerState();
      return;
    }

    const win = computeDaylightWindow(this.timeseries);
    this.windowStartIdx = win.startIdx;
    this.windowEndIdx = win.endIdx;
    this.slider.min = this.windowStartIdx;
    this.slider.max = this.windowEndIdx;
    this._updateTrackGradient();
    this._updateTimelineTicks();

    // Default to solar noon or middle daylight step
    const daylightIndices = this.timeseries
      .map((item, idx) => (item.is_daylight ? idx : -1))
      .filter(idx => idx !== -1);

    const midIndex = daylightIndices.length > 0
      ? daylightIndices[Math.floor(daylightIndices.length / 2)]
      : Math.floor((this.windowStartIdx + this.windowEndIdx) / 2);

    this.setStep(midIndex);
    this.syncPowerCurveDrawerState();
  }

  _updateThumbVisual(val) {
    if (!this.thumbVisual || !this.slider) return;
    const min = Number(this.slider.min || 0);
    const max = Number(this.slider.max || 1439);
    const num = Number.isFinite(Number(val)) ? Number(val) : min;
    const frac = max > min ? Math.max(0, Math.min(1, (num - min) / (max - min))) : 0;
    this.thumbVisual.style.left = `${(frac * 100).toFixed(4)}%`;
  }

  setVisualStep(fractionalIndex) {
    if (!this.slider || !this.timeseries || this.timeseries.length === 0) return;
    const minIdx = this.windowStartIdx;
    const maxIdx = Math.max(minIdx, this.windowEndIdx);
    const clamped = Math.max(minIdx, Math.min(maxIdx, Number(fractionalIndex) || minIdx));
    this.slider.value = clamped;
    this._updateThumbVisual(clamped);
  }

  setStep(index) {
    if (!this.timeseries || this.timeseries.length === 0) return;
    const minIdx = this.windowStartIdx;
    const maxIdx = Math.max(minIdx, this.windowEndIdx);
    const clamped = Math.max(minIdx, Math.min(maxIdx, index));
    this.currentIndex = clamped;
    this.slider.value = clamped;
    this._updateThumbVisual(clamped);
    this.updateDisplay();
    if (this.timeseries[clamped]) {
      this.onTimeChange(clamped, this.timeseries[clamped]);
    }
  }

  getCloudCover() {
    return this.cloudCover;
  }

  setCloudCover(fraction, notifyChange = false, notifyCommit = false) {
    this.cloudCover = clampCloudCover(fraction);
    if (this.cloudSlider) {
      this.cloudSlider.value = String(Math.round(this.cloudCover * 100));
    }
    this.updateCloudUI();
    if (notifyChange) {
      this.onCloudCoverChange(this.cloudCover);
    }
    if (notifyCommit) {
      this.onCloudCoverCommit(this.cloudCover);
    }
  }

  updateCloudUI() {
    const info = getCloudLevelInfo(this.cloudCover);
    if (this.cloudActiveIcon) this.cloudActiveIcon.innerHTML = info.icon;
    if (this.cloudActiveLabel) this.cloudActiveLabel.textContent = info.label;
    if (this.cloudActivePct) this.cloudActivePct.textContent = `${info.pct}%`;
    if (this.mobileCloudBtn) {
      this.mobileCloudBtn.innerHTML = info.icon;
      this.mobileCloudBtn.title = `Sunniness: ${info.label} (${info.pct}%)`;
    }
    if (this.cloudIndicatorBtns) {
      this.cloudIndicatorBtns.forEach((btn) => {
        const btnPct = parseInt(btn.dataset.cloudPct, 10);
        btn.classList.toggle('active', btnPct === info.pct || btnPct === CLOUD_LEVELS.reduce((best, l) =>
          Math.abs(l.pct - info.pct) < Math.abs(best.pct - info.pct) ? l : best, CLOUD_LEVELS[0]).pct);
      });
    }
  }

  updateTimeseriesInPlace(timeseries, dailySummary, clearSkyTimeseries = null) {
    this.timeseries = timeseries || [];
    if (clearSkyTimeseries !== undefined) {
      this.clearSkyTimeseries = clearSkyTimeseries;
    }
    this.dailySummary = dailySummary || null;
    if (this.timeseries.length > 0) {
      const win = computeDaylightWindow(this.timeseries);
      this.windowStartIdx = win.startIdx;
      this.windowEndIdx = win.endIdx;
      this.slider.min = this.windowStartIdx;
      this.slider.max = this.windowEndIdx;
      this.currentIndex = Math.max(this.windowStartIdx, Math.min(this.windowEndIdx, this.currentIndex));
      this.slider.value = this.currentIndex;
      this._updateThumbVisual(this.currentIndex);
      this._updateTrackGradient();
      this._updateTimelineTicks();
      this.updateDisplay();
    } else {
      this._updateTrackGradient();
      this._updateTimelineTicks();
    }
  }

  updateDisplay() {
    const item = this.timeseries[this.currentIndex];
    if (!item) return;

    const dt = new Date(item.timestamp);
    this.timeReadout.textContent = TORONTO_TIME_FMT.format(dt);
    this.setPowerValue(item.power_kw);
  }
}
