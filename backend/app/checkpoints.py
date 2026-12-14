"""Immutable subtask boundaries: complete filesystem trees and continuation state."""

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
from uuid import uuid4


class CheckpointError(ValueError):
    pass


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def safe_path(root, name):
    part = PurePosixPath(name)
    if not name or name == "." or str(part) != name or part.is_absolute() or any(p in {".", ".."} for p in part.parts):
        raise CheckpointError("Invalid checkpoint path")
    path = root / name
    if not path.resolve().is_relative_to(root.resolve()):
        raise CheckpointError("Checkpoint path escapes its directory")
    return path


class FileSnapshots:
    def __init__(self, run_dir):
        self.root = Path(run_dir) / "snapshots"
        self.blobs = self.root / "blobs"

    def content(self, checksum):
        if not isinstance(checksum, str) or len(checksum) != 64 or any(c not in "0123456789abcdef" for c in checksum):
            raise CheckpointError("Invalid checkpoint content hash")
        blob = self.blobs / checksum
        if not blob.is_file() or blob.is_symlink() or digest(blob) != checksum:
            raise CheckpointError("Checkpoint file failed integrity check")
        return blob

    def capture(self, workspace, checkpoint_id, state, previous=None, *, inherited_changes=None, resumable=None):
        self.blobs.mkdir(parents=True, exist_ok=True)
        destination = safe_path(self.root, checkpoint_id)
        if destination.exists():
            raise CheckpointError("Checkpoint already exists")
        entries = {}

        def visit(directory):
            for path in sorted(directory.iterdir()):
                name = path.relative_to(workspace).as_posix()
                info = path.lstat()
                entry = {"mode": stat.S_IMODE(info.st_mode), "mtimeNs": info.st_mtime_ns}
                if path.is_symlink():
                    if not path.resolve().is_relative_to(workspace.resolve()):
                        raise CheckpointError("Cannot snapshot a symlink outside the workspace")
                    entry.update(type="symlink", target=os.readlink(path))
                elif path.is_dir():
                    entry.update(type="directory")
                    visit(path)
                elif path.is_file():
                    checksum = digest(path)
                    blob = self.blobs / checksum
                    if not blob.exists():
                        temporary = self.blobs / (".tmp-" + uuid4().hex)
                        shutil.copyfile(path, temporary)  # Never link to mutable workspace files.
                        if digest(temporary) != checksum:
                            temporary.unlink()
                            raise CheckpointError("File changed during checkpoint capture")
                        temporary.replace(blob)
                    entry.update(type="file", sha256=checksum, bytes=info.st_size)
                else:
                    raise CheckpointError("Unsupported workspace file type")
                entries[name] = entry

        visit(workspace)
        old = (previous or {}).get("entries", {})
        # Directory timestamps change when children change; compare content/mode.
        comparable = lambda e: {k: v for k, v in e.items() if k != "mtimeNs"}
        changes = [{"path": name, "operation": "added" if name not in old else "deleted" if name not in entries else "modified",
                    "before": old.get(name), "after": entries.get(name)}
                   for name in sorted(old.keys() | entries.keys())
                   if name not in old or name not in entries or comparable(old[name]) != comparable(entries[name])]
        if inherited_changes is not None:
            changes = inherited_changes
        manifest = {"schemaVersion": 1, "id": checkpoint_id, "kind": "filesystem", "resumable": checkpoint_id != "initial",
                    "workspace": str(workspace), "entries": entries, "changes": changes}
        if resumable is not None:
            manifest["resumable"] = resumable
        temporary = self.root / (".tmp-" + uuid4().hex)
        temporary.mkdir()
        write_json(temporary / "state.json", state)
        manifest["stateSha256"] = digest(temporary / "state.json")
        write_json(temporary / "manifest.json", manifest)
        temporary.rename(destination)  # Publish only after both state and tree are complete.
        return manifest

    def load(self, checkpoint_id):
        folder = safe_path(self.root, checkpoint_id)
        try:
            manifest = json.loads((folder / "manifest.json").read_text())
            state = json.loads((folder / "state.json").read_text())
        except (OSError, ValueError) as error:
            raise CheckpointError("Checkpoint is missing or unreadable") from error
        if manifest.get("id") != checkpoint_id or manifest.get("kind") != "filesystem" or manifest.get("schemaVersion") != 1:
            raise CheckpointError("Invalid checkpoint manifest")
        if digest(folder / "state.json") != manifest.get("stateSha256"):
            raise CheckpointError("Checkpoint continuation state failed integrity check")
        return manifest, state

    def rollback(self, checkpoint_id, workspace):
        """Restore in place: keep the MCP server's workspace/cwd inode alive."""
        manifest, _ = self.load(checkpoint_id)
        if workspace.is_symlink() or workspace.resolve() != Path(manifest["workspace"]).resolve():
            raise CheckpointError("Rollback workspace does not match checkpoint")
        staging = workspace.parent / (".restore-" + uuid4().hex)
        try:
            self.restore(checkpoint_id, staging)  # Validate and materialize before changing live files.
            for name, entry in manifest["entries"].items():
                if entry["type"] == "symlink" and os.path.isabs(entry["target"]):
                    link = staging / name
                    link.unlink()
                    link.symlink_to(entry["target"])
            for child in workspace.iterdir():
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child)
                else:
                    child.unlink()
            for child in staging.iterdir():
                child.rename(workspace / child.name)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
        return manifest

    def restore(self, checkpoint_id, workspace):
        manifest, state = self.load(checkpoint_id)
        if workspace.exists():
            raise CheckpointError("Restore requires a new workspace")
        entries = manifest["entries"]
        # Validate all paths and blobs before creating the new workspace.
        for name, entry in entries.items():
            safe_path(workspace, name)
            if any(entries.get(str(parent), {}).get("type") != "directory" for parent in PurePosixPath(name).parents if str(parent) != "."):
                raise CheckpointError("Invalid checkpoint directory structure")
            if entry["type"] == "file":
                self.content(entry["sha256"])
            elif entry["type"] not in {"directory", "symlink"}:
                raise CheckpointError("Invalid checkpoint entry type")
        workspace.mkdir(parents=True)
        for name, entry in sorted(entries.items(), key=lambda item: (len(PurePosixPath(item[0]).parts), item[0])):
            path = safe_path(workspace, name)
            if entry["type"] == "directory":
                path.mkdir()
            elif entry["type"] == "file":
                shutil.copyfile(self.blobs / entry["sha256"], path)
            else:
                target = entry["target"]
                if os.path.isabs(target):
                    original = Path(target)
                    if not original.is_relative_to(manifest["workspace"]):
                        raise CheckpointError("Invalid checkpoint symlink")
                    target = str(workspace / original.relative_to(manifest["workspace"]))
                if not (path.parent / target).resolve().is_relative_to(workspace.resolve()):
                    raise CheckpointError("Invalid checkpoint symlink")
                path.symlink_to(target)
        for name, entry in sorted(entries.items(), key=lambda item: len(PurePosixPath(item[0]).parts), reverse=True):
            path = workspace / name
            if entry["type"] != "symlink":
                path.chmod(entry["mode"] & 0o777)
                os.utime(path, ns=(entry["mtimeNs"], entry["mtimeNs"]))
        return manifest, state


