"""Oversized workspace JSON must be refused before the process keeps the body.

Private note save, practice handoff, schedule import, and card upload verification
load the request with the framework parser or request.json(), then apply schema
length limits. The same gap is on every other POST on this app that still does
that. Capture note reads stop at a fixed cap; these tests use that behaviour as
the control.

A passing run reads at most the cap plus one chunk, and still reads a body that
fits under the cap. The cap is the sum of the schema string limits plus a small
JSON envelope, which is just above the largest allowed ASCII body (both image
fields for card upload). These tests fail while the whole body is buffered first.

The enrollment ASGI app is a different process and is not covered here.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

import pytest

from cosmas_os.api import app as api
from cosmas_os.api.auth import RequestIdentity

BOX = "00000000-0000-4000-8000-0000000000a1"
ACTOR = "00000000-0000-4000-8000-0000000000a2"
NOTE = "00000000-0000-4000-8000-0000000000a3"
TICKET = "00000000-0000-4000-8000-0000000000a4"
ENVELOPE = 8_192
CHUNK = 8_192
# Same literal read_capture_request uses for CaptureNoteRequest.
CAPTURE_NOTE_CAP = 270_336
# 503 is the capture-boundary failure used by note review and follow-up routes
# after the framework parser has already buffered the body.
REFUSAL = {400, 401, 403, 413, 422, 503}


@dataclass(frozen=True)
class Route:
    name: str
    path: str
    field_bytes: int

    @property
    def cap(self) -> int:
        return self.field_bytes + ENVELOPE


ROUTES = (
    Route("create workspace", "/workspaces", 100),
    Route("private note save", f"/workspaces/{BOX}/notes", 20_000),
    Route("private note review", f"/workspaces/{BOX}/notes/{NOTE}/review", 128),
    Route("follow-up propose", f"/workspaces/{BOX}/follow-ups", 4_500),
    Route("follow-up decide", f"/workspaces/{BOX}/follow-ups/{TICKET}/decide", 64),
    Route("follow-up complete", f"/workspaces/{BOX}/follow-ups/{TICKET}/complete", 2_000),
    Route("practice handoff", f"/practice-work/{TICKET}/handoffs", 164),
    Route("practice complete", f"/practice-work/{TICKET}/complete", 2_000),
    Route("workspace entry", f"/workspaces/{BOX}/entries", 20_160),
    Route("work link", f"/workspaces/{BOX}/work-links", 100),
    Route("schedule import", "/schedule/import", 1_000_000),
    Route("patient link attest", "/patient-links/attest", 400),
    Route("ticket edit", "/tickets/invented-ticket/edit", 4_000),
    Route("ticket decide", "/tickets/invented-ticket/decide", 2_000),
    Route("card upload verification", "/tickets/invented-ticket/upload-verify", 22_400_000),
    Route("account delete", "/account/delete", 64),
    Route("identity bind", "/admin/identities/bind", 710),
    Route("identity deactivate", "/admin/identities/deactivate", 510),
    Route("identity reactivate", "/admin/identities/reactivate", 510),
    Route("owner transfer", "/admin/owner/transfer", 510),
)


class IdleSession:
    """Stand-in for the database handle. Touching it means work started."""

    def __getattr__(self, name: str):
        raise AssertionError(f"session.{name} ran before the oversized body was refused")


@pytest.fixture
def signed_in_member():
    """Open the workspace gate and present one active human member.

    The real gate allows the request when the workspace is on. These routes then
    read the body for every such member, with no further role check first.
    """

    def member(request=None, session=None, authorization=None, x_box_id=None, x_actor_principal_id=None):
        return RequestIdentity(box_id=BOX, principal_id=ACTOR, auth_mode="synth_headers")

    def session():
        yield IdleSession()

    def connection():
        yield None

    previous = dict(api.app.dependency_overrides)
    api.app.dependency_overrides[api._identity] = member
    api.app.dependency_overrides[api.get_session] = session
    api.app.dependency_overrides[api._workspace_gate] = lambda response=None, request=None: None
    api.app.dependency_overrides[api._capture_note_gate] = lambda: None
    api.app.dependency_overrides[api._capture_connection] = connection
    try:
        yield
    finally:
        api.app.dependency_overrides.clear()
        api.app.dependency_overrides.update(previous)


def _body(filler: int) -> bytes:
    return b'{"content":"' + (b"A" * filler) + b'"}'


async def _post(path: str, payload: bytes, *, content_length: bool, authorization: bool) -> tuple[int, int]:
    pieces = [payload[offset : offset + CHUNK] for offset in range(0, len(payload), CHUNK)]
    pulled = 0
    index = 0
    status = None
    pulled_at_response = None

    async def receive():
        nonlocal pulled, index
        if index >= len(pieces):
            return {"type": "http.request", "body": b"", "more_body": False}
        part = pieces[index]
        index += 1
        pulled += len(part)
        return {"type": "http.request", "body": part, "more_body": index < len(pieces)}

    async def send(message):
        nonlocal status, pulled_at_response
        if message["type"] == "http.response.start":
            status = message["status"]
            pulled_at_response = pulled

    headers = [
        (b"content-type", b"application/json"),
        (b"x-cosmas-workspace-protocol", b"1"),
        (b"x-cosmas-draft-recovery", b"2"),
    ]
    if authorization:
        headers.append((b"authorization", b"Bearer placeholder"))
    if content_length:
        headers.append((b"content-length", str(len(payload)).encode()))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": headers,
        "client": ("203.0.113.10", 4430),
        "server": ("127.0.0.1", 8000),
    }
    await api.app(scope, receive, send)
    assert status is not None and pulled_at_response is not None
    return status, pulled_at_response


def _invoke(path: str, payload: bytes, *, content_length: bool, authorization: bool) -> tuple[int, int]:
    return asyncio.run(_post(path, payload, content_length=content_length, authorization=authorization))


@pytest.mark.parametrize("route", ROUTES, ids=[route.name for route in ROUTES])
@pytest.mark.parametrize("content_length", [False, True], ids=["chunked", "content-length"])
def test_oversized_json_is_refused_before_the_rest_is_read(signed_in_member, route: Route, content_length: bool):
    """A signed-in member's body past the cap must not be buffered to the end."""

    payload = _body(route.cap + (CHUNK * 2))
    status, pulled = _invoke(route.path, payload, content_length=content_length, authorization=True)
    assert len(payload) > route.cap + CHUNK
    assert status in REFUSAL, (route.name, status, pulled, len(payload))
    assert pulled <= route.cap + CHUNK, (route.name, pulled, len(payload), route.cap)
    assert pulled < len(payload), (route.name, pulled, len(payload))


