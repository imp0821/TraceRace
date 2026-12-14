"""Serve the production frontend and API from one process and one origin."""

import os
from pathlib import Path

from fastapi.staticfiles import StaticFiles

from app.config import BACKEND_DIR, Settings
from app.main import create_app


def create_web_app(settings: Settings | None = None, static_directory: Path | None = None):
    directory = static_directory or Path(
        os.environ.get("TRACERACE_STATIC_DIR", str(BACKEND_DIR.parent / "demo/dist"))
    )
    if not (directory / "index.html").is_file():
        raise RuntimeError(f"Frontend build missing at {directory}; run npm run build in demo/.")
    application = create_app(settings)
    # API routes must precede the root mount. Only the compiled frontend is public.
    application.mount("/", StaticFiles(directory=directory, html=True), name="frontend")
    return application
