"""Spec for the public Stripe webhook body cap.

The handler must stop pulling bytes once the buffered body would pass 128_000,
and it must stop a stalled read on the same deadline as the other enrollment
body readers. These tests fail while `request.body()` is called before that
check. The private clock lab is not this path: its middleware already stops
the stream, and it is not the public enrollment ingress.
"""
from __future__ import annotations

import asyncio
import socket
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import pytest
from sqlalchemy import func, select
from uvicorn import Config, Server

from cosmas_os.enrollment.models import StripeInbox
from cosmas_os.enrollment.synthetic import create_synthetic_app

pytestmark = pytest.mark.asyncio

CAP = 128_000
CHUNK = 32_000
READ_DEADLINE_SECONDS = 5
# The sibling readers use a 5s deadline. A handler that waits out the body
# must still be failing this bound.
STALL_BOUND_SECONDS = READ_DEADLINE_SECONDS + 1.5
PATH = "/enrollment/v1/webhooks/stripe"
SIGNATURE = b"t=1,v1=00"


def _scope(headers: list[tuple[bytes, bytes]] | None = None) -> dict:
    return {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": PATH,
        "raw_path": PATH.encode(),
        "query_string": b"",
        "headers": [(b"host", b"127.0.0.1"), (b"stripe-signature", SIGNATURE), *(headers or [])],
        "client": ("127.0.0.1", 1234),
        "server": ("127.0.0.1", 8000),
    }


async def _invoke(app, chunks: list[bytes], *, headers: list[tuple[bytes, bytes]] | None = None,
                  stall_after: int | None = None) -> tuple[int, bytes, int]:
    """Feed `chunks` through one ASGI receive. `stall_after` hangs instead of ending the body."""
    pulled = 0
    index = 0
    status = 0
    payload = bytearray()

    async def receive():
        nonlocal pulled, index
        if stall_after is not None and index >= stall_after:
            await asyncio.Event().wait()
        if index >= len(chunks):
            return {"type": "http.request", "body": b"", "more_body": False}
        chunk = chunks[index]
        index += 1
        pulled += len(chunk)
        # A stalled client still has more body. Completing the message here would
        # hide a missing read deadline.
        more = True if stall_after is not None else index < len(chunks)
        return {"type": "http.request", "body": chunk, "more_body": more}

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]
        elif message["type"] == "http.response.body":
            payload.extend(message.get("body", b""))

    await app(_scope(headers), receive, send)
    return status, bytes(payload), pulled


def _inbox_count(app) -> int:
    with app.state.enrollment_service.sessions() as session:
        return int(session.scalar(select(func.count()).select_from(StripeInbox)) or 0)


async def test_streamed_body_is_rejected_without_buffering_the_rest():
    """A size check after `request.body()` still pulls every later chunk."""
    app = create_synthetic_app()
    chunks = [b"x" * CHUNK for _ in range(10)]
    status, payload, pulled = await _invoke(app, chunks, headers=[(b"content-length", b"50")])
    assert status == 413, payload
    assert b"enrollment_event_too_large" in payload
    assert pulled <= CAP + CHUNK, pulled
    assert pulled < sum(len(chunk) for chunk in chunks)
    assert _inbox_count(app) == 0


async def test_bytes_after_a_legal_prefix_are_not_buffered():
    """Checking the first 128_000 bytes and then reading the rest must still fail."""
    app = create_synthetic_app()
    tail = [b"y" * CHUNK for _ in range(8)]
    status, payload, pulled = await _invoke(app, [b"x" * CAP, *tail])
    assert status == 413, payload
    assert b"enrollment_event_too_large" in payload
    assert pulled <= CAP + CHUNK, pulled
    assert pulled < CAP + sum(len(chunk) for chunk in tail)
    assert _inbox_count(app) == 0


async def test_body_at_cap_reaches_signature_check_and_one_extra_byte_does_not():
    app = create_synthetic_app()
    accepted, accepted_body, _ = await _invoke(app, [b"x" * CAP])
    assert accepted == 401, accepted_body
    assert b"enrollment_invalid_signature" in accepted_body
    rejected, rejected_body, _ = await _invoke(app, [b"x" * (CAP + 1)])
    assert rejected == 413, rejected_body
    assert b"enrollment_event_too_large" in rejected_body
    assert _inbox_count(app) == 0


