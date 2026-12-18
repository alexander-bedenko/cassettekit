from __future__ import annotations

import difflib
import functools
import inspect
import os
import threading
from pathlib import Path
from typing import Any, Callable, Iterable, List, Optional, Tuple, TypeVar, Union

from . import _yaml, modes
from .errors import CassetteError, CassetteMismatchError
from .matching import DEFAULT_MATCH_ON, RequestMatcher, canonical_json, pretty_json
from .modes import RecordMode

FORMAT_VERSION = 1

F = TypeVar("F", bound=Callable[..., Any])
Key = Tuple[str, ...]

_active: List["Cassette"] = []
_active_lock = threading.RLock()

# Paths written during this process, for the pytest summary.
written_paths: List[Path] = []


def _adapters() -> list:
    """Libraries whose traffic a cassette records (each patches itself only if installed)."""
    from . import _httpx, _mcp

    return [_httpx, _mcp]


def current() -> Optional["Cassette"]:
    """The innermost cassette in use, if any."""
    with _active_lock:
        return _active[-1] if _active else None


class Cassette:
    """A file of recorded HTTP and tool interactions.

    Use it as a decorator (sync or async) or a context manager::

        @cassette("tests/cassettes/refund_flow.yaml")
        def test_refund_agent(): ...

        async with cassette("tests/cassettes/x.yaml"): ...
    """

    def __init__(
        self,
        path: Union[str, "os.PathLike[str]"],
        *,
        record_mode: Union[str, RecordMode, None] = None,
        match_on: Iterable[str] = DEFAULT_MATCH_ON,
        ignore_body_fields: Iterable[str] = (),
        ignore_query_params: Iterable[str] = (),
        filter_headers: Iterable[str] = (),
        allow_repeats: bool = True,
    ):
        self.path = Path(path)
        self._record_mode_arg = record_mode
        if record_mode is not None:
            RecordMode(record_mode)  # fail early on typos
        self.matcher = RequestMatcher(match_on, ignore_body_fields, ignore_query_params)
        self.extra_filtered_headers = {h.lower() for h in filter_headers}
        self.allow_repeats = allow_repeats
        self._lock = threading.RLock()
        self._reset()

    # ------------------------------------------------------------------ state

    def _reset(self) -> None:
        self.mode: RecordMode = RecordMode.ONCE
        self.interactions: List[dict] = []
        self._keys: List[Key] = []
        self._used: List[bool] = []
        self._file_existed = False
        self._dirty = False
        self.errors: List[CassetteMismatchError] = []
        self.played = 0
        self.recorded = 0

    @property
    def can_record(self) -> bool:
        if self.mode is RecordMode.NONE:
            return False
        if self.mode is RecordMode.ONCE:
            return not self._file_existed
        return True

    @property
    def can_replay(self) -> bool:
        return self.mode is not RecordMode.ALL

    def _key_of(self, interaction: dict) -> Key:
        kind = interaction.get("kind")
        if kind == "http":
            return ("http",) + self.matcher.key(interaction["request"])
        if kind == "tool":
            return ("tool", interaction["name"], canonical_json(interaction.get("args", {})))
        if kind == "mcp":
            from ._mcp import key_params

            params = canonical_json(key_params(interaction.get("params")))
            return ("mcp", interaction.get("server", ""), interaction["method"], params)
        raise CassetteError(f"{self.path}: unknown interaction kind {kind!r}")

    def _describe(self, interaction: dict) -> str:
        if interaction["kind"] == "http":
            return self.matcher.describe(interaction["request"])
        if interaction["kind"] == "mcp":
            from ._mcp import key_params

            server = interaction.get("server") or "?"
            return f"mcp {server} {interaction['method']}\n{pretty_json(key_params(interaction.get('params')))}"
        return f"tool {interaction['name']}\n{pretty_json(interaction.get('args', {}))}"

    def _load(self) -> None:
        try:
            data = _yaml.load(self.path) or {}
        except Exception as exc:
            raise CassetteError(f"cannot read cassette {self.path}: {exc}") from exc
        version = data.get("version", FORMAT_VERSION)
        if version > FORMAT_VERSION:
            raise CassetteError(f"{self.path} has format version {version}; upgrade cassettekit")
        for interaction in data.get("interactions") or []:
            self.interactions.append(interaction)
            self._keys.append(self._key_of(interaction))
            self._used.append(False)

    def _save(self) -> None:
        if self.mode is RecordMode.UPDATE:
            keep = [i for i, used in enumerate(self._used) if used]
            if len(keep) != len(self.interactions):
                self.interactions = [self.interactions[i] for i in keep]
                self._keys = [self._keys[i] for i in keep]
                self._used = [True] * len(keep)
                self._dirty = True
        if not self._dirty:
            return
        if not self.interactions and not self._file_existed:
            return
        _yaml.dump({"version": FORMAT_VERSION, "interactions": self.interactions}, self.path)
        self._dirty = False
        written_paths.append(self.path)

    # ------------------------------------------------------- used by adapters

    def lookup(self, key: Key) -> Optional[dict]:
        """The next unused recording with this key.

        Once all are used: record a new one if the cassette may record, else
        repeat the last one (if repeats are allowed).
        """
        if not self.can_replay:
            return None
        with self._lock:
            last_used = None
            for i, k in enumerate(self._keys):
                if k != key:
                    continue
                if not self._used[i]:
                    self._used[i] = True
                    self.played += 1
                    return self.interactions[i]
                last_used = i
            if last_used is not None and self.allow_repeats and not self.can_record:
                self.played += 1
                return self.interactions[last_used]
        return None

    def record(self, interaction: dict) -> None:
        with self._lock:
            self.interactions.append(interaction)
            self._keys.append(self._key_of(interaction))
            self._used.append(True)
            self._dirty = True
            self.recorded += 1

    def mismatch(self, interaction: dict) -> CassetteMismatchError:
        """Build (and remember) the error for a call that cannot be replayed or recorded."""
        wanted = self._describe(interaction)
        lines = [f"cassettekit: no recording matches this {interaction['kind']} call in {self.path}", ""]
        lines += ["  " + line for line in wanted.splitlines()[:40]]

        with self._lock:
            candidates = [self._describe(i) for i in self.interactions if i["kind"] == interaction["kind"]]
        if candidates:
            best = max(candidates, key=lambda c: difflib.SequenceMatcher(None, c, wanted).ratio())
            diff = list(difflib.unified_diff(best.splitlines(), wanted.splitlines(), "recorded", "now", lineterm="", n=2))
            if diff:
                lines += ["", "Closest recording differs:"] + ["  " + d for d in diff[:60]]
                if len(diff) > 60:
                    lines.append(f"  ... {len(diff) - 60} more diff lines")

        if self.mode is RecordMode.NONE:
            why = "record mode is 'none' (replay only)"
            if not self._file_existed:
                why += " and the cassette file does not exist"
        else:
            why = "record mode is 'once' and the cassette already exists"
        lines += [
            "",
            f"It was not recorded because {why}.",
            "If the change is intended, re-record with  pytest --record-mode=update",
            f"(or {modes.ENV_VAR}=update), then review the cassette diff.",
        ]
        error = CassetteMismatchError("\n".join(lines))
        with self._lock:
            self.errors.append(error)
        return error

    # ------------------------------------------------------- enter / exit API

    def _start(self) -> "Cassette":
        self._reset()
        self.mode = modes.resolve(self._record_mode_arg)
        self._file_existed = self.path.exists()
        if self._file_existed and self.mode is not RecordMode.ALL:
            self._load()
        with _active_lock:
            _active.append(self)
            for adapter in _adapters():
                adapter.install()
        return self

    def _stop(self, raise_errors: bool = True, exc: Optional[BaseException] = None) -> None:
        with _active_lock:
            if self in _active:
                _active.remove(self)
            if not _active:
                for adapter in _adapters():
                    adapter.uninstall()
        self._save()
        nested = _find_mismatch(exc) if exc is not None and not isinstance(exc, CassetteMismatchError) else None
        if nested is not None:
            # Task groups (anyio, asyncio.TaskGroup) wrap it in an ExceptionGroup; surface it.
            raise nested from exc
        if raise_errors and self.errors:
            # The agent code swallowed the mismatch; still fail the test.
            raise self.errors[0]

    def __enter__(self) -> "Cassette":
        return self._start()

    def __exit__(self, exc_type, exc, tb) -> None:
        self._stop(raise_errors=exc is None, exc=exc)

    async def __aenter__(self) -> "Cassette":
        return self._start()

    async def __aexit__(self, exc_type, exc, tb) -> None:
        self._stop(raise_errors=exc is None, exc=exc)

    def __call__(self, fn: F) -> F:
        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                async with self:
                    return await fn(*args, **kwargs)

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            with self:
                return fn(*args, **kwargs)

        return wrapper  # type: ignore[return-value]

    def __repr__(self) -> str:
        return f"<Cassette {self.path} mode={self.mode.value} played={self.played} recorded={self.recorded}>"


def _find_mismatch(exc: BaseException) -> Optional[CassetteMismatchError]:
    if isinstance(exc, CassetteMismatchError):
        return exc
    for inner in getattr(exc, "exceptions", None) or ():
        found = _find_mismatch(inner)
        if found is not None:
            return found
    return None


def cassette(path: Union[str, "os.PathLike[str]"], **options: Any) -> Cassette:
    """Create a cassette; see :class:`Cassette` for the options."""
    return Cassette(path, **options)
