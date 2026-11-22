/**
 * Frontend OpenTelemetry initialization and helpers (traces, metrics, logs + Web Vitals).
 * Mirrors the `budget` project's browser telemetry setup, exporting OTLP/protobuf
 * through the backend `/api/telemetry/v1/{traces,metrics,logs}` proxy.
 */

import { trace, metrics, context, SpanStatusCode } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { WebTracerProvider, BatchSpanProcessor, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-web';
import { ZoneContextManager } from '@opentelemetry/context-zone';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals';

let initialized = false;
let telemetryInitialized = false;
let activeServiceName = 'luxterra-frontend';

export async function initTelemetry() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  try {
    const res = await fetch('/api/telemetry/config');
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg?.enabled) return;

    activeServiceName = cfg.serviceName || 'luxterra-frontend';
    const proxyBase = (cfg.proxyPath || '/api/telemetry').replace(/\/+$/, '');

    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: activeServiceName,
      [ATTR_SERVICE_VERSION]: cfg.serviceVersion || '1.0.0',
      'deployment.environment': cfg.environment || 'production',
      'service.namespace': 'webapps',
      'browser.mobile': /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent),
    });

    // 1. Traces
    const traceExporter = new OTLPTraceExporter({
      url: `${proxyBase}/v1/traces`,
    });

    const tracerProvider = new WebTracerProvider({
      resource,
      sampler: new TraceIdRatioBasedSampler(
        typeof cfg.sampleRate === 'number' ? cfg.sampleRate : 1.0
      ),
      spanProcessors: [new BatchSpanProcessor(traceExporter)],
    });

    const w3cPropagator = new W3CTraceContextPropagator();
    const clientPropagator = {
      fields: () => ['x-client-traceparent', ...w3cPropagator.fields()],
      inject: (ctx, carrier, setter) => {
        const wrappedSetter = {
          set: (c, key, value) => {
            setter.set(c, key, value);
            if (key === 'traceparent') {
              setter.set(c, 'x-client-traceparent', value);
            }
          },
        };
        w3cPropagator.inject(ctx, carrier, wrappedSetter);
      },
      extract: w3cPropagator.extract.bind(w3cPropagator),
    };

    tracerProvider.register({
      contextManager: new ZoneContextManager(),
      propagator: clientPropagator,
    });

    registerInstrumentations({
      instrumentations: [
        new FetchInstrumentation({
          propagateTraceHeaderCorsUrls: [/.*/],
          ignoreUrls: [
            /\/api\/telemetry/,
            /tile\.openstreetmap\.org/i,
            /arcgisonline\.com/i,
            /nominatim\.openstreetmap\.org/i,
          ],
          clearTimingResources: true,
        }),
      ],
    });

    // 2. Metrics
    const metricExporter = new OTLPMetricExporter({
      url: `${proxyBase}/v1/metrics`,
    });

    const meterProvider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis: cfg.metricsIntervalMs || 30000,
        }),
      ],
    });
    metrics.setGlobalMeterProvider(meterProvider);

    const meter = metrics.getMeter(activeServiceName);
    const webVitalsHistograms = {
      LCP: meter.createHistogram('web_vital.lcp_ms', { unit: 'ms' }),
      INP: meter.createHistogram('web_vital.inp_ms', { unit: 'ms' }),
      CLS: meter.createHistogram('web_vital.cls', { unit: '1' }),
      FCP: meter.createHistogram('web_vital.fcp_ms', { unit: 'ms' }),
      TTFB: meter.createHistogram('web_vital.ttfb_ms', { unit: 'ms' }),
    };
    const clientErrorsCounter = meter.createCounter('luxterra.client.errors');

    const reportVital = (metric) => {
      const hist = webVitalsHistograms[metric.name];
      if (hist) {
        hist.record(metric.value, { rating: metric.rating });
      }
    };

    onLCP(reportVital);
    onINP(reportVital);
    onCLS(reportVital);
    onFCP(reportVital);
    onTTFB(reportVital);

    // 3. Logs
    const logExporter = new OTLPLogExporter({
      url: `${proxyBase}/v1/logs`,
    });

    const loggerProvider = new LoggerProvider({
      resource,
      processors: [new BatchLogRecordProcessor(logExporter)],
    });
    logs.setGlobalLoggerProvider(loggerProvider);

    // Record initial page load timing span
    const navEntries = performance.getEntriesByType?.('navigation');
    const nav = navEntries?.[0];
    if (nav) {
      const tracer = trace.getTracer(activeServiceName);
      const span = tracer.startSpan('page.load', {
        startTime: performance.timeOrigin,
        attributes: {
          'page.path': window.location.pathname,
          'http.ttfb_ms': Math.round(nav.responseStart - nav.requestStart),
          'page.dom_interactive_ms': Math.round(nav.domInteractive),
        },
      });
      span.setStatus({ code: SpanStatusCode.OK });
      span.end(performance.timeOrigin + (nav.loadEventEnd || performance.now()));
    }

    // Global error listeners
    window.addEventListener('error', (event) => {
      clientErrorsCounter.add(1, { type: 'uncaught_error' });
      logTelemetryEvent('ERROR', event.message || 'Uncaught error', {
        filename: event.filename || '',
        lineno: event.lineno || 0,
      });
    });

    window.addEventListener('unhandledrejection', (event) => {
      clientErrorsCounter.add(1, { type: 'unhandled_rejection' });
      const msg = event.reason instanceof Error ? event.reason.message : String(event.reason);
      logTelemetryEvent('ERROR', `Unhandled rejection: ${msg}`);
    });

    // Flush on page hide / tab switch
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        void tracerProvider.forceFlush();
        void meterProvider.forceFlush();
        void loggerProvider.forceFlush();
      }
    });

    telemetryInitialized = true;
  } catch {
    // Telemetry initialization must never break the app
  }
}

