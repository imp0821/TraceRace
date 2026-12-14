"""Request conventions shared by the backend and isolated inference workers."""

from typing import Literal
from urllib.parse import urlsplit

from pydantic import SecretStr


ModelMode = Literal["local", "api"]
AuthMode = Literal["bearer", "api-key", "none"]


def endpoint_url(base_url: str, resource: str) -> str:
    base = base_url.strip().rstrip("/")
    try:
        url = urlsplit(base)
        valid = (url.scheme in {"http", "https"} and url.hostname and url.port != 0
                 and url.username is None and url.password is None and not url.query and not url.fragment
                 and not any(character.isspace() for character in base))
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("Model URL must be an HTTP(S) API URL without credentials, query or fragment")
    return base if url.path.endswith(resource) else base + resource


def auth_headers(key: SecretStr, mode: AuthMode) -> dict[str, str]:
    token = key.get_secret_value()
    if not token or mode == "none":
        return {}
    return {"Authorization": f"Bearer {token}"} if mode == "bearer" else {"api-key": token}


def student_parameters(mode: ModelMode, seed: int = 7) -> dict:
    if mode == "api":
        return {}
    return {"max_tokens": 1024, "temperature": 0.7, "top_p": 0.8, "seed": seed,
            "chat_template_kwargs": {"enable_thinking": False}}
