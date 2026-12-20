/**
 * Client API Service for LuxTerra Backend
 */

import { recordSimulationMetric, recordWandMetric, withFrontendSpan } from '../utils/telemetry.js';

const DEFAULT_SIMULATE_TIMEOUT_MS = 120000;

export async function runSimulation(requestPayload, signal = null, timeoutMs = DEFAULT_SIMULATE_TIMEOUT_MS) {
  const startedAt = performance.now();
  return withFrontendSpan(
    'luxterra.simulate',
    { 'luxterra.date': requestPayload?.date || '' },
    async () => {
      const controller = new AbortController();
      let timedOut = false;

      const onCallerAbort = () => controller.abort(signal.reason);
      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }

      const timerId = timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new Error(`Simulation request timed out after ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs)
        : null;

      let response;
      try {
        response = await fetch('/api/simulate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(requestPayload),
          signal: controller.signal
        });
      } catch (err) {
        const outcome = timedOut ? 'timeout' : (err?.name === 'AbortError' ? 'aborted' : 'network_error');
        recordSimulationMetric(performance.now() - startedAt, outcome);
        if (timedOut) {
          throw new Error(`Simulation request timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        throw err;
      } finally {
        if (timerId !== null) clearTimeout(timerId);
        if (signal) signal.removeEventListener('abort', onCallerAbort);
      }

      if (!response.ok) {
        recordSimulationMetric(performance.now() - startedAt, `http_${response.status}`);
    let errorDetail = `Simulation request failed with HTTP ${response.status}`;
    try {
      const rawText = await response.text();
      if (rawText) {
        try {
          const err = JSON.parse(rawText);
          if (Array.isArray(err.detail)) {
            errorDetail = err.detail.map(d => d.msg || JSON.stringify(d)).join('; ');
          } else if (typeof err.detail === 'object' && err.detail !== null) {
            errorDetail = err.detail.message || JSON.stringify(err.detail);
          } else if (err.detail) {
            errorDetail = String(err.detail);
          }
        } catch (_) {
          errorDetail = `HTTP ${response.status}: ${rawText.trim().slice(0, 200)}`;
        }
      }
    } catch (_) {}
    throw new Error(errorDetail);
  }

      const data = await response.json();
      recordSimulationMetric(performance.now() - startedAt, 'success');
      return data;
    }
  );
}

/**
 * Region-grows a distinct building or canopy object around (lon, lat) from DSM - DTM.
 */
export async function selectCanopyObject(lon, lat, options = {}) {
  const startedAt = performance.now();
  const aggr = options.aggressiveness ?? 0.5;
  const expandPx = options.expandPx ?? 0;

  return withFrontendSpan(
    'luxterra.wand.select',
    { 'wand.aggressiveness': aggr, 'wand.expand_px': expandPx },
    async () => {
      const controller = new AbortController();
      const timeoutMs = options.timeoutMs ?? 15000;
      let timedOut = false;
      const callerSignal = options.signal || null;

      const onCallerAbort = () => controller.abort(callerSignal.reason);
      if (callerSignal) {
        if (callerSignal.aborted) {
          controller.abort(callerSignal.reason);
        } else {
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }

      const timerId = timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new Error(`Object selection timed out after ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs)
        : null;

      let response;
      try {
        response = await fetch('/api/elevation/select-object', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lon,
            lat,
            max_radius_m: options.maxRadiusM ?? 45.0,
            min_height_m: options.minHeightM ?? 1.5,
            aggressiveness: aggr,
            expand_px: expandPx,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        const outcome = timedOut ? 'timeout' : (err?.name === 'AbortError' ? 'aborted' : 'network_error');
        recordWandMetric(performance.now() - startedAt, outcome);
        if (timedOut) {
          throw new Error(`Object selection timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        throw err;
      } finally {
        if (timerId !== null) clearTimeout(timerId);
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      }

      if (!response.ok) {
        recordWandMetric(performance.now() - startedAt, `http_${response.status}`);
        let errorDetail = `HTTP ${response.status} ${response.statusText}`;
        try {
          const errJson = await response.json();
          if (errJson?.detail) {
            errorDetail = Array.isArray(errJson.detail)
              ? errJson.detail.map((d) => d?.msg || JSON.stringify(d)).join('; ')
              : String(errJson.detail);
          }
        } catch (_) {}
        throw new Error(errorDetail);
      }

      const data = await response.json();
      recordWandMetric(performance.now() - startedAt, data?.found ? 'found' : 'not_found');
      return data;
    }
  );
}

async function postJsonWithTimeout(url, payload, signal = null, timeoutMs = 20000, errorPrefix = 'Request failed') {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timerId = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`${errorPrefix} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs)
    : null;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(`${errorPrefix} timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }

  if (!response.ok) {
    let detail = `${errorPrefix} (HTTP ${response.status})`;
    try {
      const err = await response.json();
      if (Array.isArray(err?.detail)) {
        detail = err.detail.map((d) => d?.msg || JSON.stringify(d)).join('; ');
      } else if (typeof err?.detail === 'object' && err.detail !== null) {
        detail = err.detail.message || JSON.stringify(err.detail);
      } else if (err?.detail) {
        detail = String(err.detail);
      }
    } catch (_) {}
    throw new Error(detail);
  }
  return response.json();
}

