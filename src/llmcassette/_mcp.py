"""Records and replays MCP client traffic (the official ``mcp`` SDK, version 2).

Every request a ``ClientSession`` sends (``initialize``, ``server/discover``,
``tools/list``, ``tools/call``, ``resources/read``, ``prompts/get``, ...)
goes through its dispatcher's ``send_raw_request(method, params)``, which
returns the raw JSON result. Wrapping the dispatcher of each session records
those pairs, whatever the transport (stdio, Streamable HTTP, in-process).
The SDK still validates and parses replayed results exactly as live ones.
"""

from __future__ import annotations

import copy
from typing import Any, Callable, List, Optional, Tuple

from . import _core as _cassette

_patches: List[Tuple[type, str, Callable[..., Any]]] = []


def _server_name(session: Any) -> str:
    info = getattr(session, "server_info", None)
    return getattr(info, "name", None) or ""


def key_params(params: Any) -> Any:
    """Params as matched: ``_meta`` (protocol version, client info, progress
    tokens) is left out so SDK upgrades do not invalidate cassettes."""
    if isinstance(params, dict) and "_meta" in params:
        params = {k: v for k, v in params.items() if k != "_meta"}
    return params or {}


class _RecordingDispatcher:
    """Delegates everything to the real dispatcher except ``send_raw_request``."""

    def __init__(self, session: Any, inner: Any):
        self._llmcassette_session = session
        self._llmcassette_inner = inner

    def __getattr__(self, name: str) -> Any:
        return getattr(self._llmcassette_inner, name)

    async def send_raw_request(self, method: str, params: Any, opts: Any = None) -> Any:
        inner = self._llmcassette_inner
        cas = _cassette.current()
        if cas is None:
            return await inner.send_raw_request(method, params, opts)

        call = {
            "kind": "mcp",
            "server": _server_name(self._llmcassette_session),
            "method": method,
            "params": copy.deepcopy(params) if params else {},
        }
        hit = cas.lookup(cas._key_of(call))
        if hit is not None:
            if "error" in hit:
                from mcp.shared.exceptions import MCPError

                err = hit["error"]
                raise MCPError(err["code"], err["message"], err.get("data"))
            return copy.deepcopy(hit["result"])
        if not cas.can_record:
            raise cas.mismatch(call)

        from mcp.shared.exceptions import MCPError

        try:
            result = await inner.send_raw_request(method, params, opts)
        except MCPError as exc:
            error = {"code": exc.code, "message": exc.message}
            if exc.data is not None:
                error["data"] = exc.data
            cas.record({**call, "error": error})
            raise
        cas.record({**call, "result": copy.deepcopy(result)})
        return result


def _wrap(session: Any) -> None:
    dispatcher = getattr(session, "_dispatcher", None)
    if dispatcher is not None and not isinstance(dispatcher, _RecordingDispatcher):
        session._dispatcher = _RecordingDispatcher(session, dispatcher)


def install() -> None:
    if _patches:
        return
    try:
        from mcp.client.session import ClientSession
    except ImportError:
        return
    if not hasattr(ClientSession, "send_request"):  # pragma: no cover
        return

    def patch(name: str, make: Callable[[Callable[..., Any]], Callable[..., Any]]) -> None:
        original = ClientSession.__dict__.get(name)
        if original is None:
            return
        _patches.append((ClientSession, name, original))
        setattr(ClientSession, name, make(original))

    def wrap_init(original):
        def __init__(self, *args, **kwargs):
            original(self, *args, **kwargs)
            _wrap(self)

        return __init__

    def wrap_async(original):
        async def method(self, *args, **kwargs):
            _wrap(self)  # sessions built before the cassette started
            return await original(self, *args, **kwargs)

        method.__name__ = original.__name__
        return method

    patch("__init__", wrap_init)
    for name in ("__aenter__", "send_request", "send_discover"):
        patch(name, wrap_async)


def uninstall() -> None:
    while _patches:
        cls, name, original = _patches.pop()
        setattr(cls, name, original)


# --------------------------------------------------------------- offline mode


class transport:
    """Wrap a real MCP transport so replay runs never start the server.

        server = llmcassette.mcp.transport(stdio_client(StdioServerParameters(command="my-server")))
        async with Client(server) as client: ...

    While recording (or with no cassette) it enters the real transport.
    When the active cassette can only replay, it hands the client a pair of
    in-memory streams instead: every request is answered from the cassette,
    so no process is spawned, no URL is called and no credentials are needed.
    """

    def __init__(self, real: Any):
        self._real = real
        self._entered: Optional[Any] = None
        self._streams: Optional[Tuple[Any, Any, Any, Any]] = None

    @property
    def offline(self) -> bool:
        cas = _cassette.current()
        return cas is not None and not cas.can_record

    async def __aenter__(self) -> Any:
        if not self.offline:
            self._entered = self._real
            return await self._real.__aenter__()
        import math

        import anyio

        to_client_send, to_client_recv = anyio.create_memory_object_stream(0)
        from_client_send, from_client_recv = anyio.create_memory_object_stream(math.inf)
        self._streams = (to_client_send, to_client_recv, from_client_send, from_client_recv)
        return to_client_recv, from_client_send

    async def __aexit__(self, exc_type, exc, tb) -> Any:
        if self._entered is not None:
            entered, self._entered = self._entered, None
            return await entered.__aexit__(exc_type, exc, tb)
        if self._streams is not None:
            for stream in self._streams:
                await stream.aclose()
            self._streams = None
        return None
