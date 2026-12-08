"""
OpenTelemetry tracing, metrics, and logs configuration with OTLP-over-Kafka export.
Mirrors the observability architecture of the sibling `budget` service.
"""

from __future__ import annotations

import logging
import os
import resource
import threading
from contextlib import contextmanager
from typing import Any, Dict, Iterable, Optional, Sequence

from opentelemetry import context as otel_context, metrics, trace
try:
    from opentelemetry import logs as _otel_logs
except ImportError:
    from opentelemetry import _logs as _otel_logs
try:
    from opentelemetry.exporter.otlp.proto.common.log_encoder import encode_logs
except ImportError:
    from opentelemetry.exporter.otlp.proto.common._log_encoder import encode_logs
from opentelemetry.exporter.otlp.proto.common.metrics_encoder import encode_metrics
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.instrumentation.requests import RequestsInstrumentor
from opentelemetry.propagate import set_global_textmap
from opentelemetry.propagators.textmap import CarrierT, Getter, Setter, TextMapPropagator, default_getter, default_setter
try:
    from opentelemetry.sdk.logs import LoggerProvider
    from opentelemetry.sdk.logs.export import (
        BatchLogRecordProcessor,
        LogRecordExporter,
        LogRecordExportResult,
    )
except ImportError:
    from opentelemetry.sdk._logs import LoggerProvider
    from opentelemetry.sdk._logs.export import (
        BatchLogRecordProcessor,
        LogExporter as LogRecordExporter,
        LogExportResult as LogRecordExportResult,
    )

try:
    from opentelemetry.sdk._logs import LoggingHandler  # Legacy OTel SDK < 1.46
except ImportError:
    class LoggingHandler(logging.Handler):
        """Lightweight stdlib logging.Handler bridge for OpenTelemetry SDK >= 1.46."""

        _LEVEL_MAP = {
            logging.DEBUG: 5,
            logging.INFO: 9,
            logging.WARNING: 13,
            logging.ERROR: 17,
            logging.CRITICAL: 21,
        }

        def __init__(self, level: int = logging.NOTSET, logger_provider: Optional[LoggerProvider] = None):
            super().__init__(level=level)
            self._logger_provider = logger_provider or _otel_logs.get_logger_provider()

        def emit(self, record: logging.LogRecord) -> None:
            try:
                sev_enum = getattr(_otel_logs, "SeverityNumber", None)
                sev_val = self._LEVEL_MAP.get(record.levelno, 9)
                sev_num = sev_enum(sev_val) if sev_enum is not None else None
                otel_logger = self._logger_provider.get_logger(record.name)
                otel_logger.emit(
                    timestamp=int(record.created * 1_000_000_000),
                    severity_number=sev_num,
                    severity_text=record.levelname,
                    body=record.getMessage(),
                    attributes={
                        "code.filepath": record.pathname,
                        "code.function": record.funcName,
                        "code.lineno": record.lineno,
                    },
                )
            except Exception:
                pass
from opentelemetry.sdk.metrics import Counter, Histogram, MeterProvider, ObservableGauge, UpDownCounter, ObservableCounter, ObservableUpDownCounter
from opentelemetry.sdk.metrics.export import (
    AggregationTemporality,
    MetricExporter,
    MetricExportResult,
    MetricsData,
    PeriodicExportingMetricReader,
)
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.sdk.trace.sampling import ParentBased, TraceIdRatioBased
from opentelemetry.semconv.resource import ResourceAttributes
from opentelemetry.trace import Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

_logger = logging.getLogger(__name__)

_raw_kafka_brokers = (os.getenv("OTEL_KAFKA_BROKERS") or "").strip()
_kafka_brokers = [
    b.strip()
    for b in (_raw_kafka_brokers or "kafka.telemetry.svc.cluster.local:9092").split(",")
    if b.strip()
]
_kafka_topics = {
    "traces": (os.getenv("OTEL_KAFKA_TRACES_TOPIC") or "otlp_spans").strip(),
    "metrics": (os.getenv("OTEL_KAFKA_METRICS_TOPIC") or "otlp_metrics").strip(),
    "logs": (os.getenv("OTEL_KAFKA_LOGS_TOPIC") or "otlp_logs").strip(),
}

_otel_enabled_env = (os.getenv("OTEL_ENABLED") or "").strip().lower()
is_enabled = _otel_enabled_env == "true" or (
    _otel_enabled_env != "false" and len(_raw_kafka_brokers) > 0
)

