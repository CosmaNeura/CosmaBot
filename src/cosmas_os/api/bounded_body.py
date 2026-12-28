"""Byte caps for request bodies that FastAPI reads itself.

FastAPI buffers the whole body of a route with a body parameter before any
dependency (workspace gate, identity, session) runs, and Starlette's
``Request.body()`` joins every chunk with no maximum. Routes on this app that
let the framework read the body declare a cap with ``body_limit``; the request
stream stops as soon as the cap is passed, before JSON parsing or validation.
"""

from __future__ import annotations

from collections.abc import Callable, Coroutine, Iterable
from typing import Any

from fastapi import HTTPException
from fastapi.routing import APIRoute, iter_route_contexts
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import BaseRoute

# Field names, UUIDs, digests, numbers and some multibyte text above the
# schema's own string limits.
JSON_ENVELOPE_BYTES = 8192

_LIMIT_ATTRIBUTE = "__cosmas_body_limit__"


def body_limit[F: Callable[..., Any]](maximum_bytes: int) -> Callable[[F], F]:
    if type(maximum_bytes) is not int or maximum_bytes < 1:
        raise ValueError("body limit must be a positive byte count")

    def mark(endpoint: F) -> F:
        setattr(endpoint, _LIMIT_ATTRIBUTE, maximum_bytes)
        return endpoint

    return mark


def _too_large() -> HTTPException:
    # 422, the status these routes already return for an over-length field.
    return HTTPException(422, "request_too_large", headers={"Cache-Control": "no-store"})


class BoundedBodyRequest(Request):
    maximum_bytes: int

    async def body(self) -> bytes:
        if not hasattr(self, "_body"):
            declared = self.headers.getlist("content-length")
            if any(value.isascii() and value.isdigit() and int(value) > self.maximum_bytes for value in declared):
                raise _too_large()
            data = bytearray()
            async for chunk in self.stream():
                if len(data) + len(chunk) > self.maximum_bytes:
                    raise _too_large()
                data.extend(chunk)
            self._body = bytes(data)
        return self._body


class BoundedBodyRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()
        maximum = getattr(self.endpoint, _LIMIT_ATTRIBUTE, None)
        if maximum is None:
            if self.body_field is not None:
                raise RuntimeError(f"{self.path} reads a request body without a byte cap")
            return handler

        async def bounded(request: Request) -> Response:
            capped = BoundedBodyRequest(request.scope, request.receive)
            capped.maximum_bytes = maximum
            return await handler(capped)

        return bounded


def require_body_limits(routes: Iterable[BaseRoute]) -> None:
    """Refuse to start when any route lets the framework buffer an uncapped body."""

    unbounded = [
        str(context.path) for context in iter_route_contexts(list(routes))
        if isinstance(route := context.original_route, APIRoute) and route.body_field is not None
        and (not isinstance(route, BoundedBodyRoute) or getattr(route.endpoint, _LIMIT_ATTRIBUTE, None) is None)
    ]
    if unbounded:
        raise RuntimeError(f"routes read a request body without a byte cap: {', '.join(unbounded)}")