const SEVERITY_MAP = {
  INFO: SeverityNumber.INFO,
  WARN: SeverityNumber.WARN,
  ERROR: SeverityNumber.ERROR,
};

export function logTelemetryEvent(severity, message, attributes = {}) {
  if (!telemetryInitialized) return;
  try {
    const activeCtx = context.active();
    const spanCtx = trace.getSpan(activeCtx)?.spanContext();
    const enrichedAttributes = spanCtx?.traceId
      ? { trace_id: spanCtx.traceId, span_id: spanCtx.spanId, ...attributes }
      : attributes;

    const logger = logs.getLogger(activeServiceName);
    logger.emit({
      context: activeCtx,
      severityNumber: SEVERITY_MAP[severity] || SeverityNumber.INFO,
      severityText: severity,
      body: String(message),
      attributes: enrichedAttributes,
    });
  } catch {
    // Ignore if telemetry is not initialized
  }
}

export async function withFrontendSpan(name, attributes, fn) {
  if (!telemetryInitialized) return fn(null);
  const tracer = trace.getTracer(activeServiceName);
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function withFrontendSpanSync(name, attributes, fn) {
  if (!telemetryInitialized) return fn(null);
  const tracer = trace.getTracer(activeServiceName);
  return tracer.startActiveSpan(name, { attributes }, (span) => {
    try {
      const result = fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function recordSimulationMetric(durationMs, outcome, attributes = {}) {
  if (!telemetryInitialized) return;
  try {
    const meter = metrics.getMeter(activeServiceName);
    meter.createCounter('luxterra.client.simulations').add(1, { outcome, ...attributes });
    meter.createHistogram('luxterra.client.simulation_duration_ms', { unit: 'ms' }).record(durationMs, {
      outcome,
      ...attributes,
    });
  } catch {
    // Ignore
  }
}

export function recordClientAction(action, attributes = {}) {
  if (!telemetryInitialized) return;
  try {
    const meter = metrics.getMeter(activeServiceName);
    meter.createCounter('luxterra.client.actions').add(1, { action, ...attributes });
  } catch {
    // Ignore
  }
}

export function recordWandMetric(durationMs, outcome, attributes = {}) {
  if (!telemetryInitialized) return;
  try {
    const meter = metrics.getMeter(activeServiceName);
    meter.createCounter('luxterra.client.wand_requests').add(1, { outcome, ...attributes });
    meter.createHistogram('luxterra.client.wand_duration_ms', { unit: 'ms' }).record(durationMs, {
      outcome,
      ...attributes,
    });
  } catch {
    // Ignore
  }
}

export function recordFrameRenderMs(durationMs, mode = 'shadow') {
  if (!telemetryInitialized) return;
  try {
    const meter = metrics.getMeter(activeServiceName);
    meter.createHistogram('luxterra.client.frame_render_ms', { unit: 'ms' }).record(durationMs, { mode });
  } catch {
    // Ignore
  }
}

export function recordSimCacheLookup(hit) {
  if (!telemetryInitialized) return;
  try {
    const meter = metrics.getMeter(activeServiceName);
    meter.createCounter('luxterra.client.sim_cache').add(1, { hit: hit ? 'true' : 'false' });
  } catch {
    // Ignore
  }
}
