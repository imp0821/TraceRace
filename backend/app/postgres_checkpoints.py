"""Logical checkpoints for the disposable, per-run local PostgreSQL database.

Connection credentials stay in subprocess environment variables, never artifacts.
These checkpoints support in-run replay; cross-run continuation is not supported.
"""

import json
import os
from pathlib import Path
import subprocess
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from app.checkpoints import CheckpointError, digest, safe_path, write_json


class PostgresSnapshots:
    def __init__(self, run_dir, *, uri=None, binaries=None):
        self.root = Path(run_dir) / "snapshots"
        self.binaries = binaries
        self.env = None
        if uri is not None:
            address = urlsplit(uri)
            self.database = unquote(address.path.lstrip("/"))
            if address.hostname not in {"127.0.0.1", "localhost"} or self.database in {"", "postgres", "template0", "template1"}:
                raise CheckpointError("Replay requires an isolated local task database")
            self.env = {**os.environ, "PGHOST": address.hostname, "PGPORT": str(address.port or 5432),
                        "PGUSER": unquote(address.username or ""), "PGPASSWORD": unquote(address.password or ""),
                        "PGDATABASE": self.database, "PGCONNECT_TIMEOUT": "10"}

    def command(self, name, *args, maintenance=False):
        env = dict(self.env, PGDATABASE="postgres") if maintenance else self.env
        result = subprocess.run([str(self.binaries / name), *args], env=env, capture_output=True, timeout=90)
        if result.returncode:
            # stderr may contain connection details; do not expose it to events.
            raise CheckpointError(f"PostgreSQL checkpoint {name} failed")
        return result.stdout

    def capture(self, checkpoint_id, state):
        self.root.mkdir(parents=True, exist_ok=True)
        destination = safe_path(self.root, checkpoint_id)
        if destination.exists():
            raise CheckpointError("Checkpoint already exists")
        temporary = self.root / (".tmp-" + uuid4().hex)
        temporary.mkdir(mode=0o700)
        self.command("pg_dump", "--format=custom", "--file", str(temporary / "database.dump"))
        write_json(temporary / "state.json", state)
        manifest = {"schemaVersion": 1, "id": checkpoint_id, "kind": "postgres", "resumable": False,
                    "changes": [], "databaseSha256": digest(temporary / "database.dump"),
                    "stateSha256": digest(temporary / "state.json")}
        write_json(temporary / "manifest.json", manifest)
        temporary.rename(destination)
        return manifest

    def load(self, checkpoint_id):
        folder = safe_path(self.root, checkpoint_id)
        try:
            manifest = json.loads((folder / "manifest.json").read_text())
            state = json.loads((folder / "state.json").read_text())
            valid = (manifest.get("kind") == "postgres" and manifest.get("id") == checkpoint_id
                     and manifest.get("schemaVersion") == 1
                     and digest(folder / "state.json") == manifest.get("stateSha256")
                     and digest(folder / "database.dump") == manifest.get("databaseSha256"))
        except (OSError, ValueError) as error:
            raise CheckpointError("PostgreSQL checkpoint is unreadable") from error
        if not valid:
            raise CheckpointError("PostgreSQL checkpoint failed integrity check")
        return manifest, state

    def rollback(self, checkpoint_id):
        manifest, _ = self.load(checkpoint_id)  # Verify before any destructive operation.
        # The caller closes the run's MCP pool first. Drop/recreate removes objects
        # added by the rejected attempt as well as reverting rows/schema/sequences.
        name = '"' + self.database.replace('"', '""') + '"'
        self.command("psql", "-X", "-v", "ON_ERROR_STOP=1", "-c", f"DROP DATABASE {name} WITH (FORCE)", maintenance=True)
        self.command("psql", "-X", "-v", "ON_ERROR_STOP=1", "-c", f"CREATE DATABASE {name} TEMPLATE template0", maintenance=True)
        self.command("pg_restore", "--exit-on-error", "--dbname", self.database,
                     str(safe_path(self.root, checkpoint_id) / "database.dump"))
        return manifest