/**
 * Query Quebec open-data site constraints (MELCCFP wetlands, MRNF hydrography,
 * physiographic bedrock/snow-load estimate, and trench distances).
 */
export async function fetchSiteConstraints(payload, signal = null, timeoutMs = 15000) {
  return postJsonWithTimeout('/api/site/constraints', payload, signal, timeoutMs, 'Site constraints request failed');
}

/**
 * Auto-detect road edges near a property boundary using Quebec's official RQRR road network.
 */
export async function detectRoadEdges(contextPolygon, options = {}) {
  const payload = {
    context_polygon: contextPolygon,
    ...(Number.isFinite(options.searchRadiusM) ? { search_radius_m: options.searchRadiusM } : {}),
  };
  return postJsonWithTimeout('/api/site/roads', payload, options.signal || null, options.timeoutMs || 15000, 'Road edge detection failed');
}

/**
 * Run a 12-month climatology-weighted site-specific solar yield simulation
 * using HRDEM LiDAR DTM/DSM, seasonal canopy phenology, shade overrides,
 * row self-shading, and Quebec monthly cloud & snow-soiling factors.
 */
export async function runAnnualSimulation(payload, signal = null, timeoutMs = 45000) {
  return postJsonWithTimeout('/api/simulate/annual', payload, signal, timeoutMs, 'Annual simulation failed');
}

/**
 * Analyze LiDAR DSM/DTM smoothness & planarity inside a footprint polygon to
 * distinguish scanned building roofs from tree canopy.
 */
export async function analyzeRoof(polygon, options = {}) {
  const payload = {
    polygon,
    ...(Array.isArray(options.ridgeLine) && options.ridgeLine.length >= 2
      ? { ridge_line: options.ridgeLine }
      : {}),
  };
  return postJsonWithTimeout('/api/elevation/analyze-roof', payload, options.signal || null, 15000, 'Roof analysis failed');
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Merge local device profiles/state into the backend session linked to the user's email.
 */
export async function mergeEmailSession(payload) {
  const res = await fetchJsonWithTimeout('/api/profiles/merge', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  }, 15000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Save or update a single profile in the user's email-linked backend session.
 */
export async function upsertEmailProfile(profile) {
  if (!profile?.id) return null;
  const res = await fetchJsonWithTimeout(`/api/profiles/${encodeURIComponent(profile.id)}`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Delete a profile from the user's email-linked backend session.
 */
export async function deleteEmailProfile(profileId) {
  if (!profileId) return null;
  const res = await fetchJsonWithTimeout(`/api/profiles/${encodeURIComponent(profileId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  return res.ok ? res.json() : null;
}

/**
 * Persist active profile ID and/or app state in the user's email-linked backend session.
 */
export async function updateEmailSessionState(payload) {
  const res = await fetchJsonWithTimeout('/api/profiles/state', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