service_name = (os.getenv("OTEL_SERVICE_NAME") or "luxterra-backend").strip()
service_version = (os.getenv("OTEL_SERVICE_VERSION") or "1.0.0").strip()
service_namespace = (os.getenv("OTEL_SERVICE_NAMESPACE") or "webapps").strip()
environment = (os.getenv("OTEL_ENVIRONMENT") or os.getenv("ENV") or "development").strip()

try:
    _metrics_interval_ms = max(5000, int(os.getenv("OTEL_METRICS_EXPORT_INTERVAL_MS") or "15000"))
except ValueError:
    _metrics_interval_ms = 15000

try:
    _sample_ratio = min(1.0, max(0.0, float(os.getenv("OTEL_TRACES_SAMPLER_ARG") or "1.0")))
except ValueError:
    _sample_ratio = 1.0

_producer_lock = threading.Lock()
_kafka_producer = None

_tracer_provider: Optional[TracerProvider] = None
_meter_provider: Optional[MeterProvider] = None
_logger_provider: Optional[LoggerProvider] = None
_initialized = False


def _get_kafka_producer():
    global _kafka_producer
    if not is_enabled:
        return None
    if _kafka_producer is not None:
        return _kafka_producer
    with _producer_lock:
        if _kafka_producer is not None:
            return _kafka_producer
        try:
            from kafka import KafkaProducer

            _kafka_producer = KafkaProducer(
                bootstrap_servers=_kafka_brokers,
                client_id=service_name,
                acks=1,
                request_timeout_ms=5000,
                max_block_ms=3000,
            )
            return _kafka_producer
        except Exception as exc:
            _logger.warning("[OTel] Kafka producer init failed: %s", exc)
            return None


def _send_otlp_proto_to_kafka(topic: str, payload: bytes) -> bool:
    if not payload:
        return True
    producer = _get_kafka_producer()
    if producer is None:
        return False
    try:
        future = producer.send(topic, value=payload)
        future.get(timeout=5)
        return True
    except Exception as exc:
        _logger.warning('[OTel] Failed to publish to Kafka topic "%s": %s', topic, exc)
        global _kafka_producer
        with _producer_lock:
            try:
                if _kafka_producer is not None:
                    _kafka_producer.close(timeout=1)
            except Exception:
                pass
            _kafka_producer = None
        return False


class KafkaSpanExporter(SpanExporter):
    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        if not spans:
            return SpanExportResult.SUCCESS
        try:
            serialized = encode_spans(spans).SerializeToString()
            ok = _send_otlp_proto_to_kafka(_kafka_topics["traces"], serialized)
            return SpanExportResult.SUCCESS if ok else SpanExportResult.FAILURE
        except Exception:
            return SpanExportResult.FAILURE

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True

    def shutdown(self) -> None:
        return None


class KafkaMetricExporter(MetricExporter):
    def __init__(self) -> None:
        super().__init__(
            preferred_temporality={
                Counter: AggregationTemporality.CUMULATIVE,
                UpDownCounter: AggregationTemporality.CUMULATIVE,
                Histogram: AggregationTemporality.CUMULATIVE,
                ObservableCounter: AggregationTemporality.CUMULATIVE,
                ObservableUpDownCounter: AggregationTemporality.CUMULATIVE,
                ObservableGauge: AggregationTemporality.CUMULATIVE,
            }
        )

    def export(
        self,
        metrics_data: MetricsData,
        timeout_millis: float = 10_000,
        **kwargs: Any,
    ) -> MetricExportResult:
        try:
            serialized = encode_metrics(metrics_data).SerializeToString()
            if not serialized:
                return MetricExportResult.SUCCESS
            ok = _send_otlp_proto_to_kafka(_kafka_topics["metrics"], serialized)
            return MetricExportResult.SUCCESS if ok else MetricExportResult.FAILURE
        except Exception:
            return MetricExportResult.FAILURE

    def force_flush(self, timeout_millis: float = 10_000) -> bool:
        return True

    def shutdown(self, timeout_millis: float = 30_000, **kwargs: Any) -> None:
        return None


class KafkaLogExporter(LogRecordExporter):
    def export(self, batch: Sequence[Any]) -> LogRecordExportResult:
        if not batch:
            return LogRecordExportResult.SUCCESS
        try:
            serialized = encode_logs(batch).SerializeToString()
            if not serialized:
                return LogRecordExportResult.SUCCESS
            ok = _send_otlp_proto_to_kafka(_kafka_topics["logs"], serialized)
            return LogRecordExportResult.SUCCESS if ok else LogRecordExportResult.FAILURE
        except Exception:
            return LogRecordExportResult.FAILURE

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True

    def shutdown(self) -> None:
        return None


