from __future__ import annotations


class CassetteError(Exception):
    """Misconfiguration or an unreadable cassette file."""


class CassetteMismatchError(BaseException):
    """A request or tool call has no recording and the cassette may not record it.

    Derives from BaseException on purpose, like ``pytest.fail``: LLM SDKs wrap
    every ``Exception`` raised by the transport into a connection error and
    retry it with backoff. Deriving from BaseException lets the clear message
    reach the test instead.
    """


class RecordedToolError(Exception):
    """Replays a recorded tool exception whose original class cannot be rebuilt."""

    def __init__(self, type_name: str, message: str):
        super().__init__(f"{type_name}: {message}")
        self.type_name = type_name
        self.message = message
