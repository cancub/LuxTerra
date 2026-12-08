"""
Browser OTLP/HTTP -> Kafka proxy and frontend telemetry configuration endpoints.
"""

import asyncio
import logging
from fastapi import APIRouter, HTTPException, Request, Response, status

from ..telemetry import (
    forward_otlp_to_kafka,
    get_frontend_telemetry_config,
    is_telemetry_enabled,
    telemetry_proxy_errors_counter,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/telemetry", tags=["Telemetry"])

_VALID_SIGNALS = {"traces", "metrics", "logs"}
_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024  # 2 MiB, matching budget service


@router.get("/config")
def telemetry_config():
    """Return runtime frontend telemetry config."""
    return get_frontend_telemetry_config()


@router.post("/v1/{signal}")
async def ingest_otlp_signal(signal: str, request: Request):
    """Forward browser OTLP/HTTP protobuf payloads to internal Kafka topics."""
    if signal not in _VALID_SIGNALS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported telemetry signal",
        )

    if not is_telemetry_enabled():
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > _MAX_PAYLOAD_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail="Telemetry payload exceeds 2MB limit",
                )
        except ValueError:
            pass

    chunks = bytearray()
    async for chunk in request.stream():
        chunks.extend(chunk)
        if len(chunks) > _MAX_PAYLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Telemetry payload exceeds 2MB limit",
            )
    body = bytes(chunks)

    try:
        ok = await asyncio.to_thread(forward_otlp_to_kafka, signal, body)
        if not ok:
            telemetry_proxy_errors_counter.add(1, {"signal": signal, "status": "kafka_error"})
            logger.warning("OTLP Kafka proxy forwarding failed", extra={"signal": signal})
            return Response(status_code=status.HTTP_202_ACCEPTED)
        return Response(status_code=status.HTTP_200_OK)
    except Exception as exc:
        telemetry_proxy_errors_counter.add(1, {"signal": signal, "status": "network_error"})
        logger.warning("OTLP Kafka proxy forwarding error: %s", exc, extra={"signal": signal})
        return Response(status_code=status.HTTP_202_ACCEPTED)
