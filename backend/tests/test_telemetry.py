"""
Tests for OpenTelemetry configuration, OTLP serialization, and /api/telemetry proxy endpoints.
"""

from fastapi.testclient import TestClient

from opentelemetry import trace
from backend.app.main import app
from backend.app.telemetry import (
    KafkaLogExporter,
    KafkaMetricExporter,
    KafkaSpanExporter,
    _ClientTraceparentPropagator,
)


client = TestClient(app)


def test_kafka_exporters_instantiate_cleanly():
    span_exp = KafkaSpanExporter()
    metric_exp = KafkaMetricExporter()
    log_exp = KafkaLogExporter()
    assert span_exp.force_flush() is True
    assert metric_exp.force_flush() is True
    assert log_exp.force_flush() is True
    span_exp.shutdown()
    metric_exp.shutdown()
    log_exp.shutdown()


def test_telemetry_config_endpoint_returns_expected_shape():
    resp = client.get("/api/telemetry/config")
    assert resp.status_code == 200
    data = resp.json()
    assert isinstance(data["enabled"], bool)
    assert data["serviceName"]
    assert data["proxyPath"] == "/api/telemetry"
    assert 0.0 <= data["sampleRate"] <= 1.0
    assert data["metricsIntervalMs"] >= 10000


def test_telemetry_proxy_rejects_unknown_signal():
    resp = client.post("/api/telemetry/v1/unknown", content=b"123")
    assert resp.status_code == 400


def test_telemetry_proxy_returns_204_when_disabled(monkeypatch):
    monkeypatch.setattr("backend.app.routers.telemetry.is_telemetry_enabled", lambda: False)
    resp = client.post("/api/telemetry/v1/traces", content=b"abc")
    assert resp.status_code == 204


def test_telemetry_proxy_forwards_when_enabled(monkeypatch):
    captured = {}

    def fake_forward(signal: str, payload: bytes) -> bool:
        captured["signal"] = signal
        captured["payload"] = payload
        return True

    monkeypatch.setattr("backend.app.routers.telemetry.is_telemetry_enabled", lambda: True)
    monkeypatch.setattr("backend.app.routers.telemetry.forward_otlp_to_kafka", fake_forward)

    resp = client.post("/api/telemetry/v1/metrics", content=b"proto-bytes")
    assert resp.status_code == 200
    assert captured == {"signal": "metrics", "payload": b"proto-bytes"}


def test_client_traceparent_propagator_ignores_external_traceparent():
    prop = _ClientTraceparentPropagator()
    carrier_only_tp = {"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}
    ctx = prop.extract(carrier_only_tp)
    assert not trace.get_current_span(ctx).get_span_context().is_valid

    carrier_client = {
        "traceparent": "00-11111111111111111111111111111111-1111111111111111-01",
        "x-client-traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    }
    ctx2 = prop.extract(carrier_client)
    sc = trace.get_current_span(ctx2).get_span_context()
    assert sc.is_valid
    assert format(sc.trace_id, "032x") == "4bf92f3577b34da6a3ce929d0e0e4736"
