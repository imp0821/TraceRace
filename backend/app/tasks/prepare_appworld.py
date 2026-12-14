"""Prepare the checked-out AppWorld package and its public task data."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import httpx

from app.config import BACKEND_DIR, DEFAULT_APPWORLD_ROOT


def prepare(root: Path) -> None:
    root = root.resolve()
    cache = BACKEND_DIR / "data/appworld-cache"
    os.environ["APPWORLD_ROOT"] = str(root)
    os.environ["APPWORLD_CACHE"] = str(cache)
    from appworld.common.constants import PASSWORD, SALT, DATA_VERSION
    from appworld.common.crypto import unpack_bundle
    from appworld.download import download_data

    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    receipts = []
    # The checkout may contain LFS pointers. Fetch the exact objects into our
    # cache and verify them before using the package's official unpacker.
    with httpx.Client(timeout=90, follow_redirects=True) as client:
        for name, destination in [("apps", root / "src/appworld"), ("tests", cache / "tests")]:
            source = root / f"src/appworld/.source/{name}.bundle"
            content = source.read_bytes()
            if content.startswith(b"version https://git-lfs.github.com/spec/v1"):
                fields = dict(line.split(" ", 1) for line in content.decode().splitlines())
                digest = fields["oid"].removeprefix("sha256:")
                expected_size = int(fields["size"])
                bundle = cache / "bundles" / f"{digest}.bundle"
                if not bundle.exists():
                    url = f"https://media.githubusercontent.com/media/StonyBrookNLP/appworld/{commit}/src/appworld/.source/{name}.bundle"
                    response = client.get(url)
                    response.raise_for_status()
                    content = response.content
                else:
                    content = bundle.read_bytes()
                if len(content) != expected_size or hashlib.sha256(content).hexdigest() != digest:
                    raise ValueError(f"AppWorld {name} bundle failed its LFS integrity check")
                bundle.parent.mkdir(parents=True, exist_ok=True)
                bundle.write_bytes(content)
            else:
                bundle = source
                digest = hashlib.sha256(content).hexdigest()
            unpack_bundle(bundle_file_path=str(bundle), base_directory=str(destination), password=PASSWORD, salt=SALT)
            receipts.append({"name": name, "sha256": digest, "bytes": len(content)})
            print(f"Prepared {name} bundle ({len(content)} bytes)", flush=True)

    # Editable repo installs look for app tests in the checkout, not APPWORLD_CACHE.
    # Only populate the ignored, bundled app tests; leave tracked test sources alone.
    shutil.copytree(cache / "tests/package/apps", root / "tests/package/apps", dirs_exist_ok=True)
    if not (root / "data").exists():
        download_data()
    if not (root / "data/tasks").is_dir():
        raise FileNotFoundError("AppWorld task download did not produce data/tasks")
    cache.mkdir(parents=True, exist_ok=True)
    (cache / "installation.json").write_text(json.dumps({
        "sourceCommit": commit, "root": str(root), "dataVersion": DATA_VERSION,
        "bundles": receipts,
    }, indent=2) + "\n")
    print(f"AppWorld is prepared at {root}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_APPWORLD_ROOT)
    prepare(parser.parse_args().root)
