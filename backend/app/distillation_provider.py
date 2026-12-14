"""Shared, user-configured Chat Completions transport for distillation."""

import json
from pathlib import Path

from app.config import Settings
from app.model_transport import auth_headers, endpoint_url


class DistillationConfigurationError(ValueError):
    pass


class DistillationProvider:
    def __init__(self, settings: Settings | str | Path | None = None):
        if isinstance(settings, (str, Path)):
            settings = Settings(_env_file=settings)
        self.settings = (settings if settings is not None else Settings()).model_copy(deep=True)
        self.model = self.settings.distiller_model.strip()
        base = self.settings.distiller_base_url.strip().rstrip('/')
        if not self.model or not base:
            raise DistillationConfigurationError(
                'Distillation is not configured. Set TRACERACE_DISTILLER_BASE_URL and TRACERACE_DISTILLER_MODEL.')
        try:
            self.endpoint = endpoint_url(base, '/chat/completions')
        except ValueError as error:
            raise DistillationConfigurationError(str(error)) from None
        self.timeout = self.settings.distiller_timeout_seconds
        self._validate_extra_body()

    def _validate_extra_body(self):
        body = self.settings.distiller_extra_body
        reserved = {'model', 'messages', 'stream', 'tools', 'tool_choice', 'max_tokens',
                    'max_completion_tokens', 'temperature', 'top_p', 'seed'}
        if reserved.intersection(key.lower() for key in body):
            raise DistillationConfigurationError(
                'TRACERACE_DISTILLER_EXTRA_BODY cannot replace model, messages, tools or dedicated generation parameters.')

        def contains_credentials(value):
            if isinstance(value, dict):
                return any(key.lower() in {'api_key', 'api-key', 'authorization', 'headers'}
                           or contains_credentials(item) for key, item in value.items())
            if isinstance(value, list):
                return any(contains_credentials(item) for item in value)
            return False

        if contains_credentials(body):
            raise DistillationConfigurationError(
                'Keep credentials out of TRACERACE_DISTILLER_EXTRA_BODY; use TRACERACE_DISTILLER_API_KEY.')
        try:
            json.dumps(body, allow_nan=False)
        except (ValueError, TypeError):
            raise DistillationConfigurationError('TRACERACE_DISTILLER_EXTRA_BODY must contain valid JSON values.') from None

    def headers(self):
        return auth_headers(self.settings.distiller_api_key, self.settings.distiller_auth_mode)

    def request(self, messages, *, skill=False):
        settings = self.settings
        request = {
            **settings.distiller_extra_body,
            'model': self.model, 'messages': messages, 'stream': False,
            settings.distiller_token_limit_field: (
                settings.distiller_skill_max_tokens if skill else settings.distiller_max_tokens),
        }
        for key in ('temperature', 'top_p', 'seed'):
            value = getattr(settings, 'distiller_' + key)
            if value is not None:
                request[key] = value
        return request


def distillation_status(settings):
    try:
        provider = DistillationProvider(settings)
        return {'configured': True, 'model': provider.model, 'message': None}
    except (ValueError, TypeError):
        return {'configured': False, 'model': settings.distiller_model.strip() or None,
                'message': 'Configure the distillation model using TRACERACE_DISTILLER_* in the deployment .env file.'}
