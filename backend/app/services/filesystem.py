import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


@asynccontextmanager
async def filesystem_session(server: Path, workspace: Path):
    # The official server enforces the allowed directory; it cannot read the
    # verifier, model weights, credentials, cached fixtures or other runs.
    workspace = workspace.resolve()
    # The allowlist does not set the server's cwd. Resolve relative tool paths
    # in this run's workspace instead of the API process's working directory.
    params = StdioServerParameters(
        command="node", args=[str(server.resolve()), str(workspace)], cwd=str(workspace),
    )
    try:
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=30)) as session:
                await asyncio.wait_for(session.initialize(), timeout=30)
                yield session
    except BaseExceptionGroup as error:
        # AnyIO wraps errors from our agent loop. Preserve their type so a token
        # budget failure is not mislabeled as an MCP/infrastructure outage.
        original: BaseException = error
        while isinstance(original, BaseExceptionGroup) and len(original.exceptions) == 1:
            original = original.exceptions[0]
        if original is error:
            raise
        raise original from error
