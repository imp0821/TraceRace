from pathlib import Path
from typing import Any, Literal

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.model_transport import AuthMode, ModelMode, auth_headers, endpoint_url, student_parameters
from app.schemas import StudentModel

BACKEND_DIR = Path(__file__).resolve().parents[1]
DEFAULT_APPWORLD_ROOT = BACKEND_DIR / "data/sources/appworld"
STUDENT_SLOTS: dict[StudentModel, str] = {"qwen3-4b": "student_4b", "qwen3-8b": "student_8b"}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="TRACERACE_", env_file=BACKEND_DIR / ".env", extra="ignore"
    )

    database_path: Path = BACKEND_DIR / "data/tracerace.sqlite3"
    cors_origins: list[str] = ["http://localhost:5174", "http://127.0.0.1:5174"]
    student_4b_base_url: str = "http://127.0.0.1:8001/v1"
    student_4b_model: str = "Qwen3.5-4B"
    student_4b_mode: ModelMode = "local"
    student_4b_api_key: SecretStr = SecretStr("")
    student_4b_auth_mode: AuthMode = "bearer"
    student_8b_base_url: str = "http://127.0.0.1:8002/v1"
    student_8b_model: str = "Qwen3-8B"
    student_8b_mode: ModelMode = "local"
    student_8b_api_key: SecretStr = SecretStr("")
    student_8b_auth_mode: AuthMode = "bearer"
    local_api_key: SecretStr = SecretStr("")
    distiller_base_url: str = ""
    distiller_model: str = ""
    distiller_api_key: SecretStr = SecretStr("")
    distiller_auth_mode: AuthMode = "bearer"
    distiller_temperature: float | None = Field(default=0, ge=0, le=2)
    distiller_top_p: float | None = Field(default=None, gt=0, le=1)
    distiller_seed: int | None = None
    distiller_max_tokens: int = Field(default=3072, ge=1, le=1000000)
    distiller_skill_max_tokens: int = Field(default=6144, ge=1, le=1000000)
    distiller_token_limit_field: Literal["max_tokens", "max_completion_tokens"] = "max_tokens"
    distiller_timeout_seconds: float = Field(default=180, gt=0, le=900)
    distiller_extra_body: dict[str, Any] = Field(default_factory=dict)
    trace_database_path: Path | None = BACKEND_DIR / "app/resources/teacher-traces.sqlite3"
    trace_embedding_base_url: str = "http://127.0.0.1:8003/v1"
    trace_embedding_model: str = "Qwen3-Embedding-0.6B"
    trace_embedding_mode: ModelMode = "local"
    trace_embedding_api_key: SecretStr = SecretStr("")
    trace_embedding_auth_mode: AuthMode = "bearer"
    trace_embedding_revision: str = ""
    trace_vector_cache_dir: Path = BACKEND_DIR / "data/trace-vectors"
    trace_retrieval_top_k: int = Field(default=3, ge=1, le=30)
    trace_min_similarity: float | None = Field(default=None, ge=-1, le=1)
    skill_max_input_chars: int = Field(default=200000, ge=1000, le=1000000)
    skill_timeout_seconds: int = Field(default=300, ge=10, le=900)
    kev_base_url: str = "http://127.0.0.1:8008/v1"
    kev_model: str = "kev-latest"
    kev_mode: ModelMode = "local"
    kev_api_protocol: Literal["chat", "systemone"] = "chat"
    kev_api_key: SecretStr = SecretStr("")
    kev_auth_mode: AuthMode = "bearer"
    # The acceptance threshold controls retries and does not measure accuracy.
    kev_accept_threshold: float = Field(default=0.8, gt=0.5, le=1)
    kev_max_replays: int = Field(default=2, ge=0, le=5)
    kev_timeout_seconds: float = Field(default=30, gt=0, le=120)
    kev_max_evidence_chars: int = Field(default=30000, ge=1000, le=60000)
    request_timeout_seconds: float = Field(default=60, gt=0, le=300)
    mcpmark_root: Path = BACKEND_DIR / "data/sources/mcpmark"
    runs_path: Path = BACKEND_DIR / "data/runs"
    fixture_path: Path = BACKEND_DIR / "data/fixtures/file_context"
    filesystem_server: Path = BACKEND_DIR / "mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"
    mcpmark_env_file: Path = BACKEND_DIR / "mcpmark.env"
    mcpmark_python: Path = BACKEND_DIR / ".mcpmark-venv/bin/python"
    environment_path: Path = BACKEND_DIR / "data/environments"
    toolsandbox_home: Path = BACKEND_DIR / "benchmarks/toolsandbox"
    appworld_home: Path = BACKEND_DIR / "benchmarks/appworld"
    environment_setup_timeout_seconds: int = Field(default=1200, ge=10, le=3600)
    max_agent_turns: int = Field(default=20, ge=1, le=100)
    max_tool_calls: int = Field(default=64, ge=1, le=256)
    run_timeout_seconds: int = Field(default=600, ge=10, le=3600)

    def student_models(self) -> dict[StudentModel, str]:
        return {slot: getattr(self, prefix + "_model") for slot, prefix in STUDENT_SLOTS.items()}

    def student_connection(self, slot: StudentModel, *, seed: int = 7) -> dict:
        """Resolved request settings for the selected student, including private headers."""
        prefix = STUDENT_SLOTS[slot]
        mode = getattr(self, prefix + "_mode")
        key = getattr(self, prefix + "_api_key")
        if mode == "local" and not key.get_secret_value():
            key = self.local_api_key
        url = endpoint_url(getattr(self, prefix + "_base_url"), "/chat/completions")
        return {
            "base_url": url.removesuffix("/chat/completions"),
            "model": getattr(self, prefix + "_model"),
            "headers": auth_headers(key, getattr(self, prefix + "_auth_mode")),
            "completion_parameters": student_parameters(mode, seed),
        }

    def embedding_options(self) -> dict:
        return {
            "base_url": self.trace_embedding_base_url, "model": self.trace_embedding_model,
            "mode": self.trace_embedding_mode, "api_key": self.trace_embedding_api_key,
            "auth_mode": self.trace_embedding_auth_mode, "revision": self.trace_embedding_revision,
        }

    @property
    def verifier_provider(self) -> str:
        return "chat-completions" if self.kev_mode == "api" and self.kev_api_protocol == "chat" else "kev"

    @field_validator("database_path", "mcpmark_root", "runs_path", "fixture_path", "filesystem_server", "mcpmark_env_file", "mcpmark_python", "environment_path", "toolsandbox_home", "appworld_home")
    @classmethod
    def resolve_database_path(cls, path: Path) -> Path:
        return path if path.is_absolute() else BACKEND_DIR / path

    @field_validator("distiller_temperature", "distiller_top_p", "distiller_seed", mode="before")
    @classmethod
    def optional_distiller_parameter(cls, value):
        # dotenv scalar values are strings; null explicitly omits optional fields.
        return None if isinstance(value, str) and value.strip().lower() in {"", "null", "none"} else value

    @field_validator("trace_database_path", "trace_vector_cache_dir")
    @classmethod
    def resolve_trace_path(cls, path: Path | None) -> Path | None:
        return path if path is None or path.is_absolute() else BACKEND_DIR / path
