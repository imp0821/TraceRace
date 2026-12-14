"""Download the original MCPMark fixture once; never synthesize benchmark inputs."""

import hashlib
import io
import json
import shutil
import stat
import tempfile
import zipfile
from pathlib import Path

import httpx

from app.config import Settings
from app.tasks.mcpmark import MCPMarkTask


def prepare(settings: Settings) -> Path:
    metadata = json.loads((MCPMarkTask(settings).source / "meta.json").read_text())
    url = metadata["meta_data"]["stateUrl"]
    if url != "https://storage.mcpmark.ai/filesystem/file_context.zip":
        raise ValueError("Unexpected fixture URL; review task metadata before downloading")
    if settings.fixture_path.exists():
        raise FileExistsError(f"Fixture already exists: {settings.fixture_path}")
    data = bytearray()
    with httpx.stream("GET", url, follow_redirects=True, timeout=60) as response:
        response.raise_for_status()
        for chunk in response.iter_bytes():
            data.extend(chunk)
            if len(data) > 32 * 1024 * 1024:
                raise ValueError("Fixture archive exceeds the download budget")
    settings.fixture_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=settings.fixture_path.parent) as temporary:
        root = Path(temporary).resolve()
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(item.file_size for item in archive.infolist()) > 64 * 1024 * 1024:
                raise ValueError("Fixture archive exceeds the extraction budget")
            for item in archive.infolist():
                destination = (root / item.filename).resolve()
                if not destination.is_relative_to(root) or stat.S_ISLNK(item.external_attr >> 16):
                    raise ValueError("Unsafe fixture archive path")
            archive.extractall(root)
        candidates = [path.parent for path in root.rglob("file_01.txt") if "__MACOSX" not in path.parts]
        if len(candidates) != 1 or not all((candidates[0] / f"file_{i:02d}.txt").is_file() for i in range(1, 6)):
            raise ValueError("Unexpected fixture layout")
        shutil.copytree(candidates[0], settings.fixture_path)
    receipt = {"url": url, "archiveSha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
    (settings.fixture_path.parent / "file_context.source.json").write_text(json.dumps(receipt, indent=2) + "\n")
    return settings.fixture_path


if __name__ == "__main__":
    print(prepare(Settings()))
