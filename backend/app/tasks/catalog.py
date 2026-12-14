"""Discover explicit MCPMark evaluation tasks; chat uses a fixed environment."""

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from app.config import Settings

AUTO_TASK_ID = "mcpmark/auto"
ENVIRONMENT_ID = "mcpmark/environment"
SERVICES = ("filesystem", "github", "notion", "postgres", "playwright", "playwright_webarena", "supabase", "insforge")


@dataclass(frozen=True)
class TaskDefinition:
    id: str
    service: str
    suite: str
    category: str
    slug: str
    path: Path
    label: str
    description: str
    metadata: dict


@lru_cache(maxsize=8)
def discover_tasks(root: Path) -> tuple[TaskDefinition, ...]:
    tasks = []
    for service in SERVICES:
        for path in sorted((root / "tasks" / service).glob("*/*/*/description.md")):
            suite, category, slug = path.relative_to(root / "tasks" / service).parts[:3]
            meta_file = path.parent / "meta.json"
            metadata = json.loads(meta_file.read_text()) if meta_file.exists() else {}
            tasks.append(TaskDefinition(
                id=f"mcpmark/{service}/{suite}/{category}/{slug}", service=service,
                suite=suite, category=category, slug=slug, path=path.parent,
                label=metadata.get("task_name", slug.replace("_", " ")),
                description=path.read_text(), metadata=metadata,
            ))
    return tuple(tasks)


def get_task(settings: Settings, task_id: str) -> TaskDefinition:
    task = next((task for task in discover_tasks(settings.mcpmark_root) if task.id == task_id), None)
    if task is None:
        raise ValueError(f"Unknown task: {task_id}. Choose an ID from /api/tasks.")
    return task
