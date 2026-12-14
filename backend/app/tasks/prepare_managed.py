"""Install browser binaries and a workspace-local PostgreSQL 17 + pgvector."""

import argparse
import hashlib
import json
import lzma
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

import httpx

from app.config import BACKEND_DIR, Settings


def build_environment(build: Path) -> dict:
    env = dict(os.environ)
    if shutil.which("bison") and shutil.which("flex"):
        return env
    # Extract the Ubuntu 24.04 amd64 build tools locally without changing system packages.
    tools_root = build / "tools"
    tools_root.mkdir(exist_ok=True)
    with httpx.Client(follow_redirects=True, timeout=120) as client:
        response = client.get("https://archive.ubuntu.com/ubuntu/dists/noble/main/binary-amd64/Packages.xz")
        response.raise_for_status()
        packages = lzma.decompress(response.content).decode()
        for block in packages.split("\n\n"):
            fields = dict(line.split(": ", 1) for line in block.splitlines() if ": " in line and not line.startswith(" "))
            if fields.get("Package") not in {"bison", "flex", "libfl2"}:
                continue
            package = tools_root / Path(fields["Filename"]).name
            if not package.exists():
                response = client.get("https://archive.ubuntu.com/ubuntu/" + fields["Filename"])
                response.raise_for_status()
                package.write_bytes(response.content)
            if hashlib.sha256(package.read_bytes()).hexdigest() != fields["SHA256"]:
                raise ValueError("Build package checksum mismatch")
            subprocess.run(["dpkg-deb", "-x", str(package), str(tools_root)], check=True)
    env["PATH"] = str(tools_root / "usr/bin") + os.pathsep + env["PATH"]
    env["BISON_PKGDATADIR"] = str(tools_root / "usr/share/bison")
    env["LD_LIBRARY_PATH"] = str(tools_root / "usr/lib/x86_64-linux-gnu") + os.pathsep + env.get("LD_LIBRARY_PATH", "")
    return env


def postgres(settings: Settings) -> Path:
    prefix = settings.environment_path / "postgres"
    if (prefix / "bin/postgres").exists() and (prefix / "share/extension/vector.control").exists():
        return prefix
    build = settings.environment_path / "build"
    build.mkdir(parents=True, exist_ok=True)
    version = "17.6"
    url = f"https://ftp.postgresql.org/pub/source/v{version}/postgresql-{version}.tar.gz"
    archive = build / f"postgresql-{version}.tar.gz"
    with httpx.Client(follow_redirects=True, timeout=120) as client:
        checksum = client.get(url + ".sha256")
        checksum.raise_for_status()
        expected = checksum.text.split()[0]
        if not archive.exists():
            response = client.get(url)
            response.raise_for_status()
            archive.write_bytes(response.content)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
            raise ValueError("PostgreSQL source checksum mismatch")
        vector_archive = build / "pgvector-0.8.0.tar.gz"
        if not vector_archive.exists():
            response = client.get("https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.8.0")
            response.raise_for_status()
            vector_archive.write_bytes(response.content)
    for archive_path in (archive, vector_archive):
        with tarfile.open(archive_path) as source:
            source.extractall(build, filter="data")
    source = build / f"postgresql-{version}"
    env = build_environment(build)
    with (build / "postgres-build.log").open("w") as log:
        for command in [
            ["./configure", f"--prefix={prefix}", "--without-readline", "--without-icu"],
            ["make", "-j8"], ["make", "install"],
        ]:
            print("Building PostgreSQL:", command[0], flush=True)
            subprocess.run(command, cwd=source, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
        vector = build / "pgvector-0.8.0"
        for command in [["make", "-j8"], ["make", "install"]]:
            subprocess.run(command + [f"PG_CONFIG={prefix / 'bin/pg_config'}", "OPTFLAGS="],
                           cwd=vector, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
    (prefix / "installation.json").write_text(json.dumps({
        "postgresVersion": version, "sourceUrl": url, "sourceSha256": expected,
        "pgvectorVersion": "0.8.0", "pgvectorSha256": hashlib.sha256(vector_archive.read_bytes()).hexdigest(),
    }, indent=2) + "\n")
    return prefix


def browser(settings: Settings) -> Path:
    directory = settings.environment_path / "browsers"
    env = {**os.environ, "PLAYWRIGHT_BROWSERS_PATH": str(directory)}
    subprocess.run(["node", str(BACKEND_DIR / "mcp/node_modules/playwright/cli.js"), "install", "chromium"], env=env, check=True)
    return directory


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres", action="store_true")
    parser.add_argument("--browser", action="store_true")
    args = parser.parse_args()
    settings = Settings()
    if args.postgres:
        print(postgres(settings), flush=True)
    if args.browser:
        print(browser(settings), flush=True)
