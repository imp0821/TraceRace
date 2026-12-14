"""In-memory business activity for background GPU clients; no persisted state."""

import logging
import threading
import time
from uuid import uuid4
from weakref import WeakSet

from fastapi import Request
from fastapi.responses import JSONResponse


class BusinessActivity:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.instance_id = uuid4().hex
        self.version = 0
        self.requests = 0
        self.last_activity = clock()
        self.lock = threading.Lock()
        self.watched_tasks = WeakSet()

    def begin(self):
        with self.lock:
            self.requests += 1
            self.version += 1
            self.last_activity = self.clock()

    def end(self):
        with self.lock:
            self.requests -= 1
            self.version += 1
            self.last_activity = self.clock()

    def task_finished(self, _task):
        with self.lock:
            self.version += 1
            self.last_activity = self.clock()

    def watch(self, tasks):
        # Called on the API event loop. Observe completion even between polls.
        for task in tasks:
            if task not in self.watched_tasks:
                self.watched_tasks.add(task)
                task.add_done_callback(self.task_finished)

    def snapshot(self, tasks, ready=True):
        self.watch(tasks)
        active_tasks = sum(not task.done() for task in tasks)
        with self.lock:
            now = self.clock()
            busy = not ready or self.requests > 0 or active_tasks > 0
            if busy:
                self.last_activity = now
            return {
                "schemaVersion": 1,
                "instanceId": self.instance_id,
                "activityVersion": self.version,
                "ready": ready,
                "busy": busy,
                "idleSeconds": 0.0 if busy else max(0.0, now - self.last_activity),
                "activeRequests": self.requests,
                "activeTasks": active_tasks,
            }


def background_tasks(application):
    runner = getattr(application.state, "runner", None)
    manager = getattr(application.state, "skill_manager", None)
    tasks = set(getattr(manager, "tasks", ()))
    active = getattr(runner, "active", None)
    if active is not None:
        tasks.add(active)
    return tasks, runner is not None and manager is not None


class SkipActivityAccessLog(logging.Filter):
    def filter(self, record):
        # The poll endpoint must not create a stream of access-log entries.
        args = record.args
        return not (
            isinstance(args, tuple) and len(args) >= 3
            and args[1] == "GET" and str(args[2]).split("?", 1)[0] == "/api/activity"
        )


def install_activity_tracking(application):
    activity = BusinessActivity()
    application.state.business_activity = activity
    access_log = logging.getLogger("uvicorn.access")
    if not any(isinstance(item, SkipActivityAccessLog) for item in access_log.filters):
        access_log.addFilter(SkipActivityAccessLog())

    @application.middleware("http")
    async def track_business_requests(request: Request, call_next):
        business = (
            request.url.path.startswith("/api/")
            and request.method in {"POST", "PUT", "PATCH", "DELETE"}
        )
        if not business:
            return await call_next(request)
        activity.begin()
        try:
            return await call_next(request)
        finally:
            tasks, _ = background_tasks(application)
            activity.watch(tasks)
            activity.end()

    @application.get("/api/activity")
    async def get_activity():
        tasks, ready = background_tasks(application)
        return JSONResponse(activity.snapshot(tasks, ready), headers={"Cache-Control": "no-store"})
