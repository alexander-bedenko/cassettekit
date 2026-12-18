from __future__ import annotations

import enum
import os
from typing import Optional, Union

ENV_VAR = "CASSETTEKIT_RECORD_MODE"


class RecordMode(str, enum.Enum):
    ONCE = "once"
    """Record if the cassette file is missing; otherwise replay only."""
    NONE = "none"
    """Replay only, never touch the network. Default when CI is set."""
    NEW_EPISODES = "new_episodes"
    """Replay what matches, record what does not, keep everything."""
    UPDATE = "update"
    """Replay what matches, record what does not, drop recordings no longer used.

    Use after changing a prompt or a tool: the cassette ends up holding exactly
    what the agent does now.
    """
    ALL = "all"
    """Ignore recordings, call the real APIs, overwrite the cassette."""


# Set by the pytest plugin from --record-mode; wins over code and environment.
_override: Optional[RecordMode] = None


def set_override(mode: Union[str, RecordMode, None]) -> None:
    global _override
    _override = RecordMode(mode) if mode else None


def _truthy(value: Optional[str]) -> bool:
    return bool(value) and value.strip().lower() not in ("0", "false", "no", "")


def resolve(explicit: Union[str, RecordMode, None]) -> RecordMode:
    """--record-mode / env override > value in code > CI default > ONCE."""
    if _override is not None:
        return _override
    env = os.environ.get(ENV_VAR)
    if env:
        return RecordMode(env.strip().lower())
    if explicit is not None:
        return RecordMode(explicit)
    if _truthy(os.environ.get("CI")):
        return RecordMode.NONE
    return RecordMode.ONCE