def rebase_context(value, old_workspace, new_workspace):
    if isinstance(value, str):
        return value.replace(old_workspace, str(new_workspace))
    if isinstance(value, list):
        return [rebase_context(v, old_workspace, new_workspace) for v in value]
    if isinstance(value, dict):
        return {k: rebase_context(v, old_workspace, new_workspace) for k, v in value.items()}
    return value


def public_snapshot(manifest):
    return {k: manifest[k] for k in ("id", "kind", "resumable", "changes")}


class NativeSnapshots:
    """JSON-only native state; tool imports are reinitialized by ToolSandbox."""
    def __init__(self, run_dir):
        self.root = Path(run_dir) / "snapshots"

    def capture(self, checkpoint_id, state):
        self.root.mkdir(parents=True, exist_ok=True)
        destination = safe_path(self.root, checkpoint_id)
        if destination.exists():
            raise CheckpointError("Checkpoint already exists")
        temporary = self.root / (".tmp-" + uuid4().hex)
        temporary.mkdir()
        write_json(temporary / "state.json", state)
        manifest = {"schemaVersion": 1, "id": checkpoint_id, "kind": "toolsandbox", "resumable": True,
                    "changes": [], "stateSha256": digest(temporary / "state.json")}
        write_json(temporary / "manifest.json", manifest)
        temporary.rename(destination)
        return manifest

    def load(self, checkpoint_id):
        folder = safe_path(self.root, checkpoint_id)
        try:
            manifest = json.loads((folder / "manifest.json").read_text())
            state = json.loads((folder / "state.json").read_text())
            valid = digest(folder / "state.json") == manifest.get("stateSha256")
        except (OSError, ValueError) as error:
            raise CheckpointError("Checkpoint is missing or unreadable") from error
        if not valid or manifest.get("id") != checkpoint_id or manifest.get("kind") != "toolsandbox" or manifest.get("schemaVersion") != 1:
            raise CheckpointError("Native checkpoint failed integrity check")
        return manifest, state


def snapshot_store(settings, run):
    if run.task_id.startswith("toolsandbox/"):
        return NativeSnapshots(settings.toolsandbox_home / "runs" / str(run.id))
    if run.task_id.startswith("mcpmark/postgres/"):
        from app.postgres_checkpoints import PostgresSnapshots
        return PostgresSnapshots(settings.runs_path / str(run.id))
    if run.task_id.startswith("mcpmark/notion/"):
        from app.notion_checkpoints import NotionSnapshots
        return NotionSnapshots(settings.runs_path / str(run.id))
    return FileSnapshots(settings.runs_path / str(run.id))


def resume_checkpoint(settings, store, reference, *, task_id=None):
    parent = store.get(reference.run_id)
    if parent is None or (task_id is not None and parent.task_id != task_id):
        raise CheckpointError("Checkpoint source run does not match this task")
    snapshots = snapshot_store(settings, parent)
    manifest, state = snapshots.load(reference.subtask_id)
    if not manifest.get("resumable"):
        raise CheckpointError("This checkpoint cannot be resumed")
    return parent, snapshots, manifest, state