async def test_stalled_body_is_refused_on_the_enrollment_read_deadline():
    app = create_synthetic_app()
    started = asyncio.get_running_loop().time()
    try:
        status, payload, _ = await asyncio.wait_for(
            _invoke(app, [b"{}"], stall_after=1),
            timeout=STALL_BOUND_SECONDS,
        )
    except TimeoutError:
        pytest.fail("webhook kept the stalled body open with no read deadline")
    elapsed = asyncio.get_running_loop().time() - started
    assert elapsed < STALL_BOUND_SECONDS
    assert status == 408, payload
    assert b"enrollment_billing_event_interrupted" in payload
    assert _inbox_count(app) == 0


def _chunk(payload: bytes) -> bytes:
    return f"{len(payload):x}\r\n".encode() + payload + b"\r\n"


async def _read_response(reader: asyncio.StreamReader, timeout: float) -> bytes:
    try:
        return await asyncio.wait_for(reader.read(4096), timeout)
    except TimeoutError:
        return b""


@asynccontextmanager
async def _live_webhook() -> AsyncIterator[int]:
    app = create_synthetic_app()
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    server = Server(Config(app, host="127.0.0.1", port=port, log_level="error", access_log=False))
    task = asyncio.create_task(server.serve())
    try:
        for _ in range(100):
            if server.started:
                break
            await asyncio.sleep(0.02)
        else:
            raise RuntimeError("enrollment webhook server did not start")
        yield port
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, timeout=5)


async def _post(port: int, headers: bytes,
                write_body: Callable[[asyncio.StreamWriter, asyncio.Task[bytes]], Awaitable[None]],
                timeout: float) -> bytes:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    watched = asyncio.create_task(_read_response(reader, timeout))
    try:
        writer.write(
            f"POST {PATH} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
            f"Stripe-Signature: {SIGNATURE.decode()}\r\n".encode()
            + headers
            + b"\r\n"
        )
        await write_body(writer, watched)
        return await watched
    finally:
        if not watched.done():
            watched.cancel()
        writer.close()
        await writer.wait_closed()


async def test_live_chunked_body_is_refused_before_the_terminator():
    async with _live_webhook() as port:
        small = await _post(
            port,
            b"Transfer-Encoding: chunked\r\n",
            lambda writer, _watched: _finish(writer, _chunk(b"{}") + b"0\r\n\r\n"),
            timeout=3,
        )
        assert small.startswith(b"HTTP/1.1 401"), small

        async def overflow(writer: asyncio.StreamWriter, watched: asyncio.Task[bytes]) -> None:
            for _ in range(5):
                if watched.done():
                    break
                writer.write(_chunk(b"x" * CHUNK))
                await writer.drain()

        refused = await _post(port, b"Transfer-Encoding: chunked\r\n", overflow, timeout=3)
        assert refused.startswith(b"HTTP/1.1 413"), refused
        assert b"enrollment_event_too_large" in refused


async def _finish(writer: asyncio.StreamWriter, payload: bytes) -> None:
    writer.write(payload)
    await writer.drain()


async def test_live_content_length_does_not_authorize_the_unread_tail():
    async with _live_webhook() as port:
        async def partial(writer: asyncio.StreamWriter, _watched: asyncio.Task[bytes]) -> None:
            writer.write(b"x" * (CAP + CHUNK))
            await writer.drain()

        refused = await _post(port, b"Content-Length: 400000\r\n", partial, timeout=3)
        assert refused.startswith(b"HTTP/1.1 413"), refused
        assert b"enrollment_event_too_large" in refused


async def test_live_stalled_chunked_body_hits_the_read_deadline():
    async with _live_webhook() as port:
        async def stall(writer: asyncio.StreamWriter, _watched: asyncio.Task[bytes]) -> None:
            writer.write(_chunk(b"{}"))
            await writer.drain()

        refused = await _post(port, b"Transfer-Encoding: chunked\r\n", stall, timeout=STALL_BOUND_SECONDS)
        assert refused.startswith(b"HTTP/1.1 408"), refused
        assert b"enrollment_billing_event_interrupted" in refused
