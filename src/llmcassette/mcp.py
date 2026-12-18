"""MCP support. Recording works automatically for any ``mcp.ClientSession``
(and ``mcp.Client``) used inside a cassette; ``transport`` additionally keeps
replay runs from starting the server at all."""

from ._mcp import transport

__all__ = ["transport"]
