from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import router
from app.config import Settings
from app.services.models import LocalModels
from app.services.verifier import KevVerifier
from app.storage import RunStore
from app.runner import RunManager
from app.skill_api import router as skill_router
from app.skill_distillation import SkillManager
from app.skill_evolution import SkillEvolution
from app.skill_store import SkillStore
from app.activity import install_activity_tracking


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        store = RunStore(settings.database_path)
        store.initialize()
        store.recover_interrupted()
        application.state.store = store
        application.state.skills = SkillStore(store, settings.runs_path)
        application.state.skills.initialize()
        application.state.skills.recover_interrupted()
        application.state.skill_manager = SkillManager(settings, store, application.state.skills)
        evolution = application.state.skill_evolution = SkillEvolution(settings, application.state.skills)
        # No network calls on startup; pooled model clients live with the app.
        async with (
            httpx.AsyncClient(timeout=settings.request_timeout_seconds, trust_env=False) as client,
            httpx.AsyncClient(timeout=settings.kev_timeout_seconds, trust_env=False) as kev_client,
        ):
            application.state.models = LocalModels(settings, client)
            application.state.kev_verifier = KevVerifier(settings, kev_client)
            application.state.runner = RunManager(settings, store, application.state.models, application.state.kev_verifier, evolution)
            for run_id in application.state.skills.unfinished_reviews():
                evolution.schedule(run_id)
            try:
                yield
            finally:
                await application.state.runner.close()
                await evolution.close()
                await application.state.skill_manager.close()

    application = FastAPI(
        title="TraceRace Backend", version="0.1.0", lifespan=lifespan,
        description="Run agent tasks, inspect execution traces, and manage reusable skills.",
        docs_url=None, redoc_url=None,
    )
    application.state.settings = settings
    install_activity_tracking(application)
    application.add_middleware(
        CORSMiddleware, allow_origins=settings.cors_origins,
        allow_methods=["GET", "POST", "PUT", "DELETE"], allow_headers=["Content-Type"],
    )

    @application.get("/healthz")
    def health():
        return {"status": "ok", "mode": "student"}

    application.include_router(router)
    application.include_router(skill_router)
    return application


app = create_app()
