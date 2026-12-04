"""模型 Provider 客户端接口与 DeepSeek 官方实现。

密钥**只从环境变量读取**，不写入代码、配置、日志或产物。
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Protocol

from agentforge_platform.limits import model_timeout_seconds
from agentforge_platform.model_secrets import resolve_api_key


@dataclass(frozen=True)
class Usage:
    input_tokens: int
    output_tokens: int


@dataclass(frozen=True)
class Completion:
    content: str
    model: str
    request_id: str | None
    usage: Usage | None
    finish_reason: str | None = None


class ModelClient(Protocol):
    def complete(
        self,
        *,
        model: str,
        prompt: str,
        thinking_mode: str | None = None,
        json_mode: bool = False,
        max_output_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> Completion: ...


# 传输层重试次数（连接被重置 / SSL EOF / 响应截断 / 5xx 网关抖动）。
_TRANSPORT_ATTEMPTS = 3


class ProviderPreflightError(RuntimeError):
    """The provider request was definitely not sent."""


class OpenAICompatibleClient:
    """A04：通用 OpenAI 兼容（Chat Completions）客户端。

    支持 DeepSeek、百炼 Qwen、OpenAI、GLM、Kimi 及本地 Ollama/vLLM 等任意兼容端点。
    密钥**仅从 ``api_key_env`` 指定的环境变量读取**，绝不硬编码、不打印、不落日志。
    """

    def __init__(
        self,
        *,
        provider: str = "openai_compatible",
        api_key_env: str = "OPENAI_API_KEY",
        base_url: str = "https://api.openai.com/v1",
        default_max_output_tokens: int | None = None,
        supports_tools: bool = True,
        timeout_seconds: int | None = None,
    ) -> None:
        self._provider = provider
        self._api_key_env = api_key_env
        self._base_url = base_url.rstrip("/")
        self._default_max_output_tokens = default_max_output_tokens
        self._supports_tools = supports_tools
        self._timeout_seconds = timeout_seconds

    @property
    def provider(self) -> str:
        return self._provider

    @property
    def api_key_env(self) -> str:
        return self._api_key_env

    @property
    def base_url(self) -> str:
        return self._base_url

    @property
    def default_max_output_tokens(self) -> int | None:
        return self._default_max_output_tokens

    @property
    def supports_tools(self) -> bool:
        return self._supports_tools

    @property
    def timeout_seconds(self) -> int:
        """R21：模型等待时限（角色级配置优先，其次 AGENTFORGE_MODEL_TIMEOUT_SECONDS，默认 120s）。"""
        if self._timeout_seconds is not None:
            return self._timeout_seconds
        return model_timeout_seconds()

    def complete(
        self,
        *,
        model: str,
        prompt: str,
        thinking_mode: str | None = None,
        json_mode: bool = False,
        max_output_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> Completion:
        api_key = resolve_api_key(self._api_key_env)
        if not api_key:
            raise ProviderPreflightError(f"环境变量或密钥库 {self._api_key_env} 未配置")

        payload: dict[str, object] = {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "stream": False,
        }
        if thinking_mode:
            is_deepseek = (
                "deepseek" in self._provider.lower() or "deepseek" in self._base_url.lower()
            )
            if is_deepseek or thinking_mode == "enabled":
                payload["thinking"] = {"type": thinking_mode}
        # 思考强度独立于 thinking.type 传递；仅在思考模式下有效（调用方/网关负责组合校验）。
        if reasoning_effort is not None:
            if thinking_mode != "enabled":
                raise ValueError("reasoning_effort 仅适用于 thinking.type=enabled")
            payload["reasoning_effort"] = reasoning_effort
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        effective_max_tokens = (
            max_output_tokens
            if max_output_tokens is not None
            else self._default_max_output_tokens
        )
        if effective_max_tokens is not None:
            payload["max_tokens"] = effective_max_tokens

        request = urllib.request.Request(
            f"{self._base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
        )
        request.add_header("Content-Type", "application/json")
        request.add_header("Authorization", f"Bearer {api_key}")
        body: dict[str, Any] = {}
        request_id: str | None = None
        attempts = _TRANSPORT_ATTEMPTS
        for attempt in range(1, attempts + 1):
            try:
                with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                    body = json.loads(response.read().decode("utf-8"))
                    request_id = response.headers.get("x-request-id") or body.get("id")
                break
            except urllib.error.HTTPError as error:
                # 不回显响应体（可能含敏感信息）；5xx/429 属网关侧抖动，可重试
                if error.code < 500 and error.code != 429:
                    raise RuntimeError(f"{self._provider} API HTTP {error.code}") from None
                if attempt == attempts:
                    raise RuntimeError(f"{self._provider} API HTTP {error.code}") from None
            except (urllib.error.URLError, ConnectionError, TimeoutError, json.JSONDecodeError) as error:
                # 传输层抖动（SSL EOF / RemoteDisconnected / 读超时 / 响应截断）：
                # 重试的是**同一次已预留的调用**，不新增账单行，也不改变账本语义。
                if attempt == attempts:
                    raise RuntimeError(
                        f"{self._provider} API 传输失败（{type(error).__name__}）"
                    ) from None
            time.sleep(min(2 ** attempt, 8))

        choices = body.get("choices") or []
        message = choices[0].get("message", {}) if choices else {}
        # 仅取最终 content；思考模式返回的 reasoning_content 属隐藏思考，不读取、不落账、不回显。
        raw_usage = body.get("usage") or {}
        usage = (
            Usage(int(raw_usage["prompt_tokens"]), int(raw_usage["completion_tokens"]))
            if {"prompt_tokens", "completion_tokens"} <= raw_usage.keys()
            else None
        )
        return Completion(
            content=str(message.get("content", "")),
            model=str(body.get("model", model)),
            request_id=request_id,
            usage=usage,
            finish_reason=choices[0].get("finish_reason") if choices else None,
        )


class DeepSeekClient(OpenAICompatibleClient):
    """DeepSeek 官方 API 客户端（OpenAI 兼容 chat/completions）。"""

    def __init__(
        self, *, api_key_env: str = "DEEPSEEK_API_KEY", base_url: str = "https://api.deepseek.com"
    ) -> None:
        super().__init__(
            provider="DeepSeek",
            api_key_env=api_key_env,
            base_url=base_url,
        )


class DashScopeClient(DeepSeekClient):
    """阿里云百炼（DashScope）OpenAI 兼容模式客户端（如 Qwen3.7 Plus）。

    与 DeepSeek 客户端同协议，仅默认环境变量与 base_url 不同；密钥同样只从环境变量读取、不落日志。
    """

    def __init__(
        self,
        *,
        api_key_env: str = "DASHSCOPE_API_KEY",
        base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1",
    ) -> None:
        super().__init__(api_key_env=api_key_env, base_url=base_url)
