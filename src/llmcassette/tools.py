"""Record and replay the agent's tools (database lookups, MCP calls, side effects).

    @llmcassette.tool
    def issue_refund(order_id: str, amount: float) -> dict: ...

Outside a cassette the function just runs. Inside one, a call with the same
name and arguments returns the recorded result (or raises the recorded
error) without running the function.
"""

from __future__ import annotations

import functools
import importlib
import inspect
from typing import Any, Callable, Optional, TypeVar, overload

from . import _core as _cassette
from .errors import RecordedToolError
from .matching import to_jsonable

F = TypeVar("F", bound=Callable[..., Any])


def _bind(sig: Optional[inspect.Signature], args: tuple, kwargs: dict) -> dict:
    """Arguments by parameter name, defaults applied, self/cls left out."""
    if sig is None:
        return to_jsonable({"args": list(args), "kwargs": kwargs})
    try:
        bound = sig.bind(*args, **kwargs)
    except TypeError:
        return to_jsonable({"args": list(args), "kwargs": kwargs})
    bound.apply_defaults()
    named = dict(bound.arguments)
    for skip in ("self", "cls"):
        named.pop(skip, None)
    return to_jsonable(named)


def _error_record(exc: BaseException) -> dict:
    cls = type(exc)
    return {"type": f"{cls.__module__}.{cls.__qualname__}", "message": str(exc)}


def _raise_recorded(error: dict) -> None:
    type_name, message = error["type"], error.get("message", "")
    module_name, _, qualname = type_name.rpartition(".")
    try:
        obj: Any = importlib.import_module(module_name)
        for part in qualname.split("."):
            obj = getattr(obj, part)
        exc = obj(message)
    except Exception:
        raise RecordedToolError(type_name, message) from None
    if isinstance(exc, BaseException):
        raise exc
    raise RecordedToolError(type_name, message)


@overload
def tool(fn: F) -> F: ...
@overload
def tool(
    *, name: Optional[str] = None, dump: Optional[Callable[[Any], Any]] = None, load: Optional[Callable[[Any], Any]] = None
) -> Callable[[F], F]: ...


def tool(fn=None, *, name=None, dump=None, load=None):
    """Make a sync or async function record/replay its results inside a cassette.

    name: key in the cassette (default: function name).
    dump/load: turn a non-JSON result into stored data and back, e.g. for an
    MCP ``CallToolResult``: ``dump=lambda r: r.model_dump(mode="json"),
    load=CallToolResult.model_validate``.
    """

    def decorate(f: F) -> F:
        tool_name = name or f.__name__
        try:
            sig: Optional[inspect.Signature] = inspect.signature(f)
        except (TypeError, ValueError):
            sig = None
        to_store = dump or to_jsonable

        def before(args: tuple, kwargs: dict):
            cas = _cassette.current()
            if cas is None:
                return None, None, None
            call = {"kind": "tool", "name": tool_name, "args": _bind(sig, args, kwargs)}
            hit = cas.lookup(cas._key_of(call))
            if hit is None and not cas.can_record:
                raise cas.mismatch(call)
            return cas, call, hit

        def replay(hit: dict) -> Any:
            if "error" in hit:
                _raise_recorded(hit["error"])
            result = hit.get("result")
            return load(result) if load else result

        def store(cas, call: dict, result: Any = None, error: Optional[BaseException] = None) -> None:
            entry = dict(call)
            if error is not None:
                entry["error"] = _error_record(error)
            else:
                entry["result"] = to_jsonable(to_store(result))
            cas.record(entry)

        if inspect.iscoroutinefunction(f):

            @functools.wraps(f)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                cas, call, hit = before(args, kwargs)
                if cas is None:
                    return await f(*args, **kwargs)
                if hit is not None:
                    return replay(hit)
                try:
                    result = await f(*args, **kwargs)
                except Exception as exc:
                    store(cas, call, error=exc)
                    raise
                store(cas, call, result)
                return result

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(f)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            cas, call, hit = before(args, kwargs)
            if cas is None:
                return f(*args, **kwargs)
            if hit is not None:
                return replay(hit)
            try:
                result = f(*args, **kwargs)
            except Exception as exc:
                store(cas, call, error=exc)
                raise
            store(cas, call, result)
            return result

        return wrapper  # type: ignore[return-value]

    if fn is not None:
        return decorate(fn)
    return decorate
