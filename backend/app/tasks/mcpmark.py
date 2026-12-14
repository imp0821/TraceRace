import hashlib
import json
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from app.config import Settings

TASK_ID = "mcpmark/filesystem/file_context"
TASK_RELATIVE_PATH = Path("tasks/filesystem/easy/file_context/file_splitting")
SERVER_VERSION = "2025.12.18"


def file_hashes(root: Path) -> dict[str, str]:
    return {
        str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*")) if path.is_file()
    }


@dataclass(frozen=True)
class MCPMarkTask:
    settings: Settings

    @property
    def source(self) -> Path:
        return self.settings.mcpmark_root / TASK_RELATIVE_PATH

    @property
    def description(self) -> str:
        return (self.source / "description.md").read_text()

    def preflight(self) -> None:
        for path in (self.source / "description.md", self.settings.filesystem_server):
            if not path.is_file():
                raise FileNotFoundError(f"Required task dependency is missing: {path}")
        if not (self.settings.fixture_path / "large_file.txt").is_file():
            raise FileNotFoundError("Task fixture missing; run python -m app.tasks.prepare")
        if not shutil.which("node"):
            raise FileNotFoundError("Node.js is required for the filesystem MCP server")

    def prepare(self, workspace: Path) -> dict[str, str]:
        self.preflight()
        # Per-run copy. Neither the cached inputs nor another run can be mutated.
        shutil.copytree(self.settings.fixture_path, workspace, symlinks=False)
        return file_hashes(workspace)

    def provenance(self) -> dict:
        commit = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=self.settings.mcpmark_root,
            capture_output=True, text=True, timeout=5,
        )
        return {
            "taskId": TASK_ID, "sourceCommit": commit.stdout.strip() or None,
            "descriptionSha256": hashlib.sha256((self.source / "description.md").read_bytes()).hexdigest(),
            "filesystemServerVersion": SERVER_VERSION,
        }

    def artifacts(self, workspace: Path, initial_hashes: dict[str, str]) -> list[dict]:
        files = []
        for name, digest in file_hashes(workspace).items():
            if initial_hashes.get(name) == digest:
                continue
            path = workspace / name
            content = path.read_bytes()
            try:
                text = content.decode("utf-8")
            except UnicodeDecodeError:
                text = None
            files.append({
                "path": name, "bytes": len(content), "sha256": digest,
                "characters": len(text) if text is not None else None,
                "preview": text[:2000] if text is not None else None,
            })
        return files