@pytest.mark.parametrize("route", ROUTES, ids=[route.name for route in ROUTES])
def test_body_at_the_field_limit_is_still_read(signed_in_member, route: Route):
    """The cap sits above the allowed fields, so a max-size field is not cut off."""

    payload = _body(route.field_bytes)
    assert len(payload) <= route.cap
    status, pulled = _invoke(route.path, payload, content_length=False, authorization=True)
    assert status in REFUSAL, (route.name, status, pulled, len(payload))
    assert pulled == len(payload), (route.name, pulled, len(payload), route.cap)


@pytest.mark.parametrize(
    ("path", "field_bytes"),
    [
        (f"/workspaces/{BOX}/notes", 20_000),
        ("/schedule/import", 1_000_000),
        ("/tickets/invented-ticket/upload-verify", 22_400_000),
    ],
    ids=["private note save", "schedule import", "card upload verification"],
)
def test_unsigned_caller_cannot_force_the_whole_body_into_memory(path: str, field_bytes: int):
    """These three named routes buffer before the gate or the 401."""

    cap = field_bytes + ENVELOPE
    payload = _body(cap + (CHUNK * 2))
    status, pulled = _invoke(path, payload, content_length=False, authorization=False)
    assert status in REFUSAL | {404}, (path, status, pulled, len(payload))
    assert pulled <= cap + CHUNK, (path, pulled, len(payload), cap)
    assert pulled < len(payload), (path, pulled, len(payload))


def test_capture_note_stream_stops_at_its_byte_cap(signed_in_member):
    """The existing capture reader is the pattern these routes have to match."""

    payload = _body(CAPTURE_NOTE_CAP + (CHUNK * 2))
    status, pulled = _invoke(
        f"/workspaces/{BOX}/capture/notes",
        payload,
        content_length=False,
        authorization=True,
    )
    assert status == 422, (status, pulled, len(payload))
    assert CAPTURE_NOTE_CAP < pulled <= CAPTURE_NOTE_CAP + CHUNK
    assert pulled < len(payload)
