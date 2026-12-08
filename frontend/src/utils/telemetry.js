/**
 * Zero-dependency frontend telemetry facade.
 * Dynamically imports `./telemetryRuntime.js` (OpenTelemetry SDK + Web Vitals) ONLY
 * when `/api/telemetry/config` reports `enabled: true`, keeping ~550 KB out of the
 * synchronous entry bundle.
 */

let initialized = false;
let runtime = null;

export async function initTelemetry() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  try {
    const res = await fetch('/api/telemetry/config');
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg?.enabled) return;

    const mod = await import('./telemetryRuntime.js');
    mod.bootstrapTelemetryRuntime(cfg);
    runtime = mod;
  } catch {
    // Telemetry initialization must never break the app
  }
}

export function logTelemetryEvent(severity, message, attributes = {}) {
  if (!runtime) return;
  runtime.logTelemetryEvent(severity, message, attributes);
}

export async function withFrontendSpan(name, attributes, fn) {
  if (!runtime) return fn(null);
  return runtime.withFrontendSpan(name, attributes, fn);
}

export function withFrontendSpanSync(name, attributes, fn) {
  if (!runtime) return fn(null);
  return runtime.withFrontendSpanSync(name, attributes, fn);
}

export function recordSimulationMetric(durationMs, outcome, attributes = {}) {
  if (!runtime) return;
  runtime.recordSimulationMetric(durationMs, outcome, attributes);
}

export function recordClientAction(action, attributes = {}) {
  if (!runtime) return;
  runtime.recordClientAction(action, attributes);
}

export function recordWandMetric(durationMs, outcome, attributes = {}) {
  if (!runtime) return;
  runtime.recordWandMetric(durationMs, outcome, attributes);
}

export function recordFrameRenderMs(durationMs, mode = 'shadow') {
  if (!runtime) return;
  runtime.recordFrameRenderMs(durationMs, mode);
}

export function recordSimCacheLookup(hit) {
  if (!runtime) return;
  runtime.recordSimCacheLookup(hit);
}