class _ClientTraceparentPropagator(TextMapPropagator):
    """W3C TraceContext propagator that also accepts `x-client-traceparent` from browsers."""

    def __init__(self) -> None:
        self._w3c = TraceContextTextMapPropagator()

    @property
    def fields(self):
        return {"x-client-traceparent", *self._w3c.fields}

    def inject(
        self,
        carrier: CarrierT,
        context=None,
        setter: Setter[CarrierT] = default_setter,
    ) -> None:
        self._w3c.inject(carrier, context=context, setter=setter)

    def extract(
        self,
        carrier: CarrierT,
        context=None,
        getter: Getter[CarrierT] = default_getter,
    ):
        client_tp = getter.get(carrier, "x-client-traceparent")
        if not client_tp:
            return context if context is not None else otel_context.get_current()

        class _WrappedGetter:
            @staticmethod
            def get(c, key):
                if key == "traceparent":
                    return client_tp
                if key == "tracestate":
                    return getter.get(c, "tracestate")
                return None

            @staticmethod
            def keys(c):
                return getter.keys(c)

        return self._w3c.extract(carrier, context=context, getter=_WrappedGetter())


class _IgnoreTelemetryInternalLogsFilter(logging.Filter):
    """Prevent recursive log export from Kafka/OTel/telemetry internal loggers."""

    def filter(self, record: logging.LogRecord) -> bool:
        return not record.name.startswith((
            "kafka",
            "opentelemetry",
            "backend.app.telemetry",
            "backend.app.routers.telemetry",
        ))


def _observe_rss_bytes(_options) -> Iterable[metrics.Observation]:
    try:
        with open("/proc/self/statm", "r") as f:
            rss_pages = int(f.read().split()[1])
        rss_bytes = rss_pages * os.sysconf("SC_PAGE_SIZE")
    except Exception:
        # Fallback: ru_maxrss is KiB on Linux
        rss_bytes = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024
    yield metrics.Observation(rss_bytes)


def init_telemetry(app=None) -> None:
    """Initialize OpenTelemetry SDK (traces, metrics, logs) and FastAPI/Requests instrumentation."""
    global _initialized, _tracer_provider, _meter_provider, _logger_provider
    if _initialized:
        return
    _initialized = True

    if not is_enabled:
        return

    resource_attrs = Resource.create(
        {
            ResourceAttributes.SERVICE_NAME: service_name,
            ResourceAttributes.SERVICE_VERSION: service_version,
            "deployment.environment": environment,
            "service.namespace": service_namespace,
        }
    )

    set_global_textmap(_ClientTraceparentPropagator())

    # 1. Traces
    sampler = ParentBased(TraceIdRatioBased(_sample_ratio))
    _tracer_provider = TracerProvider(resource=resource_attrs, sampler=sampler)
    _tracer_provider.add_span_processor(BatchSpanProcessor(KafkaSpanExporter()))
    trace.set_tracer_provider(_tracer_provider)

    # 2. Metrics
    metric_reader = PeriodicExportingMetricReader(
        KafkaMetricExporter(),
        export_interval_millis=_metrics_interval_ms,
    )
    _meter_provider = MeterProvider(resource=resource_attrs, metric_readers=[metric_reader])
    metrics.set_meter_provider(_meter_provider)

    meter_inst = metrics.get_meter(service_name, service_version)
    meter_inst.create_observable_gauge(
        "process.memory.rss_bytes",
        callbacks=[_observe_rss_bytes],
        description="Resident set size in bytes",
        unit="By",
    )

    # 3. Logs
    _logger_provider = LoggerProvider(resource=resource_attrs)
    _logger_provider.add_log_record_processor(BatchLogRecordProcessor(KafkaLogExporter()))
    _otel_logs.set_logger_provider(_logger_provider)

    otel_handler = LoggingHandler(level=logging.INFO, logger_provider=_logger_provider)
    otel_handler.addFilter(_IgnoreTelemetryInternalLogsFilter())
    logging.getLogger().addHandler(otel_handler)

    # 4. Auto-instrumentation
    RequestsInstrumentor().instrument()
    if app is not None:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

        FastAPIInstrumentor.instrument_app(
            app,
            excluded_urls=r"/api/health,/api/telemetry/.*,.*\.(js|css|png|svg|ico|woff2?|map)$",
        )

    _logger.info(
        "[OTel] Backend telemetry enabled -> kafka://%s (topics=%s,%s,%s, service=%s, env=%s)",
        ",".join(_kafka_brokers),
        _kafka_topics["traces"],
        _kafka_topics["metrics"],
        _kafka_topics["logs"],
        service_name,
        environment,
    )


