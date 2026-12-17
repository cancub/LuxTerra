/**
 * DateSelector Component
 * Inline full calendar card with Solstice/Equinox preset dropdown and Today shortcut.
 */

export class DateSelector {
  constructor(container, initialDate = '2026-06-21', onDateChange = () => {}, options = {}) {
    this.container = container;
    this.currentDate = initialDate; // YYYY-MM-DD
    this.onDateChange = onDateChange;
    this.onOpenChange = options.onOpenChange || (() => {});

    // View state for the calendar
    const [y, m] = initialDate.split('-').map(Number);
    this.viewYear = y;
    this.viewMonth = m - 1; // 0-indexed

    this.render();
  }

  render() {
    this.wrapper = document.createElement('div');
    this.wrapper.className = 'glass-panel date-selector-card';
    this.wrapper.style.padding = '12px 14px';
    this.wrapper.style.width = '280px';
    this.wrapper.style.boxSizing = 'border-box';
    this.wrapper.style.userSelect = 'none';
    this.wrapper.style.display = 'flex';
    this.wrapper.style.flexDirection = 'column';

    this.wrapper.innerHTML = `
      <div class="calendar-header" style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px;">
        <button class="glaze-nav-btn cal-prev-month" title="Previous Month" style="padding: 2px 8px; height: 26px;">‹</button>
        <span class="cal-month-year" style="font-weight: 700; font-size: 0.88rem; color: var(--text-primary);">June 2026</span>
        <div style="display: flex; align-items: center; gap: 4px;">
          <button class="glaze-nav-btn cal-next-month" title="Next Month" style="padding: 2px 8px; height: 26px;">›</button>
          <button class="glaze-nav-btn cal-mobile-close" title="Close Calendar" aria-label="Close Calendar" style="padding: 2px 7px; height: 26px;">✕</button>
        </div>
      </div>

      <div class="calendar-weekdays" style="display: grid; grid-template-columns: repeat(7, 1fr); text-align: center; font-size: 0.7rem; font-weight: 600; color: var(--text-muted); margin-bottom: 6px;">
        <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
      </div>

      <div class="calendar-days-grid" style="display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; text-align: center; font-size: 0.76rem;">
        <!-- Days populated dynamically -->
      </div>

      <div class="calendar-quick-actions" style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border-card); font-size: 0.72rem;">
        <button class="btn btn-sm cal-shortcut-today" style="font-size: 0.72rem; height: 28px; padding: 0 10px; flex-shrink: 0;">Today</button>
        <select class="solstice-dropdown sleek-presets-select" title="Astronomical Presets" style="height: 28px; flex: 1; min-width: 0; box-sizing: border-box; font-size: 0.74rem;">
          <option value="" disabled selected>Solstice &amp; Equinox...</option>
          <option value="2026-06-21">Summer Solstice (Jun 21)</option>
          <option value="2026-09-22">Fall Equinox (Sep 22)</option>
          <option value="2026-12-21">Winter Solstice (Dec 21)</option>
          <option value="2026-03-20">Spring Equinox (Mar 20)</option>
        </select>
      </div>
    `;

    this.dropdown = this.wrapper.querySelector('.solstice-dropdown');
    this.monthYearLabel = this.wrapper.querySelector('.cal-month-year');
    this.daysGrid = this.wrapper.querySelector('.calendar-days-grid');

    this.dropdown.addEventListener('change', (e) => {
      if (e.target.value) {
        this.setDate(e.target.value);
        this.dropdown.value = '';
      }
    });

    this.wrapper.querySelector('.cal-prev-month').addEventListener('click', (e) => {
      e.stopPropagation();
      this.shiftMonth(-1);
    });

    this.wrapper.querySelector('.cal-next-month').addEventListener('click', (e) => {
      e.stopPropagation();
      this.shiftMonth(1);
    });

    this.wrapper.querySelector('.cal-shortcut-today').addEventListener('click', (e) => {
      e.stopPropagation();
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      this.setDate(`${y}-${m}-${d}`);
    });

    this.wrapper.querySelector('.cal-mobile-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closePopover();
    });

