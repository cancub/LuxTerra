/**
 * PlaybackEngine Component
 * High-performance 60 FPS requestAnimationFrame playback loop with continuous 15 min/s - 1 h/s speed slider.
 */

import { openMobileExpandedPicker } from '../utils/mobilePicker.js';

export const MIN_SPEED_MIN_PER_SEC = 15;
export const MAX_SPEED_MIN_PER_SEC = 60;

export function formatPlaybackSpeed(minPerSec) {
  const val = Math.round(Math.max(MIN_SPEED_MIN_PER_SEC, Math.min(MAX_SPEED_MIN_PER_SEC, Number(minPerSec) || MIN_SPEED_MIN_PER_SEC)));
  if (val >= 60) return '1 h/s';
  return `${val} min/s`;
}

export class PlaybackEngine {
  constructor(container, onStep = () => {}, options = {}) {
    this.container = container;
    this.speedContainer = options.speedContainer || null;
    this.onStep = onStep;
    this.onVisualProgress = options.onVisualProgress || (() => {});

    this.isPlaying = false;
    this.hasSimulation = false;
    this.speedPreset = MIN_SPEED_MIN_PER_SEC; // continuous 15..60 min/s
    this.stepMinutes = 1;
    this.totalSteps = 1440;
    this.startStep = 0;
    this.endStep = 1439;
    this.currentStep = 0;
    this.fractionalStep = 0;
    this.lastFrameTime = 0;
    this.rafId = null;
    this.isSliding = false;

    this.render();
  }

