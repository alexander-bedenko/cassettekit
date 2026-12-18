"""Intercepts httpx (and its successor httpx2) at the transport level.

The Anthropic, OpenAI, Mistral, Groq and most other Python LLM SDKs (and
LangChain on top of them) send requests through httpx; current Anthropic and
OpenAI SDKs use httpx2, which has the same API. Patching the two default
transports of whichever is installed covers them all, including streaming
(SSE) responses, which are stored whole and replayed byte for byte.
"""

from __future__ import annotations

import base64
import fnmatch
import importlib
import json
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import _core as _cassette

HTTP_MODULES = ("httpx", "httpx2")

# Never written to a cassette.
SECRET_HEADERS = {
    "authorization", "proxy-authorization", "x-api-key", "api-key", "x-goog-api-key",
    "cookie", "set-cookie", "openai-organization", "openai-project", "anthropic-organization-id",
}
# Request headers that only add noise to cassette diffs (machine, SDK version, ...).
NOISY_REQUEST_HEADERS = {
    "user-agent", "accept-encoding", "connection", "host", "content-length", "x-stainless-*",
}
# Response headers that would be wrong after the body is stored decoded.
NOISY_RESPONSE_HEADERS = {
    "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "date",
}

# (class, attribute name, original function) for every patch in place.
_patches: List[Tuple[type, str, Callable[..., Any]]] = []


def _filtered(headers: Any, drop: set) -> dict:
    out = {}
    for name, value in headers.items():
        lname = name.lower()
        if any(fnmatch.fnmatchcase(lname, pattern) for pattern in drop):
            continue
        out[lname] = value
    return out


def encode_body(content: bytes, content_type: str) -> Optional[dict]:
    if not content:
        return None
    if "json" in content_type.lower():
        try:
            return {"json": json.loads(content)}
        except ValueError:
            pass
    try:
        return {"text": content.decode("utf-8")}
    except UnicodeDecodeError:
        return {"base64": base64.b64encode(content).decode("ascii")}


def decode_body(body: Optional[dict]) -> bytes:
    if not body:
        return b""
    if "json" in body:
        return json.dumps(body["json"], ensure_ascii=False).encode("utf-8")
    if "text" in body:
        return body["text"].encode("utf-8")
    return base64.b64decode(body["base64"])


def request_to_dict(request: Any, content: bytes, cas: "_cassette.Cassette") -> dict:
    drop = SECRET_HEADERS | NOISY_REQUEST_HEADERS | cas.extra_filtered_headers
    return {
        "method": request.method,
        "url": str(request.url),
        "headers": _filtered(request.headers, drop),
        "body": encode_body(content, request.headers.get("content-type", "")),
    }


def response_to_dict(response: Any, cas: "_cassette.Cassette") -> dict:
    drop = SECRET_HEADERS | NOISY_RESPONSE_HEADERS | cas.extra_filtered_headers
    return {
        "status": response.status_code,
        "headers": _filtered(response.headers, drop),
        "body": encode_body(response.content, response.headers.get("content-type", "")),
    }


def _replay(cas: "_cassette.Cassette", req: dict) -> Optional[dict]:
    hit = cas.lookup(("http",) + cas.matcher.key(req))
    if hit is not None:
        return hit["response"]
    if not cas.can_record:
        raise cas.mismatch({"kind": "http", "request": req})
    return None


def _make_handlers(module: Any) -> Dict[str, Callable[..., Any]]:
    """Patched transport methods bound to one HTTP library (httpx or httpx2)."""
    Response = module.Response
    original_sync = module.HTTPTransport.handle_request
    original_async = module.AsyncHTTPTransport.handle_async_request

    def build(data: dict, request: Any) -> Any:
        return Response(
            status_code=data["status"],
            headers=list((data.get("headers") or {}).items()),
            content=decode_body(data.get("body")),
            request=request,
        )

    def handle_request(self: Any, request: Any) -> Any:
        cas = _cassette.current()
        if cas is None:
            return original_sync(self, request)
        req = request_to_dict(request, request.read(), cas)
        hit = _replay(cas, req)
        if hit is not None:
            return build(hit, request)
        response = original_sync(self, request)
        try:
            response.read()
        finally:
            response.close()
        resp = response_to_dict(response, cas)
        cas.record({"kind": "http", "request": req, "response": resp})
        return build(resp, request)

    async def handle_async_request(self: Any, request: Any) -> Any:
        cas = _cassette.current()
        if cas is None:
            return await original_async(self, request)
        req = request_to_dict(request, await request.aread(), cas)
        hit = _replay(cas, req)
        if hit is not None:
            return build(hit, request)
        response = await original_async(self, request)
        try:
            await response.aread()
        finally:
            await response.aclose()
        resp = response_to_dict(response, cas)
        cas.record({"kind": "http", "request": req, "response": resp})
        return build(resp, request)

    return {"handle_request": handle_request, "handle_async_request": handle_async_request}


def install() -> None:
    if _patches:
        return
    for name in HTTP_MODULES:
        try:
            module = importlib.import_module(name)
        except ImportError:
            continue
        handlers = _make_handlers(module)
        for cls, attr in ((module.HTTPTransport, "handle_request"), (module.AsyncHTTPTransport, "handle_async_request")):
            _patches.append((cls, attr, getattr(cls, attr)))
            setattr(cls, attr, handlers[attr])


def uninstall() -> None:
    while _patches:
        cls, attr, original = _patches.pop()
        setattr(cls, attr, original)
