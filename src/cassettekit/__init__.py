"""cassettekit: record and replay LLM and tool calls for agent tests."""

from ._core import Cassette, cassette, current
from .errors import CassetteError, CassetteMismatchError, RecordedToolError
from .modes import RecordMode
from . import mcp
from .tools import tool

__all__ = [
    "Cassette",
    "CassetteError",
    "CassetteMismatchError",
    "RecordMode",
    "RecordedToolError",
    "cassette",
    "current",
    "tool",
]
__version__ = "0.1.0"