  render() {
    this.element = document.createElement('div');
    this.element.className = 'playback-controls';
    this.element.style.display = 'inline-flex';
    this.element.style.alignItems = 'center';
    this.element.style.height = '30px';
    this.element.style.boxSizing = 'border-box';
    this.element.style.padding = '0';
    this.element.style.gap = '8px';

    this.element.innerHTML = `
      <button class="btn btn-sm btn-play" title="Play/Pause Simulation" style="height: 30px; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; padding: 0 10px;">
        <svg class="icon-play" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <polygon points="5 3 19 12 5 21 5 3"></polygon>
        </svg>
        <svg class="icon-pause" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="display: none;">
          <rect x="6" y="4" width="4" height="16"></rect>
          <rect x="14" y="4" width="4" height="16"></rect>
        </svg>
      </button>
      <button type="button" class="btn btn-sm mobile-speed-picker-btn" title="Time-lapse speed" aria-label="Time-lapse speed" aria-haspopup="dialog" aria-expanded="false">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="11" y1="2" x2="15" y2="2"></line>
          <line x1="13" y1="2" x2="13" y2="5"></line>
          <circle cx="13" cy="13" r="7.5"></circle>
          <polyline points="13 13 16.5 9.5"></polyline>
          <line x1="1.5" y1="9" x2="4.5" y2="9"></line>
          <line x1="1" y1="13" x2="3.5" y2="13"></line>
          <line x1="2" y1="17" x2="4.5" y2="17"></line>
        </svg>
      </button>
    `;

    this.speedBox = document.createElement('div');
    this.speedBox.className = 'speed-slider-box';
    this.speedBox.title = 'Playback speed (15 min/s – 1 h/s)';
    this.speedBox.innerHTML = `
      <div class="speed-slider-pill" style="display: none;">15 min/s</div>
      <div class="speed-slider-track-bg">
        <div class="speed-slider-fill"></div>
      </div>
      <input
        type="range"
        class="speed-slider"
        min="${MIN_SPEED_MIN_PER_SEC}"
        max="${MAX_SPEED_MIN_PER_SEC}"
        step="0.5"
        value="${this.speedPreset}"
        aria-label="Playback speed"
      />
    `;

    if (this.speedContainer) {
      this.speedContainer.appendChild(this.speedBox);
    } else {
      this.element.appendChild(this.speedBox);
    }

    this.playBtn = this.element.querySelector('.btn-play');
    this.iconPlay = this.element.querySelector('.icon-play');
    this.iconPause = this.element.querySelector('.icon-pause');
    this.mobileSpeedBtn = this.element.querySelector('.mobile-speed-picker-btn');
    this.speedSlider = this.speedBox.querySelector('.speed-slider');
    this.speedFill = this.speedBox.querySelector('.speed-slider-fill');
    this.speedPill = this.speedBox.querySelector('.speed-slider-pill');

    this.playBtn.addEventListener('click', () => this.togglePlay());

    if (this.mobileSpeedBtn) {
      this.mobileSpeedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.mobileSpeedBtn.disabled) return;
        const content = document.createElement('div');
        content.className = 'mobile-speed-picker-box';
        content.innerHTML = `
          <div class="mobile-speed-picker-header">
            <span class="mobile-speed-picker-title">Time-Lapse Speed</span>
            <span class="mobile-speed-picker-value">${formatPlaybackSpeed(this.speedPreset)}</span>
          </div>
          <input
            type="range"
            class="mobile-speed-picker-slider"
            min="${MIN_SPEED_MIN_PER_SEC}"
            max="${MAX_SPEED_MIN_PER_SEC}"
            step="0.5"
            value="${this.speedPreset}"
            aria-label="Time-lapse playback speed"
          />
        `;
        const valEl = content.querySelector('.mobile-speed-picker-value');
        const rangeEl = content.querySelector('.mobile-speed-picker-slider');
        this.mobileSpeedBtn.setAttribute('aria-expanded', 'true');
        this.mobileSpeedBtn.classList.add('active');
        const picker = openMobileExpandedPicker({
          anchorEl: this.mobileSpeedBtn,
          contentEl: content,
          onClose: () => {
            this.mobileSpeedBtn?.setAttribute('aria-expanded', 'false');
            this.mobileSpeedBtn?.classList.remove('active');
          }
        });
        rangeEl.addEventListener('input', (ev) => {
          const next = parseFloat(ev.target.value);
          this.setSpeed(next);
          if (valEl) valEl.textContent = formatPlaybackSpeed(this.speedPreset);
        });
        rangeEl.addEventListener('change', (ev) => {
          const next = parseFloat(ev.target.value);
          this.setSpeed(next);
          picker.close();
        });
      });
    }

    const showPill = () => {
      this.isSliding = true;
      this.syncSpeedUI();
    };
    const hidePill = () => {
      if (!this.isSliding) return;
      this.isSliding = false;
      this.syncSpeedUI();
    };

    if (this.speedSlider) {
      this.speedSlider.addEventListener('pointerdown', showPill);
      this.speedSlider.addEventListener('mousedown', showPill);
      this.speedSlider.addEventListener('touchstart', showPill, { passive: true });

      this.speedSlider.addEventListener('input', (e) => {
        this.isSliding = true;
        this.setSpeed(parseFloat(e.target.value));
      });
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerup', hidePill);
      window.addEventListener('pointercancel', hidePill);
      window.addEventListener('mouseup', hidePill);
      window.addEventListener('touchend', hidePill);
    }

    this.syncSpeedUI();
    this.container.appendChild(this.element);
  }

  syncSpeedUI() {
    const pct = ((this.speedPreset - MIN_SPEED_MIN_PER_SEC) / (MAX_SPEED_MIN_PER_SEC - MIN_SPEED_MIN_PER_SEC)) * 100;
    const clampedPct = Math.max(0, Math.min(100, pct));

    if (this.speedFill) {
      this.speedFill.style.width = `${clampedPct.toFixed(1)}%`;
    }
    if (this.speedSlider) {
      this.speedSlider.value = String(this.speedPreset);
    }
    if (this.speedPill) {
      this.speedPill.textContent = formatPlaybackSpeed(this.speedPreset);
      // Keep pill centered above the thumb within [10px .. width-10px]
      this.speedPill.style.left = `calc(10px + (100% - 20px) * ${(clampedPct / 100).toFixed(4)})`;
      this.speedPill.style.display = this.isSliding ? 'inline-flex' : 'none';
    }
  }

  setSimulationContext(totalSteps, stepMinutes = 1, startStep = 0, endStep = null) {
    this.hasSimulation = totalSteps > 0;
    this.totalSteps = totalSteps > 0 ? totalSteps : 1440;
    this.stepMinutes = stepMinutes > 0 ? stepMinutes : 1;
    this.startStep = Math.max(0, Math.min(this.totalSteps - 1, Number(startStep) || 0));
    this.endStep = Number.isFinite(Number(endStep))
      ? Math.max(this.startStep, Math.min(this.totalSteps - 1, Number(endStep)))
      : Math.max(0, this.totalSteps - 1);
  }

  setCurrentStep(stepIndex) {
    if (this.isPlaying && stepIndex === this.currentStep) {
      return;
    }
    this.currentStep = stepIndex;
    this.fractionalStep = stepIndex;
  }

  togglePlay() {
    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  play() {
    if (this.isPlaying || !this.hasSimulation || this.totalSteps <= 0) return;
    this.isPlaying = true;
    this.iconPlay.style.display = 'none';
    this.iconPause.style.display = 'block';
    this.playBtn.classList.add('btn-primary');

    this.lastFrameTime = performance.now();
    this.fractionalStep = Math.max(this.startStep, Math.min(this.endStep, this.currentStep));

    const tick = (now) => {
      if (!this.isPlaying) return;

      const deltaSec = Math.min(0.25, (now - this.lastFrameTime) / 1000.0);
      this.lastFrameTime = now;

      // Rate: speedPreset (sim minutes per real second) / stepMinutes (sim minutes per step)
      const stepsPerSec = this.speedPreset / this.stepMinutes;
      this.fractionalStep += deltaSec * stepsPerSec;

      const span = Math.max(1, this.endStep - this.startStep + 1);
      if (this.fractionalStep >= this.endStep + 1) {
        // Loop around smoothly within daylight window while preserving sub-step remainder
        this.fractionalStep = this.startStep + ((this.fractionalStep - this.startStep) % span);
      }

      const nextStep = Math.floor(this.fractionalStep);
      if (nextStep !== this.currentStep) {
        this.currentStep = nextStep;
        this.onStep(this.currentStep);
      }
      this.onVisualProgress(this.fractionalStep);

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  pause() {
    if (!this.isPlaying) return;
    this.isPlaying = false;
    this.iconPlay.style.display = 'block';
    this.iconPause.style.display = 'none';
    this.playBtn.classList.remove('btn-primary');

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setSpeed(speed) {
    const clamped = Math.max(MIN_SPEED_MIN_PER_SEC, Math.min(MAX_SPEED_MIN_PER_SEC, Number(speed) || MIN_SPEED_MIN_PER_SEC));
    this.speedPreset = clamped;
    this.syncSpeedUI();
  }

  setEnabled(enabled) {
    const isEnabled = Boolean(enabled);
    if (!isEnabled) {
      this.pause();
      this.isSliding = false;
      this.syncSpeedUI();
    }
    if (this.playBtn) this.playBtn.disabled = !isEnabled;
    if (this.speedSlider) this.speedSlider.disabled = !isEnabled;
    if (this.mobileSpeedBtn) this.mobileSpeedBtn.disabled = !isEnabled;
  }
}
