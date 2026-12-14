"""Download per-category filesystem fixtures, preserving source timestamps."""

import hashlib
import json
import os
import shutil
import stat
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import httpx

from app.config import Settings
from app.tasks.catalog import TaskDefinition


def fixture_directory(settings: Settings, task: TaskDefinition) -> Path:
    if task.category == "file_context":
        return settings.fixture_path
    return settings.fixture_path.parent / task.category


def extract_fixture(archive_path: Path, destination: Path, category: str) -> None:
    with zipfile.ZipFile(archive_path) as archive:
        entries = [item for item in archive.infolist() if "__MACOSX" not in Path(item.filename).parts]
        if len(entries) > 100000 or sum(item.file_size for item in entries) > 4 * 1024**3:
            raise ValueError("Filesystem fixture exceeds the extraction budget")
        root = destination.resolve()
        for item in entries:
            path = (root / item.filename).resolve()
            if not path.is_relative_to(root) or stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError("Unsafe path in filesystem fixture")
        for item in entries:
            path = Path(archive.extract(item, root))
            if not item.is_dir():
                stamp = datetime(*item.date_time, tzinfo=timezone.utc).timestamp()
                os.utime(path, (stamp, stamp))


def ensure_fixture(settings: Settings, task: TaskDefinition) -> Path:
    destination = fixture_directory(settings, task)
    if destination.is_dir():
        return destination
    url = (task.metadata.get("meta_data") or {}).get("stateUrl")
    expected = f"https://storage.mcpmark.ai/filesystem/{task.category}.zip"
    if url != expected:
        raise ValueError(f"Unsupported filesystem fixture URL for {task.category}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        temporary = Path(temporary)
        archive_path = temporary / "fixture.zip"
        digest, size = hashlib.sha256(), 0
        with httpx.stream("GET", url, follow_redirects=True, timeout=120) as response:
            response.raise_for_status()
            with archive_path.open("wb") as file:
                for chunk in response.iter_bytes():
                    size += len(chunk)
                    if size > 1024**3:
                        raise ValueError("Filesystem fixture exceeds the download budget")
                    digest.update(chunk)
                    file.write(chunk)
        unpacked = temporary / "unpacked"
        unpacked.mkdir()
        extract_fixture(archive_path, unpacked, task.category)
        candidates = [p for p in unpacked.rglob(task.category) if p.is_dir()]
        if (unpacked / task.category).is_dir():
            source = unpacked / task.category
        elif len(candidates) == 1:
            source = candidates[0]
        else:
            raise ValueError(f"Expected a {task.category} directory in the fixture archive")
        source.rename(destination)
        (destination.parent / f"{task.category}.source.json").write_text(json.dumps({
            "url": url, "archiveSha256": digest.hexdigest(), "bytes": size,
        }, indent=2) + "\n")
    return destination


def copy_fixture(settings: Settings, task: TaskDefinition, workspace: Path) -> None:
    source = ensure_fixture(settings, task)
    shutil.copytree(source, workspace, symlinks=False)


if __name__ == "__main__":
    from app.tasks.catalog import discover_tasks
    settings = Settings()
    seen = set()
    for task in discover_tasks(settings.mcpmark_root):
        if task.service == "filesystem" and task.category not in seen:
            print(f"Preparing {task.category}...", flush=True)
            print(ensure_fixture(settings, task), flush=True)
            seen.add(task.category)
