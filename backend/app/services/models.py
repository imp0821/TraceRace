from typing import Any

import httpx

from app.config import Settings
from app.schemas import StudentModel
from app.distillation_provider import DistillationProvider, DistillationConfigurationError


class ModelUnavailable(RuntimeError):
    pass


class LocalModels:
    """Transport only. Tool execution and structured distillation parsing come later."""

    def __init__(self, settings: Settings, client: httpx.AsyncClient):
        self.settings = settings
        self.client = client

    async def student(
        self, model: StudentModel, messages: list[dict[str, Any]],
        *, tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        try:
            endpoint = self.settings.student_connection(model)
        except ValueError as error:
            raise ModelUnavailable("Student model endpoint is not configured correctly") from error
        body = {**endpoint["completion_parameters"], "model": endpoint["model"],
                "messages": messages, "stream": False}
        if tools:
            body["tools"] = tools
        return await self._complete(endpoint["base_url"] + "/chat/completions", body, endpoint["headers"],
                                    failure="Student inference failed or returned an invalid response")

    async def distill(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        try:
            provider = DistillationProvider(self.settings)
        except DistillationConfigurationError:
            raise ModelUnavailable("Distillation model is not configured or its configuration is invalid") from None
        return await self._complete(provider.endpoint, provider.request(messages), provider.headers(),
                                    failure="Distillation failed or returned an invalid response",
                                    timeout=provider.timeout)

    async def _complete(
        self, url: str, body: dict, headers: dict[str, str], *, failure: str, **options,
    ) -> dict[str, Any]:
        try:
            response = await self.client.post(url, json=body, headers=headers, **options)
            response.raise_for_status()
            result = response.json()
            if not isinstance(result["choices"][0]["message"], dict):
                raise ValueError("Missing assistant message")
            return result
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError):
            # Do not propagate bodies, credentials, or task evidence into API errors.
            raise ModelUnavailable(failure) from None
