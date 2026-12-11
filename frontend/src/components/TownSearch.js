/**
 * TownSearch Component
 * Top-center search pill for finding Quebec towns/municipalities and zooming the map to them.
 */

import { searchQuebecTowns } from '../services/quebecGeocoder.js';

export class TownSearch {
  /**
   * @param {HTMLElement} container
   * @param {{ onSelectTown?: (place: Object) => void, searchFn?: Function }} options
   */
  constructor(container, options = {}) {
    this.container = container;
    this.onSelectTown = options.onSelectTown || (() => {});
    this.onLocateMe = options.onLocateMe || null;
    this.searchFn = options.searchFn || searchQuebecTowns;

    this.results = [];
    this.activeIndex = -1;
    this.isLoading = false;
    this.isOpen = false;
    this.lastQuery = '';
    this.debounceTimer = null;
    this.abortController = null;

    this._onDocumentClick = this._onDocumentClick.bind(this);
    this.render();
    this.bindEvents();
  }

  render() {
    this.container.innerHTML = `
      <div class="town-search-wrapper" id="town-search-wrapper">
        <div class="glass-panel town-search-pill">
          <svg class="town-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input
            type="text"
            id="town-search-input"
            class="town-search-input"
            placeholder="Search Quebec address or town..."
            autocomplete="off"
            spellcheck="false"
            aria-label="Search for an address or town in Quebec"
            aria-autocomplete="list"
            aria-controls="town-search-results"
            aria-expanded="false"
          />
          <span class="town-search-spinner hidden" id="town-search-spinner" aria-hidden="true"></span>
          <button
            type="button"
            id="town-search-clear"
            class="town-search-clear hidden"
            title="Clear search"
            aria-label="Clear search"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
          <button
            type="button"
            id="town-search-locate"
            class="town-search-locate${this.onLocateMe ? '' : ' hidden'}"
            title="Zoom to my current location"
            aria-label="Zoom to my current location"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M12 2v3m0 14v3M2 12h3m14 0h3"></path>
              <circle cx="12" cy="12" r="7"></circle>
            </svg>
          </button>
        </div>
        <div
          id="town-search-results"
          class="glass-panel town-search-results hidden"
          role="listbox"
          aria-label="Quebec address and town search results"
        ></div>
      </div>
    `;

    this.wrapper = this.container.querySelector('#town-search-wrapper');
    this.inputEl = this.container.querySelector('#town-search-input');
    this.spinnerEl = this.container.querySelector('#town-search-spinner');
    this.clearBtn = this.container.querySelector('#town-search-clear');
    this.locateBtn = this.container.querySelector('#town-search-locate');
    this.resultsEl = this.container.querySelector('#town-search-results');
  }

