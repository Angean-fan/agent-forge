"""方案三：项目级模型搭配解析与并发隔离执行上下文。

解析优先级：``项目单角色覆写 > 项目选中搭配方案（bundle） > 全局默认配置``。
严禁明文密钥：项目配置与搭配方案均只保存 ``api_key_env`` 逻辑标识，真实密钥仍由
:mod:`agentforge_platform.model_secrets` 动态解析。
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from agentforge_platform.model_gateway import (
    KNOWN_ROLES,
    TOOL_REQUIRED_ROLES,
    Route,
    _looks_like_raw_secret,
    project_route_scope,
)
from agentforge_platform.models import Project


def resolve_models_config_path() -> Path:
    env_path = os.environ.get("AGENTFORGE_MODELS_CONFIG", "").strip()
    if env_path:
        return Path(env_path)
    return Path(__file__).resolve().parents[2] / "config" / "models.json"


def load_models_raw_document(path: Path | None = None) -> dict[str, Any]:
    target = path or resolve_models_config_path()
    if not target.is_file():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def read_stored_bundles(raw_payload: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    payload = raw_payload if raw_payload is not None else load_models_raw_document()
    raw_list = payload.get("model_bundles")
    if not isinstance(raw_list, list):
        return []
    return [item for item in raw_list if isinstance(item, dict)]


def parse_project_routing_json(
    raw_json: str | None,
) -> tuple[str | None, dict[str, dict[str, Any]]]:
    """解析 ``project.model_routing_json``，返回 ``(bundle_id, role_overrides)``。"""
    if not raw_json or not raw_json.strip():
        return None, {}
    try:
        data = json.loads(raw_json)
    except ValueError:
        return None, {}
    if not isinstance(data, dict):
        return None, {}

    raw_bundle = data.get("bundle_id")
    bundle_id = str(raw_bundle).strip() if isinstance(raw_bundle, str) and raw_bundle.strip() else None

    overrides: dict[str, dict[str, Any]] = {}
    raw_overrides = data.get("role_overrides")
    if isinstance(raw_overrides, dict):
        for role, entry in raw_overrides.items():
            if role in KNOWN_ROLES and isinstance(entry, dict):
                overrides[role] = dict(entry)
    return bundle_id, overrides


def dict_to_safe_route(role: str, entry: dict[str, Any]) -> Route | None:
    """将脱敏角色字典转为校验通过的 :class:`Route`；非法条目安全跳过。"""
    if role not in KNOWN_ROLES:
        return None
    provider = str(entry.get("provider") or "").strip()
    model = str(entry.get("model") or "").strip()
    base_url = str(entry.get("base_url") or "").strip().rstrip("/")
    api_key_env = str(entry.get("api_key_env") or "").strip()
    if not (provider and model and base_url and api_key_env):
        return None
    parsed = urlparse(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or " " in base_url:
        return None
    if _looks_like_raw_secret(api_key_env):
        return None

    supports_tools = bool(entry.get("supports_tools", True))
    if role in TOOL_REQUIRED_ROLES and not supports_tools:
        return None

    max_out = entry.get("max_output_tokens")
    timeout = entry.get("timeout_seconds")
    return Route(
        role=role,
        provider=provider,
        model=model,
        api_key_env=api_key_env,
        enabled=True,
        base_url=base_url,
        max_output_tokens=int(max_out) if isinstance(max_out, int) and max_out > 0 else None,
        supports_tools=supports_tools,
        timeout_seconds=int(timeout) if isinstance(timeout, int) and timeout > 0 else None,
    )


def resolve_project_route_overrides(project: Project | None) -> dict[str, Route]:
    """合并本项目生效的路由覆盖：``项目单角色覆写 > 选中搭配方案``。"""
    if project is None:
        return {}
    bundle_id, role_overrides = parse_project_routing_json(
        getattr(project, "model_routing_json", None)
    )
    if not bundle_id and not role_overrides:
        return {}

    merged: dict[str, Route] = {}
    if bundle_id:
        for bundle in read_stored_bundles():
            if str(bundle.get("id") or "").strip() != bundle_id:
                continue
            raw_roles = bundle.get("roles")
            if isinstance(raw_roles, dict):
                for role, entry in raw_roles.items():
                    if isinstance(entry, dict):
                        route = dict_to_safe_route(role, entry)
                        if route is not None:
                            merged[role] = route
            break

    for role, entry in role_overrides.items():
        route = dict_to_safe_route(role, entry)
        if route is not None:
            merged[role] = route

    return merged


@contextmanager
def enter_project_routing(project: Project | None) -> Iterator[None]:
    """进入项目专属模型路由作用域（并发安全，支持同步与 asyncio 任务）。"""
    overrides = resolve_project_route_overrides(project)
    with project_route_scope(overrides):
        yield
