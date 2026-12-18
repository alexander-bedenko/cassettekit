"""How a live request is matched against recorded ones.

Requests are stored as plain dicts::

    {"method": "POST", "url": "...", "headers": {...},
     "body": {"json": ...} | {"text": "..."} | {"base64": "..."} | None}

A matcher turns such a dict into a hashable key; two requests match when
their keys are equal.
"""

from __future__ import annotations

import copy
import dataclasses
import json
from typing import Any, Iterable, Sequence, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

DEFAULT_MATCH_ON: Tuple[str, ...] = ("method", "url", "body")
_KNOWN = {"method", "url", "path", "body"}


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=to_jsonable_default)


def pretty_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, indent=2, default=to_jsonable_default)


def to_jsonable_default(obj: Any) -> Any:
    """json.dumps fallback for values agents commonly pass around."""
    dump = getattr(obj, "model_dump", None)  # pydantic v2
    if callable(dump):
        return dump(mode="json")
    as_dict = getattr(obj, "dict", None)  # pydantic v1
    if callable(as_dict) and hasattr(obj, "__fields__"):
        return as_dict()
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.asdict(obj)
    if isinstance(obj, (set, frozenset)):
        return sorted(obj, key=repr)
    if isinstance(obj, bytes):
        return obj.decode("utf-8", "replace")
    return repr(obj)


def to_jsonable(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False, default=to_jsonable_default))


def _drop_path(value: Any, parts: Sequence[str]) -> None:
    if isinstance(value, list):
        for item in value:
            _drop_path(item, parts)
        return
    if not isinstance(value, dict) or not parts:
        return
    head, rest = parts[0], parts[1:]
    if not rest:
        value.pop(head, None)
    elif head in value:
        _drop_path(value[head], rest)


class RequestMatcher:
    def __init__(
        self,
        match_on: Iterable[str] = DEFAULT_MATCH_ON,
        ignore_body_fields: Iterable[str] = (),
        ignore_query_params: Iterable[str] = (),
    ):
        self.match_on = tuple(match_on)
        unknown = set(self.match_on) - _KNOWN
        if unknown:
            raise ValueError(f"unknown match_on fields {sorted(unknown)}; known: {sorted(_KNOWN)}")
        self.ignore_body_fields = [tuple(f.split(".")) for f in ignore_body_fields]
        self.ignore_query_params = set(ignore_query_params)

    def _url(self, url: str, with_host: bool = True) -> str:
        parts = urlsplit(url)
        query = sorted((k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k not in self.ignore_query_params)
        if with_host:
            return urlunsplit((parts.scheme, parts.netloc.lower(), parts.path, urlencode(query), ""))
        return urlunsplit(("", "", parts.path, urlencode(query), ""))

    def body_view(self, body: Any) -> Any:
        """The part of a stored body that matching looks at."""
        if not body:
            return None
        if "json" in body:
            data = copy.deepcopy(body["json"])
            for path in self.ignore_body_fields:
                _drop_path(data, path)
            return data
        return body.get("text", body.get("base64"))

    def key(self, request: dict) -> Tuple[str, ...]:
        key = []
        for field in self.match_on:
            if field == "method":
                key.append(request["method"].upper())
            elif field == "url":
                key.append(self._url(request["url"]))
            elif field == "path":
                key.append(self._url(request["url"], with_host=False))
            elif field == "body":
                key.append(canonical_json(self.body_view(request.get("body"))))
        return tuple(key)

    def describe(self, request: dict) -> str:
        head = f"{request['method'].upper()} {self._url(request['url'])}"
        body = self.body_view(request.get("body"))
        if body is None:
            return head
        return head + "\n" + (pretty_json(body) if not isinstance(body, str) else body)
