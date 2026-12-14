"""Install only the dedicated ToolSandbox runtime and build its public catalog."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app.benchmarks.toolsandbox_config import DEFAULT_HOME, read_config, worker_environment


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path)
    args = parser.parse_args()
    home = DEFAULT_HOME
    config_path = home / "config.json"
    if not config_path.exists():
        config = json.loads((home / "config.example.json").read_text())
        if args.source_root:
            config["source_root"] = str(args.source_root.resolve())
        with config_path.open("x") as handle:
            os.chmod(config_path, 0o600)
            json.dump(config, handle, indent=2)
    elif args.source_root:
        parser.error("config.json already exists; edit source_root there instead of overwriting configuration")
    config = read_config(home)
    if not (Path(config["source_root"]) / "tool_sandbox").is_dir():
        parser.error("Clone the official ToolSandbox repository and set source_root in config.json")
    python = home / ".venv/bin/python"
    cache = home / "data/cache"
    cache.mkdir(parents=True, exist_ok=True)
    if uv := shutil.which("uv"):
        env = {**os.environ, "UV_CACHE_DIR": str(cache)}
        if not python.exists():
            subprocess.run([uv, "venv", "--python", sys.executable, str(home / ".venv")], env=env, check=True)
        subprocess.run([uv, "pip", "install", "--python", str(python), "-r", str(home / "requirements.txt")], env=env, check=True)
    else:
        if not python.exists():
            subprocess.run([sys.executable, "-m", "venv", str(home / ".venv")], check=True)
        subprocess.run([str(python), "-m", "pip", "install", "--cache-dir", str(cache), "-r", str(home / "requirements.txt")], check=True)
    subprocess.run(
        [str(python), "-I", "-B", str(home / "worker.py"), "catalog", "--home", str(home)],
        env=worker_environment(config, home / "data"), cwd=home, check=True,
    )
    print(f"ToolSandbox prepared in {home}. User simulator configuration: {config_path}")


if __name__ == "__main__":
    main()