def shutdown_telemetry() -> None:
    """Flush and shut down OpenTelemetry providers and Kafka producer."""
    global _kafka_producer
    for provider in (_tracer_provider, _meter_provider, _logger_provider):
        if provider is not None:
            try:
                provider.shutdown()
            except Exception as exc:
                _logger.warning("[OTel] Provider shutdown error: %s", exc)
    with _producer_lock:
        if _kafka_producer is not None:
            try:
                _kafka_producer.flush(timeout=2)
                _kafka_producer.close(timeout=2)
            except Exception:
                pass
            _kafka_producer = None


# Shared tracer / meter / domain instruments
tracer = trace.get_tracer(service_name, service_version)
meter = metrics.get_meter(service_name, service_version)

simulations_counter = meter.create_counter(
    "luxterra.simulations",
    description="Count of solar simulation requests by outcome",
)
simulation_duration_histogram = meter.create_histogram(
    "luxterra.simulation.duration_ms",
    description="Latency of full-day solar simulations in milliseconds",
    unit="ms",
)
simulation_area_histogram = meter.create_histogram(
    "luxterra.simulation.area_m2",
    description="Simulated patch area in square meters",
    unit="m2",
)
wand_selections_counter = meter.create_counter(
    "luxterra.wand.selections",
    description="Count of magic wand canopy/building selection requests",
)
wand_duration_histogram = meter.create_histogram(
    "luxterra.wand.duration_ms",
    description="Latency of magic wand canopy/building selection in milliseconds",
    unit="ms",
)
cuda_compile_histogram = meter.create_histogram(
    "luxterra.cuda.compile_ms",
    description="CUDA kernel NVRTC compilation latency in milliseconds",
    unit="ms",
)
occlusion_engine_counter = meter.create_counter(
    "luxterra.occlusion.engine_selected",
    description="Count of occlusion engine selections by backend (gpu vs cpu)",
)
tile_cache_counter = meter.create_counter(
    "luxterra.tile_cache.lookups",
    description="Count of elevation tile cache lookups by hit/miss and layer",
)
telemetry_proxy_errors_counter = meter.create_counter(
    "luxterra.telemetry.proxy_errors",
    description="Count of browser OTLP proxy forwarding errors",
)


def set_active_span_attributes(attributes: Dict[str, Any]) -> None:
    if not is_enabled:
        return
    try:
        span = trace.get_current_span()
        if span and span.is_recording():
            span.set_attributes(attributes)
    except Exception:
        pass


def record_span_exception(exc: Exception) -> None:
    if not is_enabled:
        return
    try:
        span = trace.get_current_span()
        if span and span.is_recording():
            span.record_exception(exc)
            span.set_status(Status(StatusCode.ERROR, str(exc)))
    except Exception:
        pass


@contextmanager
def with_span(name: str, attributes: Optional[Dict[str, Any]] = None):
    if not is_enabled:
        yield None
        return
    with tracer.start_as_current_span(name, attributes=attributes or {}) as span:
        try:
            yield span
            span.set_status(Status(StatusCode.OK))
        except Exception as exc:
            span.record_exception(exc)
            span.set_status(Status(StatusCode.ERROR, str(exc)))
            raise


def forward_otlp_to_kafka(signal: str, payload: bytes) -> bool:
    topic = _kafka_topics.get(signal)
    if not topic:
        return False
    return _send_otlp_proto_to_kafka(topic, payload)


def is_telemetry_enabled() -> bool:
    return is_enabled


def get_frontend_telemetry_config() -> Dict[str, Any]:
    frontend_enabled = is_enabled and (os.getenv("OTEL_FRONTEND_ENABLED") or "").strip().lower() != "false"
    try:
        raw_rate = float(os.getenv("OTEL_FRONTEND_SAMPLE_RATE") or "1.0")
    except ValueError:
        raw_rate = 1.0
    sample_rate = min(1.0, max(0.0, raw_rate))

    try:
        interval_ms = max(10000, int(os.getenv("OTEL_FRONTEND_METRICS_INTERVAL_MS") or "30000"))
    except ValueError:
        interval_ms = 30000

    return {
        "enabled": frontend_enabled,
        "serviceName": (os.getenv("OTEL_FRONTEND_SERVICE_NAME") or "luxterra-frontend").strip(),
        "serviceVersion": service_version,
        "environment": environment,
        "proxyPath": (os.getenv("OTEL_FRONTEND_PROXY_PATH") or "/api/telemetry").strip(),
        "sampleRate": sample_rate,
        "metricsIntervalMs": interval_ms,
    }
