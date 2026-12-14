"""Immutable uploaded inputs, copied into each run before invoking the student."""

import hashlib
import shutil
import tempfile
from pathlib import Path
from uuid import uuid4

from starlette.datastructures import UploadFile

from app.config import Settings
from app.schemas import Attachment

MAX_FILES = 20
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 50 * 1024 * 1024


class UploadTooLarge(ValueError):
    pass


def upload_root(settings: Settings) -> Path:
    return settings.runs_path.parent / "uploads"


def validate_names(names: list[str]) -> None:
    if not 1 <= len(names) <= MAX_FILES:
        raise ValueError(f"Choose between 1 and {MAX_FILES} files.")
    if len(set(names)) != len(names):
        raise ValueError("Files must have different names. Rename duplicate files before uploading.")
    for name in names:
        if (not name.strip() or name in {".", ".."} or "/" in name or "\\" in name
                or any(ord(char) < 32 or ord(char) == 127 for char in name)
                or len(name.encode("utf-8")) > 240):
            raise ValueError("Use a filename without directories or control characters (up to 240 bytes).")


async def save_uploads(settings: Settings, files: list[UploadFile]) -> list[Attachment]:
    validate_names([file.filename or "" for file in files])
    root = upload_root(settings)
    root.mkdir(parents=True, exist_ok=True)
    published: list[Path] = []
    try:
        with tempfile.TemporaryDirectory(prefix=".incoming-", dir=root) as temporary:
            attachments, total = [], 0
            for file in files:
                identifier = uuid4()
                directory = Path(temporary) / str(identifier)
                directory.mkdir(mode=0o700)
                size, digest = 0, hashlib.sha256()
                with (directory / "content").open("xb") as output:
                    while chunk := await file.read(1024 * 1024):
                        size += len(chunk)
                        total += len(chunk)
                        if size > MAX_FILE_BYTES or total > MAX_TOTAL_BYTES:
                            raise UploadTooLarge("Each file must be at most 10 MB; attachments must total at most 50 MB.")
                        digest.update(chunk)
                        output.write(chunk)
                attachment = Attachment(id=identifier, name=file.filename, size=size, sha256=digest.hexdigest())
                (directory / "metadata.json").write_text(attachment.model_dump_json())
                attachments.append(attachment)
            for attachment in attachments:
                destination = root / str(attachment.id)
                (Path(temporary) / str(attachment.id)).rename(destination)
                published.append(destination)
            return attachments
    except BaseException:
        for directory in published:
            shutil.rmtree(directory)
        raise


def validate_attachments(settings: Settings, attachments: list[Attachment]) -> None:
    if not attachments:
        return
    validate_names([item.name for item in attachments])
    if sum(item.size for item in attachments) > MAX_TOTAL_BYTES:
        raise UploadTooLarge("Attachments must total at most 50 MB.")
    for item in attachments:
        directory = upload_root(settings) / str(item.id)
        try:
            saved = Attachment.model_validate_json((directory / "metadata.json").read_text())
        except (OSError, ValueError):
            raise ValueError(f"Attachment {item.name} is unavailable. Please upload it again.") from None
        if saved != item or not (directory / "content").is_file():
            raise ValueError(f"Attachment {item.name} does not match the uploaded file. Please upload it again.")


def copy_attachments(settings: Settings, attachments: list[Attachment], workspace: Path) -> None:
    validate_attachments(settings, attachments)
    for item in attachments:
        destination = workspace / item.name
        if destination.is_symlink() or destination.is_dir():
            raise ValueError(f"Attachment {item.name} conflicts with an existing workspace directory or link.")
        # A user attachment takes precedence over a same-named benchmark fixture.
        shutil.copyfile(upload_root(settings) / str(item.id) / "content", destination)
