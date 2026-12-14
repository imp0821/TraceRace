"""Connect the existing dedicated AppWorld installation to the web worker."""
import json
from pathlib import Path
import shutil
import subprocess

home = Path(__file__).resolve().parent
backend = home.parents[1]
python = backend / ".appworld-venv/bin/python"
if not python.is_file():
    raise SystemExit("Install AppWorld and its MCP dependencies in backend/.appworld-venv first.")
subprocess.run([str(python), "-I", "-c", "import appworld, mcp, httpx; from appworld.apps.supervisor import apis"], check=True)
if not (home / ".venv").exists():
    (home / ".venv").symlink_to(backend / ".appworld-venv", target_is_directory=True)
if not (home / "config.json").exists():
    shutil.copyfile(home / "config.example.json", home / "config.json")
    (home / "config.json").chmod(0o600)
config = json.loads((home / "config.json").read_text())
source = (home / config["source_root"]).resolve()
if not (source / "data/tasks" / config["base_task_id"] / "specs.json").is_file():
    raise SystemExit("AppWorld data is missing; run .appworld-venv/bin/python -m app.tasks.prepare_appworld first.")
print("AppWorld web environment is prepared; dependencies remain in .appworld-venv.")
