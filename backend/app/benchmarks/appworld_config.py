"""AppWorld settings and process environment; standard library only."""

import json
import os
from pathlib import Path
import re

DEFAULT_HOME = Path(__file__).resolve().parents[2] / "benchmarks/appworld"
PREPARE = "python benchmarks/appworld/prepare.py"
APPS = ("supervisor", "amazon", "file_system", "gmail", "phone", "simple_note", "splitwise", "spotify", "todoist", "venmo")


def read_config(home):
    try:
        config = json.loads((home / "config.json").read_text())
    except FileNotFoundError:
        raise FileNotFoundError(f"AppWorld is not prepared. Run {PREPARE}.") from None
    except (OSError, ValueError):
        raise ValueError("Cannot read AppWorld config.json") from None
    try:
        source = Path(config["source_root"])
        config["source_root"] = str((source if source.is_absolute() else home / source).resolve())
        if not re.fullmatch(r"[A-Za-z0-9_-]+", config["base_task_id"]):
            raise ValueError()
        apps = config.setdefault("apps", list(APPS))
        if not isinstance(apps, list) or not apps or any(app not in APPS for app in apps):
            raise ValueError()
        config["apps"] = list(dict.fromkeys(["supervisor", *apps]))
        for key, default, lower, upper in [("run_timeout_seconds", 600, 10, 3600),
                                           ("request_timeout_seconds", 60, 1, 300),
                                           ("setup_timeout_seconds", 90, 10, 300)]:
            value = config.setdefault(key, default)
            if type(value) is not int or not lower <= value <= upper:
                raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise ValueError("Invalid AppWorld config.json; see config.example.json") from None
    return config


def worker_environment(config, runtime):
    # Never inherit another benchmark's credentials, dotenv or Python paths.
    for name in ("home", "cache", "tmp", "world"):
        (runtime / name).mkdir(parents=True, exist_ok=True)
    return {
        "PATH": os.defpath, "LANG": "C.UTF-8", "TZ": "UTC", "OPENBLAS_NUM_THREADS": "1",
        "HOME": str(runtime / "home"), "TMPDIR": str(runtime / "tmp"),
        "XDG_CACHE_HOME": str(runtime / "cache"), "APPWORLD_CACHE": str(runtime / "cache/appworld"),
        "APPWORLD_ROOT": str(runtime / "world"), "PYTHON_DOTENV_DISABLED": "1",
        "NO_PROXY": "localhost,127.0.0.1,0.0.0.0", "no_proxy": "localhost,127.0.0.1,0.0.0.0",
    }


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
