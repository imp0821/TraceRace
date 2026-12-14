"""AppWorld MCP transport shared by its isolated worker and standalone CLI."""

import json
import os
import socket
import sys
from contextlib import ExitStack, asynccontextmanager
from datetime import timedelta
from pathlib import Path

from jsonschema import Draft202012Validator
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


def distinct_service_ports():
    """Choose both ports while holding both sockets, avoiding immediate reuse."""
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) for _ in range(2)]
        for sock in sockets:
            sock.bind(('127.0.0.1', 0))
        return tuple(sock.getsockname()[1] for sock in sockets)


@asynccontextmanager
async def appworld_session(root: Path, api_url: str, apps: list[str], log_path: Path):
    params = StdioServerParameters(
        command=sys.executable,
        args=[
            "-m", "appworld.cli", "serve", "mcp", "stdio", "--root", str(root),
            "--app-names", ",".join(apps), "--remote-apis-url", api_url,
        ],
        env=dict(os.environ), cwd=str(root),
    )
    with log_path.open("w") as log:
        async with stdio_client(params, errlog=log) as (read, write):
            async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=30)) as session:
                await session.initialize()
                yield session


def unpack_result(raw: dict, output_schema: dict | None = None) -> tuple[object, bool]:
    """AppWorld wraps API payloads in response and may omit MCP's isError flag.

    Read APIs have distinct success/failure schemas, so a message-only API failure
    must not be treated as a successful lookup. Some mutation APIs use identical
    message schemas for success and failure; their outcome needs a state check.
    """
    data = raw.get("structuredContent")
    if data is None:
        text = "\n".join(item.get("text", "") for item in raw.get("content", []) if item.get("type") == "text")
        try:
            data = json.loads(text)
        except ValueError:
            data = {"message": text}
    payload = data.get("response", data) if isinstance(data, dict) else data
    is_error = bool(raw.get("isError"))
    if isinstance(payload, dict):
        is_error |= payload.get("is_error") is True
    success_schemas = [
        schema for schema in (output_schema or {}).get("anyOf", [])
        if schema.get("title") == "Success Response"
    ]
    if success_schemas:
        is_error |= not any(Draft202012Validator(schema).is_valid(data) for schema in success_schemas)
    return payload, is_error
