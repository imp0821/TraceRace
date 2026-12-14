"""Small, single-GPU Qwen service for the first integration run.

Uses existing local weights and the model's own tool chat template. No model or
tokenizer downloads, no shell execution, no tool implementation inside inference.
"""

import argparse
import json
import logging
import re
import threading
import time
from contextlib import asynccontextmanager
from copy import deepcopy
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from app.teacher_protocol import normalize_message


def parse_tool_calls(text: str, tools: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    if re.search(r"<tool_call>\s*<function=", text):
        return normalize_message({"role": "assistant", "content": text}, tools)
    calls = []
    pattern = r"<tool_call>\s*(.*?)\s*</tool_call>"
    for match in re.finditer(pattern, text, re.DOTALL):
        value = json.loads(match.group(1))
        if not isinstance(value.get("name"), str) or not isinstance(value.get("arguments"), dict):
            raise ValueError("Invalid tool call")
        calls.append({
            "id": f"call_{uuid4().hex}", "type": "function",
            "function": {"name": value["name"], "arguments": json.dumps(value["arguments"], ensure_ascii=False)},
        })
    content = re.sub(pattern, "", text, flags=re.DOTALL).strip()
    if "<tool_call" in content or "</tool_call>" in content:
        raise ValueError("Incomplete tool call")
    message: dict[str, Any] = {"role": "assistant", "content": content}
    if calls:
        message["tool_calls"] = calls
    return message


def template_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Qwen3.5 iterates tool arguments as objects; the HTTP API uses JSON strings."""
    history = deepcopy(messages)
    for message in history:
        for call in message.get("tool_calls") or []:
            function = call["function"]
            arguments = function["arguments"]
            if isinstance(arguments, str):
                arguments = json.loads(arguments)
            if not isinstance(arguments, dict):
                raise ValueError("Tool arguments must be a JSON object")
            function["arguments"] = arguments
    return history


class ChatRequest(BaseModel):
    model: str
    messages: list[dict[str, Any]] = Field(min_length=1)
    tools: list[dict[str, Any]] | None = None
    stream: Literal[False] = False
    max_tokens: int = Field(default=1024, ge=1, le=2048)
    temperature: float = Field(default=0.7, gt=0, le=2)
    top_p: float = Field(default=0.8, gt=0, le=1)
    seed: int = 7


def create_model_app(model_path: Path, model_name: str) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        log = logging.getLogger("uvicorn.error")
        log.info("Importing PyTorch and Transformers")
        import torch
        from transformers import AutoConfig, AutoModelForCausalLM, AutoTokenizer

        log.info("Checking CUDA availability")
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is unavailable for the student model")
        torch.set_num_threads(8)
        log.info("Loading tokenizer from %s", model_path)
        app.state.tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True)
        log.info("Loading local weight shards for %s", model_name)
        config = AutoConfig.from_pretrained(model_path, local_files_only=True)
        loader = AutoModelForCausalLM
        if config.model_type == "qwen3_5":
            from transformers import AutoModelForImageTextToText
            loader = AutoModelForImageTextToText
        model = loader.from_pretrained(
            model_path, config=config, local_files_only=True, torch_dtype=torch.bfloat16,
            attn_implementation="sdpa",
        )
        # The model EOS and the chat template's end-of-turn token can differ.
        eos = model.generation_config.eos_token_id
        eos_ids = eos if isinstance(eos, list) else [eos]
        app.state.stop_tokens = sorted({token for token in [*eos_ids, app.state.tokenizer.eos_token_id] if token is not None})
        log.info("Moving %s weights to the GPU", model_name)
        app.state.model = model.to("cuda").eval()
        del model
        app.state.lock = threading.Lock()
        log.info("Loaded %s on %s", model_name, torch.cuda.get_device_name())
        yield
        del app.state.model
        torch.cuda.empty_cache()

    app = FastAPI(title="TraceRace local Qwen inference", lifespan=lifespan)

    @app.get("/healthz")
    def health():
        return {"status": "ok", "model": model_name, "device": "cuda", "dtype": "bfloat16"}

    @app.get("/v1/models")
    def models():
        return {"object": "list", "data": [{"id": model_name, "object": "model"}]}

    @app.post("/v1/chat/completions")
    def complete(body: ChatRequest):
        import torch

        if body.model != model_name:
            raise HTTPException(404, "Unknown served model")
        # Serialize generation so per-request seeds and GPU memory remain bounded.
        with app.state.lock, torch.inference_mode():
            tokenizer = app.state.tokenizer
            try:
                prompt = tokenizer.apply_chat_template(
                    template_messages(body.messages), tools=body.tools, tokenize=False,
                    add_generation_prompt=True, enable_thinking=False,
                )
            except Exception as error:
                raise HTTPException(422, "Invalid chat template input") from error
            inputs = tokenizer(prompt, return_tensors="pt").to("cuda")
            input_tokens = inputs.input_ids.shape[1]
            if input_tokens + body.max_tokens > 16384:
                raise HTTPException(422, "Context exceeds this service's 16384-token budget")
            torch.manual_seed(body.seed)
            started = time.perf_counter()
            generated = app.state.model.generate(
                **inputs, max_new_tokens=body.max_tokens, do_sample=True,
                temperature=body.temperature, top_p=body.top_p, top_k=20,
                eos_token_id=app.state.stop_tokens, pad_token_id=tokenizer.eos_token_id,
            )
            ids = generated[0, input_tokens:].tolist()
            text = tokenizer.decode(ids, skip_special_tokens=True)
            elapsed = (time.perf_counter() - started) * 1000
            # Truncated output must never be executed, even if an early tool call is complete.
            truncated = len(ids) >= body.max_tokens and ids[-1] not in app.state.stop_tokens
            try:
                message = parse_tool_calls(text, body.tools) if not truncated else {"role": "assistant", "content": text}
            except (ValueError, TypeError, AttributeError) as error:
                raise HTTPException(502, "Model emitted malformed tool calls") from error
            return {
                "id": f"chatcmpl-{uuid4().hex}", "object": "chat.completion",
                "created": int(time.time()), "model": model_name,
                "choices": [{
                    "index": 0, "message": message,
                    "finish_reason": "length" if truncated else ("tool_calls" if message.get("tool_calls") else "stop"),
                }],
                "usage": {"prompt_tokens": input_tokens, "completion_tokens": len(ids), "total_tokens": input_tokens + len(ids)},
                "inference_ms": elapsed,
            }

    return app


if __name__ == "__main__":
    import uvicorn

    parser = argparse.ArgumentParser()
    model_dir = Path(__file__).resolve().parents[1] / "data/models"
    parser.add_argument("--model-path", type=Path, default=model_dir / "Qwen3.5-4B")
    parser.add_argument("--model-name", default="Qwen3.5-4B")
    parser.add_argument("--port", type=int, default=8001)
    args = parser.parse_args()
    uvicorn.run(create_model_app(args.model_path.resolve(), args.model_name), host="127.0.0.1", port=args.port)