  bindEvents() {
    this.inputEl.addEventListener('input', () => {
      const value = this.inputEl.value;
      this.clearBtn.classList.toggle('hidden', value.length === 0);
      this.scheduleSearch(value);
    });

    this.inputEl.addEventListener('focus', () => {
      if (this.results.length > 0 && this.inputEl.value.trim().length >= 2) {
        this.openDropdown();
      } else if (this.onLocateMe && this.inputEl.value.trim().length < 2) {
        this.renderLocateOption();
        this.openDropdown();
      }
    });

    this.inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        if (this.results.length > 0) {
          e.preventDefault();
          this.openDropdown();
          this.setActiveIndex((this.activeIndex + 1) % this.results.length);
        }
      } else if (e.key === 'ArrowUp') {
        if (this.results.length > 0) {
          e.preventDefault();
          this.openDropdown();
          this.setActiveIndex(
            this.activeIndex <= 0 ? this.results.length - 1 : this.activeIndex - 1
          );
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (this.isOpen && this.results.length > 0) {
          const idx = this.activeIndex >= 0 ? this.activeIndex : 0;
          this.selectResult(this.results[idx]);
        } else if (this.inputEl.value.trim().length >= 2) {
          this.executeSearch(this.inputEl.value, true);
        }
      } else if (e.key === 'Escape') {
        this.closeDropdown();
        this.inputEl.blur();
      }
    });

    this.clearBtn.addEventListener('click', () => {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      this.inputEl.value = '';
      this.lastQuery = '';
      this.results = [];
      this.activeIndex = -1;
      this.clearBtn.classList.add('hidden');
      this.setLoading(false);
      this.closeDropdown();
      this.inputEl.focus();
    });

    if (this.locateBtn) {
      this.locateBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.triggerLocateMe();
      });
    }

    document.addEventListener('click', this._onDocumentClick);
  }

  _onDocumentClick(e) {
    if (this.wrapper && !this.wrapper.contains(e.target)) {
      this.closeDropdown();
    }
  }

  scheduleSearch(query) {
    clearTimeout(this.debounceTimer);
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      this.results = [];
      this.activeIndex = -1;
      this.setLoading(false);
      this.closeDropdown();
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.executeSearch(trimmed, false);
    }, 220);
  }

  async executeSearch(query, selectFirstOnComplete = false) {
    const trimmed = String(query || '').trim();
    if (trimmed.length < 2) return;

    if (this.abortController) {
      this.abortController.abort();
    }
    this.abortController = new AbortController();
    const { signal } = this.abortController;

    this.lastQuery = trimmed;
    this.setLoading(true);

    try {
      const places = await this.searchFn(trimmed, { signal });
      if (signal.aborted) return;

      this.results = Array.isArray(places) ? places : [];
      this.activeIndex = this.results.length > 0 ? 0 : -1;
      this.renderResults(trimmed);
      this.openDropdown();

      if (selectFirstOnComplete && this.results.length > 0) {
        this.selectResult(this.results[0]);
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        this.results = [];
        this.activeIndex = -1;
        this.renderResults(trimmed, true);
        this.openDropdown();
      }
    } finally {
      if (!signal.aborted) {
        this.setLoading(false);
      }
    }
  }

  setLoading(loading) {
    this.isLoading = loading;
    this.spinnerEl.classList.toggle('hidden', !loading);
  }

  setLocating(locating) {
    if (!this.locateBtn) return;
    this.locateBtn.disabled = Boolean(locating);
    this.locateBtn.classList.toggle('is-locating', Boolean(locating));
  }

  triggerLocateMe() {
    if (!this.onLocateMe) return;
    this.closeDropdown();
    this.onLocateMe();
  }

  renderLocateOption() {
    if (!this.onLocateMe) return;
    this.resultsEl.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'town-search-item town-search-locate-item';
    btn.setAttribute('role', 'option');

    const main = document.createElement('div');
    main.className = 'town-search-item-main';

    const nameEl = document.createElement('span');
    nameEl.className = 'town-search-item-name';
    nameEl.textContent = 'Use my current location';

    const regionEl = document.createElement('span');
    regionEl.className = 'town-search-item-region';
    regionEl.textContent = 'Zoom to browser GPS position';

    main.appendChild(nameEl);
    main.appendChild(regionEl);

    const badge = document.createElement('span');
    badge.className = 'town-search-item-type';
    badge.textContent = 'GPS';

    btn.appendChild(main);
    btn.appendChild(badge);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.triggerLocateMe();
    });

    this.resultsEl.appendChild(btn);
  }

  openDropdown() {
    this.isOpen = true;
    this.resultsEl.classList.remove('hidden');
    this.inputEl.setAttribute('aria-expanded', 'true');
  }

  closeDropdown() {
    this.isOpen = false;
    this.resultsEl.classList.add('hidden');
    this.inputEl.setAttribute('aria-expanded', 'false');
  }

  setActiveIndex(index) {
    this.activeIndex = index;
    const items = this.resultsEl.querySelectorAll('.town-search-item');
    items.forEach((item, idx) => {
      const isSelected = idx === index;
      item.classList.toggle('active', isSelected);
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
  }

  renderResults(query, hadError = false) {
    this.resultsEl.innerHTML = '';

    if (hadError) {
      const empty = document.createElement('div');
      empty.className = 'town-search-empty';
      empty.textContent = 'Unable to search Quebec locations right now.';
      this.resultsEl.appendChild(empty);
      return;
    }

    if (this.results.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'town-search-empty';
      empty.textContent = `No Quebec addresses or towns found for "${query}"`;
      this.resultsEl.appendChild(empty);
      return;
    }

    this.results.forEach((place, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `town-search-item${idx === this.activeIndex ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', idx === this.activeIndex ? 'true' : 'false');

      const main = document.createElement('div');
      main.className = 'town-search-item-main';

      const nameEl = document.createElement('span');
      nameEl.className = 'town-search-item-name';
      nameEl.textContent = place.name;

      const regionEl = document.createElement('span');
      regionEl.className = 'town-search-item-region';
      regionEl.textContent = place.region || 'Québec';

      main.appendChild(nameEl);
      main.appendChild(regionEl);

      const typeBadge = document.createElement('span');
      typeBadge.className = 'town-search-item-type';
      typeBadge.textContent = place.typeLabel || 'Town';

      btn.appendChild(main);
      btn.appendChild(typeBadge);

      btn.addEventListener('mouseenter', () => {
        this.setActiveIndex(idx);
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.selectResult(place);
      });

      this.resultsEl.appendChild(btn);
    });
  }

  selectResult(place) {
    if (!place) return;
    const isStreet = place.code === 'ADDR' || place.code === 'ROAD';
    this.inputEl.value = isStreet && place.region && place.region !== 'Québec'
      ? `${place.name}, ${place.region}`
      : place.name;
    this.clearBtn.classList.remove('hidden');
    this.closeDropdown();
    this.onSelectTown(place);
  }

  destroy() {
    clearTimeout(this.debounceTimer);
    if (this.abortController) {
      this.abortController.abort();
    }
    document.removeEventListener('click', this._onDocumentClick);
  }
}