    this.renderCalendarDays();
    this.container.appendChild(this.wrapper);
  }

  getFormattedShortDate() {
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const parts = (this.currentDate || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return this.currentDate;
    return `${shortMonths[parts[1] - 1] || 'Jun'} ${parts[2]}`;
  }

  _syncTriggerLabels() {
    const shortDate = this.getFormattedShortDate();
    if (this.mobilePillBtn) {
      this.mobilePillBtn.textContent = `${shortDate} ▾`;
    }
    if (this.triggerBtn) {
      const lbl = this.triggerBtn.querySelector('.scrubber-date-label');
      if (lbl) {
        lbl.textContent = shortDate;
      } else {
        this.triggerBtn.textContent = shortDate;
      }
    }
  }

  attachTriggerButton(btn, anchorEl = null) {
    this.triggerBtn = btn || null;
    this.anchorEl = anchorEl || btn || null;
    this._syncTriggerLabels();
    if (this.triggerBtn) {
      this.triggerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.togglePopover();
      });
    }
  }

  setMobilePillButton(btn) {
    if (this.wrapper.classList.contains('mobile-open') || this.wrapper.classList.contains('is-open')) {
      this.closePopover();
    }
    this.mobilePillBtn = btn || null;
    this._syncTriggerLabels();
  }

  _positionPopover() {
    if (!this.wrapper || typeof window === 'undefined') return;
    const isSmallScreen = window.innerWidth <= 768 || window.innerHeight <= 500;
    if (isSmallScreen) {
      this.wrapper.style.left = '';
      this.wrapper.style.right = '';
      this.wrapper.style.bottom = '';
      this.wrapper.style.top = '';
      return;
    }

    const anchor = this.anchorEl || this.triggerBtn;
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return;
    const rect = anchor.getBoundingClientRect();
    const cardWidth = 280;
    const bottomPx = Math.max(16, Math.round(window.innerHeight - rect.top + 10));
    const preferredLeft = this.triggerBtn && typeof this.triggerBtn.getBoundingClientRect === 'function'
      ? this.triggerBtn.getBoundingClientRect().right - cardWidth
      : rect.right - cardWidth;
    const clampedLeft = Math.max(12, Math.min(window.innerWidth - cardWidth - 12, Math.round(preferredLeft)));

    this.wrapper.style.left = `${clampedLeft}px`;
    this.wrapper.style.right = 'auto';
    this.wrapper.style.bottom = `${bottomPx}px`;
    this.wrapper.style.top = 'auto';
  }

  togglePopover() {
    if (this.wrapper.classList.contains('is-open') || this.wrapper.classList.contains('mobile-open')) {
      this.closePopover();
    } else {
      this.openPopover();
    }
  }

  openPopover() {
    if (this.wrapper.parentElement !== document.body) {
      document.body.appendChild(this.wrapper);
    }
    this.wrapper.classList.add('is-open');
    this.triggerBtn?.classList.add('active');
    this.triggerBtn?.setAttribute('aria-expanded', 'true');
    this.mobilePillBtn?.classList.add('active');
    this._positionPopover();
    this.onOpenChange(true);

    if (!this._outsideClickHandler && typeof document !== 'undefined') {
      this._outsideClickHandler = (e) => {
        if (this.wrapper.contains(e.target)) return;
        if (this.triggerBtn && this.triggerBtn.contains(e.target)) return;
        if (this.mobilePillBtn && this.mobilePillBtn.contains(e.target)) return;
        this.closePopover();
      };
      this._escapeHandler = (e) => {
        if (e.key === 'Escape') {
          this.closePopover();
        }
      };
      document.addEventListener('pointerdown', this._outsideClickHandler, true);
      window.addEventListener('keydown', this._escapeHandler);
    }
  }

  closePopover() {
    this.wrapper.classList.remove('is-open');
    this.wrapper.classList.remove('mobile-open');
    this.triggerBtn?.classList.remove('active');
    this.triggerBtn?.setAttribute('aria-expanded', 'false');
    this.mobilePillBtn?.classList.remove('active');
    if (this._outsideClickHandler && typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', this._outsideClickHandler, true);
      this._outsideClickHandler = null;
    }
    if (this._escapeHandler && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._escapeHandler);
      this._escapeHandler = null;
    }
    if (this.container && this.wrapper.parentElement !== this.container) {
      this.container.appendChild(this.wrapper);
    }
    this.onOpenChange(false);
  }

  toggleMobilePopover() {
    this.togglePopover();
  }

  closeMobilePopover() {
    this.closePopover();
  }

  shiftMonth(delta) {
    this.viewMonth += delta;
    if (this.viewMonth < 0) {
      this.viewMonth = 11;
      this.viewYear -= 1;
    } else if (this.viewMonth > 11) {
      this.viewMonth = 0;
      this.viewYear += 1;
    }
    this.renderCalendarDays();
  }

  renderCalendarDays() {
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    this.monthYearLabel.textContent = `${monthNames[this.viewMonth]} ${this.viewYear}`;
    this.daysGrid.innerHTML = '';

    const firstDayIndex = new Date(this.viewYear, this.viewMonth, 1).getDay();
    const daysInMonth = new Date(this.viewYear, this.viewMonth + 1, 0).getDate();

    for (let i = 0; i < firstDayIndex; i++) {
      const emptyCell = document.createElement('div');
      emptyCell.style.padding = '5px';
      this.daysGrid.appendChild(emptyCell);
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const dayCell = document.createElement('button');
      dayCell.className = 'btn btn-sm cal-day-btn';
      dayCell.style.display = 'flex';
      dayCell.style.alignItems = 'center';
      dayCell.style.justifyContent = 'center';
      dayCell.style.padding = '5px 0';
      dayCell.style.width = '100%';
      dayCell.style.borderRadius = '6px';
      dayCell.style.fontSize = '0.75rem';
      dayCell.style.fontFamily = 'var(--font-mono)';
      dayCell.textContent = day;

      const cellDateStr = `${this.viewYear}-${String(this.viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

      if (cellDateStr === this.currentDate) {
        dayCell.classList.add('active');
        dayCell.style.background = 'var(--accent-sun, #ea580c)';
        dayCell.style.color = '#ffffff';
        dayCell.style.fontWeight = '700';
        dayCell.style.boxShadow = '0 2px 10px rgba(234, 88, 12, 0.4)';
      } else {
        dayCell.style.background = 'transparent';
        dayCell.style.border = '1px solid transparent';
        dayCell.style.color = 'var(--text-primary)';
      }

      dayCell.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setDate(cellDateStr);
      });

      this.daysGrid.appendChild(dayCell);
    }
  }

  setDate(newDate, triggerCallback = true) {
    this.closePopover();
    const [y, m] = newDate.split('-').map(Number);
    this.viewYear = y;
    this.viewMonth = m - 1;
    if (this.currentDate === newDate) {
      this.renderCalendarDays();
      this._syncTriggerLabels();
      return;
    }
    this.currentDate = newDate;

    this.renderCalendarDays();
    this._syncTriggerLabels();

    if (triggerCallback) {
      this.onDateChange(newDate);
    }
  }

  getDate() {
    return this.currentDate;
  }
}
