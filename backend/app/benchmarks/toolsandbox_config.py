"""ToolSandbox configuration shared with its worker; standard library only."""

import hashlib
import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_HOME = Path(__file__).resolve().parents[2] / "benchmarks/toolsandbox"
PREPARE = "python benchmarks/toolsandbox/prepare.py"


def read_config(home: Path) -> dict:
    try:
        config = json.loads((home / "config.json").read_text())
    except FileNotFoundError:
        raise FileNotFoundError(f"ToolSandbox is not prepared. Run {PREPARE}.") from None
    except (ValueError, OSError):
        raise ValueError("Cannot read ToolSandbox config.json") from None
    try:
        source = Path(config["source_root"])
        config["source_root"] = str((source if source.is_absolute() else home / source).resolve())
        user = config["user"]
        if not isinstance(user["base_url"], str):
            raise ValueError()
        url = urlsplit(user["base_url"])
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password
                or url.query or url.fragment or url.port == 0):
            raise ValueError()
        if not isinstance(user["model"], str) or not user["model"].strip():
            raise ValueError()
        for key, default, minimum, maximum in [
            ("seed", 7, 0, 2**32 - 1), ("max_messages", 30, 1, 100),
            ("request_timeout_seconds", 60, 1, 300), ("run_timeout_seconds", 600, 10, 3600),
        ]:
            value = config.setdefault(key, default)
            if type(value) is not int or not minimum <= value <= maximum:
                raise ValueError()
        if not isinstance(user.setdefault("api_key", ""), str):
            raise ValueError()
        if not isinstance(config.setdefault("rapid_api_key", ""), str):
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise ValueError("Invalid ToolSandbox config.json; see config.example.json") from None
    return config


def source_digest(source: Path) -> str:
    if not (source / "tool_sandbox/common/scenario.py").is_file():
        raise FileNotFoundError("ToolSandbox source_root does not contain the official package")
    digest = hashlib.sha256()
    for path in sorted((source / "tool_sandbox").rglob("*.py")):
        digest.update(str(path.relative_to(source)).encode() + b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()


def source_commit(source: Path) -> str | None:
    try:
        result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=source, capture_output=True, text=True)
    except FileNotFoundError:
        return None
    return result.stdout.strip() if result.returncode == 0 else None


def worker_environment(config: dict, runtime_root: Path) -> dict[str, str]:
    # Do not inherit MCPMark/AppWorld credentials, PYTHONPATH, or another venv.
    env = {
        "PATH": os.defpath, "LANG": "C.UTF-8", "TZ": "UTC",
        "POLARS_MAX_THREADS": "2", "OPENBLAS_NUM_THREADS": "1",
        "HOME": str(runtime_root / "home"), "XDG_CACHE_HOME": str(runtime_root / "cache"),
        "TMPDIR": str(runtime_root / "tmp"),
    }
    for name in ("home", "cache", "tmp"):
        (runtime_root / name).mkdir(parents=True, exist_ok=True)
    if config.get("rapid_api_key"):
        env["RAPID_API_KEY"] = config["rapid_api_key"]
    return env


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
