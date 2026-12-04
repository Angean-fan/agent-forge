"""模型路由配置 API：面向前端「模型配置管理」弹窗提供脱敏读取、自动拉取模型、极小探活与受控更新。

安全红线（对齐 A04 + 方案二密钥隔离）：
- ``models.json`` 绝不写入明文密钥（仅允许大写环境变量/密钥库标识 ``api_key_env``）；
- 若前端通过专用 ``api_key`` 字段提交真实密钥，后端将其隔离写入 ``0600`` 权限本地密钥文件
  （已 gitignore），并在 ``models.json`` 中只保存自动生成的 ``AF_CUSTOM_KEY_<摘要>`` 标识；
- 绝不向前端回传明文密钥或环境变量真实值，仅返回 ``api_key_present`` / ``key_source`` / 脱敏掩码；
- 编码/测试角色（``coding`` / ``complex_repair`` / ``dept_coder`` / ``dept_tester``）强制 ``supports_tools=true``；
- 写入采用临时文件校验 + 原子替换，确保 ``load_custom_routes()`` 立即可用且不破坏配置文件。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from agentforge_platform.accounts import Account
from agentforge_platform.auth import get_current_account, require_csrf, require_project_owner
from agentforge_platform.db import get_db
from agentforge_platform.errors import AppException, ErrorCode
from agentforge_platform.middleware import get_request_id
from agentforge_platform.model_gateway import (
    FACTORY_ROLES,
    KNOWN_ROLES,
    ROUTES,
    TOOL_REQUIRED_ROLES,
    Route,
    _looks_like_raw_secret,
    _role_enabled,
    load_custom_routes,
)
from agentforge_platform.model_secrets import (
    describe_api_key,
    has_api_key,
    prune_unused_vault_keys,
    resolve_api_key,
    store_api_key,
)
from agentforge_platform.models import Project
from agentforge_platform.project_routing import (
    dict_to_safe_route,
    parse_project_routing_json,
    read_stored_bundles,
)
from agentforge_platform.responses import ApiResponse

router = APIRouter(prefix="/api/models", tags=["models"])
project_models_router = APIRouter(prefix="/api/projects", tags=["models"])
_STRICT = ConfigDict(extra="forbid")

ROLE_ORDER: tuple[str, ...] = (
    "user_interaction",
    "chief_architect",
    "technical_planning",
    "dept_lead",
    "dept_coder",
    "coding",
    "dept_tester",
    "complex_repair",
)

ROLE_LABELS: dict[str, str] = {
    "user_interaction": "需求访谈与澄清",
    "chief_architect": "总管架构拆解",
    "technical_planning": "技术方案规划",
    "dept_lead": "部门副总管",
    "dept_coder": "部门编码引擎",
    "coding": "标准装配编码",
    "dept_tester": "部门测试验证",
    "complex_repair": "疑难缺陷修复",
}


class CustomModelPresetView(BaseModel):
    model_config = _STRICT

    id: str
    name: str
    provider: str
    model: str
    base_url: str
    base_url_host: str
    api_key_env: str
    api_key_present: bool
    api_key_masked: str = ""
    key_source: str = "env"
    supports_tools: bool
    max_output_tokens: int | None
    timeout_seconds: int | None
    removable: bool = True


class CustomModelPresetCreateRequest(BaseModel):
    model_config = _STRICT

    id: str | None = Field(default=None, max_length=80)
    name: str | None = Field(default=None, max_length=80)
    provider: str = Field(default="openai_compatible", min_length=1, max_length=64)
    model: str = Field(min_length=1, max_length=128)
    base_url: str = Field(min_length=1, max_length=512)
    api_key_env: str | None = Field(default=None, max_length=64)
    api_key: str | None = Field(default=None, max_length=512)
    supports_tools: bool = True
    max_output_tokens: int | None = 8192
    timeout_seconds: int | None = 180


class BatchModelItem(BaseModel):
    model_config = _STRICT

    model: str = Field(min_length=1, max_length=128)
    name: str | None = Field(default=None, max_length=80)
    supports_tools: bool = True
    max_output_tokens: int | None = 8192
    timeout_seconds: int | None = 180


class CustomModelPresetBatchRequest(BaseModel):
    model_config = _STRICT

    provider: str = Field(default="openai_compatible", min_length=1, max_length=64)
    base_url: str = Field(min_length=1, max_length=512)
    api_key_env: str | None = Field(default=None, max_length=64)
    api_key: str | None = Field(default=None, max_length=512)
    models: list[BatchModelItem] = Field(min_length=1, max_length=50)


class ModelDiscoverRequest(BaseModel):
    model_config = _STRICT

    base_url: str | None = Field(default=None, max_length=512)
    api_key: str | None = Field(default=None, max_length=512)
    api_key_env: str | None = Field(default=None, max_length=64)
    preset_id: str | None = Field(default=None, max_length=80)


class DiscoveredModelItem(BaseModel):
    model_config = _STRICT

    id: str
    owned_by: str = ""
    already_added: bool = False


class ModelDiscoverView(BaseModel):
    model_config = _STRICT

    base_url: str
    endpoint_used: str
    models: list[DiscoveredModelItem]
    latency_ms: int


class ModelProbeRequest(BaseModel):
    model_config = _STRICT

    preset_id: str | None = Field(default=None, max_length=80)
    base_url: str | None = Field(default=None, max_length=512)
    model: str | None = Field(default=None, max_length=128)
    api_key: str | None = Field(default=None, max_length=512)
    api_key_env: str | None = Field(default=None, max_length=64)


class ModelProbeView(BaseModel):
    model_config = _STRICT

    ok: bool
    model: str
    base_url_host: str
    latency_ms: int
    http_status: int | None = None
    message: str
    response_model: str | None = None


class ModelRoleConfigView(BaseModel):
    model_config = _STRICT

    role: str
    label: str
    provider: str
    model: str
    base_url: str
    base_url_host: str
    api_key_env: str
    api_key_present: bool
    enabled: bool
    supports_tools: bool
    max_output_tokens: int | None
    timeout_seconds: int | None
    source: str


class ModelBundleView(BaseModel):
    model_config = _STRICT

    id: str
    name: str
    description: str = ""
    roles: dict[str, ModelRoleConfigView] = Field(default_factory=dict)


class ModelConfigView(BaseModel):
    model_config = _STRICT

    config_source: str
    writable: bool
    roles: list[ModelRoleConfigView]
    custom_models: list[CustomModelPresetView] = Field(default_factory=list)
    bundles: list[ModelBundleView] = Field(default_factory=list)


class ModelRoleUpdateItem(BaseModel):
    model_config = _STRICT

    role: str = Field(min_length=1, max_length=64)
    provider: str = Field(min_length=1, max_length=64)
    model: str = Field(min_length=1, max_length=128)
    base_url: str = Field(min_length=1, max_length=512)
    api_key_env: str = Field(min_length=1, max_length=64)
    enabled: bool = True
    supports_tools: bool = True
    max_output_tokens: int | None = None
    timeout_seconds: int | None = None


class ModelConfigUpdateRequest(BaseModel):
    model_config = _STRICT

    roles: list[ModelRoleUpdateItem] = Field(min_length=1, max_length=16)


class ModelBundleUpsertRequest(BaseModel):
    model_config = _STRICT

    id: str | None = Field(default=None, max_length=80)
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=200)
    roles: list[ModelRoleUpdateItem] = Field(min_length=1, max_length=16)


class ProjectModelRoutingView(BaseModel):
    model_config = _STRICT

    project_id: int
    bundle_id: str | None = None
    bundle_name: str | None = None
    is_custom: bool = False
    override_count: int = 0
    role_overrides: dict[str, ModelRoleConfigView] = Field(default_factory=dict)
    effective_roles: list[ModelRoleConfigView] = Field(default_factory=list)


class ProjectModelRoutingUpdateRequest(BaseModel):
    model_config = _STRICT

    bundle_id: str | None = Field(default=None, max_length=80)
    role_overrides: list[ModelRoleUpdateItem] = Field(default_factory=list, max_length=16)


def _default_config_path() -> Path:
    return Path(__file__).resolve().parents[2] / "config" / "models.json"


def _resolve_config_target_path() -> Path:
    env_path = os.environ.get("AGENTFORGE_MODELS_CONFIG", "").strip()
    if env_path:
        return Path(env_path)
    return _default_config_path()


def _load_raw_payload(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _slugify_preset_id(raw: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw.strip().lower()).strip("-")
    return slug[:64] or "custom-model"


def _fingerprint(provider: str, model: str, base_url: str, api_key_env: str) -> str:
    return f"{provider}|{model}|{base_url.rstrip('/')}|{api_key_env}"


def _validate_base_url(base_url: str) -> str:
    url = base_url.strip().rstrip("/")
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or " " in url:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            f"BASE_URL 无效：{base_url!r}",
            status_code=422,
        )
    return url


def _validate_preset_fields(
    *,
    provider: str,
    model: str,
    base_url: str,
    api_key_env: str,
    max_output_tokens: int | None,
    timeout_seconds: int | None,
) -> tuple[str, str, str, str]:
    p = provider.strip()
    m = model.strip()
    url = _validate_base_url(base_url)
    env_name = api_key_env.strip()
    if not p or not m:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "自定义模型缺少必需字段 provider 或 model",
            status_code=422,
        )
    if not env_name or _looks_like_raw_secret(env_name):
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "api_key_env 非法或疑似直接写入了密钥明文（仅允许大写环境变量名）",
            status_code=422,
        )
    if max_output_tokens is not None and max_output_tokens <= 0:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "max_output_tokens 必须为正整数",
            status_code=422,
        )
    if timeout_seconds is not None and timeout_seconds <= 0:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "timeout_seconds 必须为正整数",
            status_code=422,
        )
    return p, m, url, env_name


def _resolve_target_key_env(
    *,
    api_key: str | None,
    api_key_env: str | None,
    existing_env: str | None = None,
) -> str:
    """将表单提交的 ``api_key`` 或 ``api_key_env`` 规范化为合法 A04 标识。"""
    raw_key = (api_key or "").strip()
    if raw_key:
        return store_api_key(raw_key)
    env_name = (api_key_env or "").strip()
    if env_name:
        if _looks_like_raw_secret(env_name):
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                "api_key_env 非法或疑似直接写入了密钥明文（仅允许大写环境变量名）",
                status_code=422,
            )
        return env_name
    if existing_env and existing_env.strip():
        return existing_env.strip()
    raise AppException(
        ErrorCode.VALIDATION_ERROR,
        "请填写 API_KEY 或有效的环境变量名",
        status_code=422,
    )


def _preset_dict_to_view(entry: dict[str, Any], *, removable: bool = True) -> CustomModelPresetView | None:
    preset_id = str(entry.get("id") or "").strip()
    name = str(entry.get("name") or "").strip()
    provider = str(entry.get("provider") or "").strip()
    model = str(entry.get("model") or "").strip()
    base_url = str(entry.get("base_url") or "").strip()
    api_key_env = str(entry.get("api_key_env") or "").strip()
    if not (preset_id and provider and model and base_url and api_key_env):
        return None
    parsed = urlparse(base_url)
    max_tokens = entry.get("max_output_tokens")
    timeout = entry.get("timeout_seconds")
    present, key_source, masked = describe_api_key(api_key_env)
    return CustomModelPresetView(
        id=preset_id,
        name=name or model,
        provider=provider,
        model=model,
        base_url=base_url,
        base_url_host=parsed.hostname or "",
        api_key_env=api_key_env,
        api_key_present=present,
        api_key_masked=masked,
        key_source=key_source,
        supports_tools=bool(entry.get("supports_tools", True)),
        max_output_tokens=int(max_tokens) if isinstance(max_tokens, int) else None,
        timeout_seconds=int(timeout) if isinstance(timeout, int) else None,
        removable=removable,
    )


def _route_to_view(role: str, route: Route, *, is_custom: bool, is_enabled: bool) -> ModelRoleConfigView:
    base_url = str(route.base_url or "")
    parsed = urlparse(base_url)
    env_name = str(route.api_key_env or "")
    return ModelRoleConfigView(
        role=role,
        label=ROLE_LABELS.get(role, role),
        provider=str(route.provider),
        model=str(route.model),
        base_url=base_url,
        base_url_host=parsed.hostname or "",
        api_key_env=env_name,
        api_key_present=has_api_key(env_name),
        enabled=is_enabled,
        supports_tools=bool(route.supports_tools),
        max_output_tokens=route.max_output_tokens,
        timeout_seconds=route.timeout_seconds,
        source="custom" if is_custom else "default",
    )


def _default_route_for_role(role: str) -> Route | None:
    if role in ROUTES:
        return ROUTES[role]
    if role in FACTORY_ROLES:
        fallback = ROUTES.get(FACTORY_ROLES[role])
        if fallback is not None:
            override_model = os.environ.get(f"AGENTFORGE_{role.upper()}_MODEL") or fallback.model
            return Route(
                role=role,
                provider=fallback.provider,
                model=override_model,
                api_key_env=fallback.api_key_env,
                enabled=fallback.enabled,
                base_url=fallback.base_url,
                max_output_tokens=fallback.max_output_tokens,
                supports_tools=fallback.supports_tools,
                price=fallback.price,
                timeout_seconds=fallback.timeout_seconds,
            )
    return None


def _read_stored_presets(raw_payload: dict[str, Any]) -> list[dict[str, Any]]:
    raw_list = raw_payload.get("custom_models")
    if not isinstance(raw_list, list):
        return []
    return [item for item in raw_list if isinstance(item, dict)]


def _read_dismissed_models(raw_payload: dict[str, Any]) -> list[str]:
    raw_list = raw_payload.get("dismissed_models")
    if not isinstance(raw_list, list):
        return []
    return [str(item).strip() for item in raw_list if isinstance(item, str) and item.strip()]


def _build_custom_models_list(
    raw_payload: dict[str, Any], roles_out: list[ModelRoleConfigView]
) -> list[CustomModelPresetView]:
    presets: list[CustomModelPresetView] = []
    seen_ids: set[str] = set()
    seen_fingerprints: set[str] = set()
    dismissed = set(_read_dismissed_models(raw_payload))

    for raw in _read_stored_presets(raw_payload):
        view = _preset_dict_to_view(raw, removable=True)
        if view is None or view.id in seen_ids:
            continue
        seen_ids.add(view.id)
        seen_fingerprints.add(_fingerprint(view.provider, view.model, view.base_url, view.api_key_env))
        presets.append(view)

    # 将未被用户显式删除的初始角色模型补充到可选列表，且同样允许删除
    for role in roles_out:
        if not role.base_url or not role.api_key_env:
            continue
        fp = _fingerprint(role.provider, role.model, role.base_url, role.api_key_env)
        if fp in seen_fingerprints or fp in dismissed:
            continue
        base_id = _slugify_preset_id(f"{role.provider}-{role.model}")
        candidate_id = base_id
        suffix = 2
        while candidate_id in seen_ids:
            candidate_id = f"{base_id}-{suffix}"
            suffix += 1
        seen_ids.add(candidate_id)
        seen_fingerprints.add(fp)
        present, key_source, masked = describe_api_key(role.api_key_env)
        presets.append(
            CustomModelPresetView(
                id=candidate_id,
                name=f"{role.model} ({role.provider})",
                provider=role.provider,
                model=role.model,
                base_url=role.base_url,
                base_url_host=role.base_url_host,
                api_key_env=role.api_key_env,
                api_key_present=present,
                api_key_masked=masked,
                key_source=key_source,
                supports_tools=role.supports_tools,
                max_output_tokens=role.max_output_tokens,
                timeout_seconds=role.timeout_seconds,
                removable=True,
            )
        )

    return presets


def _build_bundles_list(raw_payload: dict[str, Any]) -> list[ModelBundleView]:
    bundles: list[ModelBundleView] = []
    seen_ids: set[str] = set()
    for raw in read_stored_bundles(raw_payload):
        bundle_id = str(raw.get("id") or "").strip()
        name = str(raw.get("name") or "").strip()
        description = str(raw.get("description") or "").strip()
        if not bundle_id or not name or bundle_id in seen_ids:
            continue
        raw_roles = raw.get("roles")
        roles_map: dict[str, ModelRoleConfigView] = {}
        if isinstance(raw_roles, dict):
            for role, entry in raw_roles.items():
                if not isinstance(entry, dict):
                    continue
                route = dict_to_safe_route(role, entry)
                if route is None:
                    continue
                roles_map[role] = _route_to_view(role, route, is_custom=True, is_enabled=True)
        seen_ids.add(bundle_id)
        bundles.append(
            ModelBundleView(
                id=bundle_id,
                name=name,
                description=description,
                roles=roles_map,
            )
        )
    return bundles


def _build_config_view() -> ModelConfigView:
    env_path = os.environ.get("AGENTFORGE_MODELS_CONFIG", "").strip()
    custom_routes: dict[str, Route] = {}
    config_source = "default"
    if env_path:
        try:
            custom_routes = load_custom_routes()
            config_source = "custom"
        except AppException:
            custom_routes = {}
            config_source = "default"

    roles_out: list[ModelRoleConfigView] = []
    ordered_roles = list(ROLE_ORDER) + sorted(KNOWN_ROLES - set(ROLE_ORDER))
    for role in ordered_roles:
        if role in custom_routes:
            route = custom_routes[role]
            roles_out.append(
                _route_to_view(role, route, is_custom=True, is_enabled=bool(route.enabled))
            )
            continue
        if role in FACTORY_ROLES and FACTORY_ROLES[role] in custom_routes:
            fallback = custom_routes[FACTORY_ROLES[role]]
            roles_out.append(
                _route_to_view(role, fallback, is_custom=True, is_enabled=bool(fallback.enabled))
            )
            continue
        candidate = _default_route_for_role(role)
        if candidate is None:
            continue
        roles_out.append(
            _route_to_view(
                role,
                candidate,
                is_custom=False,
                is_enabled=bool(candidate.enabled or _role_enabled(role)),
            )
        )

    raw_payload = _load_raw_payload(_resolve_config_target_path())
    custom_models = _build_custom_models_list(raw_payload, roles_out)
    bundles = _build_bundles_list(raw_payload)

    return ModelConfigView(
        config_source=config_source,
        writable=True,
        roles=roles_out,
        custom_models=custom_models,
        bundles=bundles,
    )


def _build_baseline_roles(existing_raw: dict[str, Any]) -> dict[str, dict[str, Any]]:
    existing_roles: dict[str, Any] = {}
    if isinstance(existing_raw.get("roles"), dict):
        existing_roles = dict(existing_raw["roles"])

    merged_roles: dict[str, dict[str, Any]] = {}
    current_view = _build_config_view()
    for current in current_view.roles:
        prev_raw = existing_roles.get(current.role)
        entry: dict[str, Any] = {
            "provider": current.provider,
            "model": current.model,
            "base_url": current.base_url,
            "api_key_env": current.api_key_env,
            "enabled": current.enabled,
            "supports_tools": current.supports_tools,
        }
        if current.max_output_tokens is not None:
            entry["max_output_tokens"] = current.max_output_tokens
        if current.timeout_seconds is not None:
            entry["timeout_seconds"] = current.timeout_seconds
        if isinstance(prev_raw, dict) and "price_micro" in prev_raw:
            entry["price_micro"] = prev_raw["price_micro"]
        merged_roles[current.role] = entry
    return merged_roles


def _atomic_write_document(target_path: Path, document: dict[str, Any]) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(target_path.parent),
            prefix=".models-",
            suffix=".tmp",
            delete=False,
        ) as handle:
            json.dump(document, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            tmp_path = Path(handle.name)

        # 严格复用 A04 路由校验器，任何非法字段、明文密钥或不支持工具调用均在落盘前拒绝。
        load_custom_routes(tmp_path)
        tmp_path.replace(target_path)
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)

    os.environ["AGENTFORGE_MODELS_CONFIG"] = str(target_path)


def _referenced_env_names(
    presets: list[dict[str, Any]],
    roles: dict[str, dict[str, Any]],
    bundles: list[dict[str, Any]] | None = None,
) -> set[str]:
    names: set[str] = set()
    for p in presets:
        env_name = str(p.get("api_key_env") or "").strip()
        if env_name:
            names.add(env_name)
    for r in roles.values():
        env_name = str(r.get("api_key_env") or "").strip()
        if env_name:
            names.add(env_name)
    for b in bundles or []:
        raw_roles = b.get("roles")
        if isinstance(raw_roles, dict):
            for entry in raw_roles.values():
                if isinstance(entry, dict):
                    env_name = str(entry.get("api_key_env") or "").strip()
                    if env_name:
                        names.add(env_name)
    return names


def _validate_role_item_to_dict(item: ModelRoleUpdateItem) -> dict[str, Any]:
    if item.role not in KNOWN_ROLES:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            f"未知的模型角色：{item.role!r}",
            status_code=422,
        )
    provider, model, base_url, api_key_env = _validate_preset_fields(
        provider=item.provider,
        model=item.model,
        base_url=item.base_url,
        api_key_env=item.api_key_env,
        max_output_tokens=item.max_output_tokens,
        timeout_seconds=item.timeout_seconds,
    )
    if item.role in TOOL_REQUIRED_ROLES and not item.supports_tools:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            f"编码/测试角色 {item.role} 要求 supports_tools=true",
            status_code=422,
        )
    entry: dict[str, Any] = {
        "provider": provider,
        "model": model,
        "base_url": base_url,
        "api_key_env": api_key_env,
        "enabled": True,
        "supports_tools": item.supports_tools,
    }
    if item.max_output_tokens is not None:
        entry["max_output_tokens"] = item.max_output_tokens
    if item.timeout_seconds is not None:
        entry["timeout_seconds"] = item.timeout_seconds
    return entry


def _build_document(
    existing_raw: dict[str, Any],
    *,
    merged_roles: dict[str, dict[str, Any]],
    presets: list[dict[str, Any]],
    dismissed: list[str],
    bundles: list[dict[str, Any]],
) -> dict[str, Any]:
    document: dict[str, Any] = {
        "version": str(existing_raw.get("version") or "ui-custom-1"),
        "currency": str(existing_raw.get("currency") or "CNY"),
        "roles": merged_roles,
    }
    if presets:
        document["custom_models"] = presets
    if dismissed:
        document["dismissed_models"] = dismissed
    if bundles:
        document["model_bundles"] = bundles
    return document


def _resolve_live_credentials(
    *,
    preset_id: str | None,
    base_url: str | None,
    api_key: str | None,
    api_key_env: str | None,
    model: str | None = None,
) -> tuple[str, str, str]:
    """为 discover / probe 解析 ``(base_url, raw_api_key, model)``（绝不落盘、绝不回传）。"""
    resolved_base = (base_url or "").strip()
    resolved_model = (model or "").strip()
    resolved_env = (api_key_env or "").strip()
    raw_key = (api_key or "").strip()

    if preset_id:
        view = _build_config_view()
        matched = next((p for p in view.custom_models if p.id == preset_id), None)
        if matched is None:
            raise AppException(
                ErrorCode.NOT_FOUND,
                f"未找到指定模型预设：{preset_id}",
                status_code=404,
            )
        resolved_base = resolved_base or matched.base_url
        resolved_model = resolved_model or matched.model
        resolved_env = resolved_env or matched.api_key_env

    normalized_base = _validate_base_url(resolved_base)
    if not raw_key and resolved_env:
        raw_key = resolve_api_key(resolved_env)
    if not raw_key:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "缺少可用的 API_KEY，请先输入 API_KEY 或确认对应环境变量已配置",
            status_code=422,
        )
    return normalized_base, raw_key, resolved_model


def _extract_model_items(body: Any) -> list[tuple[str, str]]:
    """兼容 OpenAI 标准 ``{data:[{id}]}``、``{models:[...]}`` 及纯数组响应。"""
    entries: list[Any] = []
    if isinstance(body, dict):
        if isinstance(body.get("data"), list):
            entries = body["data"]
        elif isinstance(body.get("models"), list):
            entries = body["models"]
    elif isinstance(body, list):
        entries = body

    seen: set[str] = set()
    items: list[tuple[str, str]] = []
    for entry in entries:
        model_id = ""
        owned_by = ""
        if isinstance(entry, str):
            model_id = entry.strip()
        elif isinstance(entry, dict):
            model_id = str(entry.get("id") or entry.get("name") or "").strip()
            owned_by = str(entry.get("owned_by") or entry.get("provider") or "").strip()
        if model_id and model_id not in seen:
            seen.add(model_id)
            items.append((model_id, owned_by))
    items.sort(key=lambda pair: pair[0].lower())
    return items


def _candidate_endpoints(base_url: str, suffix: str) -> list[str]:
    base = base_url.rstrip("/")
    endpoints = [f"{base}/{suffix.lstrip('/')}"]
    if not base.endswith("/v1"):
        endpoints.append(f"{base}/v1/{suffix.lstrip('/')}")
    return endpoints


def _http_discover_models(
    base_url: str, raw_api_key: str, *, timeout: float = 12.0
) -> tuple[str, list[tuple[str, str]], int]:
    """服务端代理调用 ``GET {base_url}/models``，兼容是否包含 ``/v1``。"""
    started = time.monotonic()
    endpoints = _candidate_endpoints(base_url, "models")
    last_http_error: int | None = None

    for idx, endpoint in enumerate(endpoints):
        req = urllib.request.Request(endpoint, method="GET")
        req.add_header("Authorization", f"Bearer {raw_api_key}")
        req.add_header("Accept", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw_text = resp.read().decode("utf-8", errors="replace")
                body = json.loads(raw_text)
                latency_ms = max(1, int((time.monotonic() - started) * 1000))
                return endpoint, _extract_model_items(body), latency_ms
        except urllib.error.HTTPError as err:
            last_http_error = err.code
            if err.code == 404 and idx + 1 < len(endpoints):
                continue
            if err.code in {401, 403}:
                raise AppException(
                    ErrorCode.VALIDATION_ERROR,
                    f"鉴权失败（HTTP {err.code}），请检查 API_KEY 是否有效",
                    status_code=422,
                ) from None
            if err.code == 404:
                raise AppException(
                    ErrorCode.VALIDATION_ERROR,
                    "该接口未开放 /models 列表（HTTP 404），可点击「手动输入」直接添加模型",
                    status_code=422,
                ) from None
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"拉取模型列表失败（HTTP {err.code}），请检查 BASE_URL 或服务端状态",
                status_code=422,
            ) from None
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                "连接 BASE_URL 超时或网络不可达，请检查接口地址",
                status_code=422,
            ) from None
        except ValueError:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                "接口返回的不是有效 JSON，请确认 BASE_URL 为 OpenAI 兼容接口地址",
                status_code=422,
            ) from None

    raise AppException(
        ErrorCode.VALIDATION_ERROR,
        f"拉取模型列表失败（HTTP {last_http_error or 404}）",
        status_code=422,
    )


def _http_probe_model(
    base_url: str, model: str, raw_api_key: str, *, timeout: float = 15.0
) -> ModelProbeView:
    """发送极小 ``chat/completions`` 探活请求（``max_tokens=1``，不重试、不入账）。"""
    parsed = urlparse(base_url)
    host = parsed.hostname or ""
    started = time.monotonic()
    endpoints = _candidate_endpoints(base_url, "chat/completions")

    def _send(endpoint: str, token_field: str) -> tuple[int, dict[str, Any]]:
        payload = {
            "model": model,
            "messages": [{"role": "user", "content": "hi"}],
            token_field: 1,
            "stream": False,
        }
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
        )
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json")
        req.add_header("Authorization", f"Bearer {raw_api_key}")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_text = resp.read().decode("utf-8", errors="replace")
            parsed_body = json.loads(raw_text) if raw_text.strip() else {}
            return int(resp.status), parsed_body if isinstance(parsed_body, dict) else {}

    for idx, endpoint in enumerate(endpoints):
        try:
            status_code, body = _send(endpoint, "max_tokens")
            latency_ms = max(1, int((time.monotonic() - started) * 1000))
            resp_model = str(body.get("model") or model)
            return ModelProbeView(
                ok=True,
                model=model,
                base_url_host=host,
                latency_ms=latency_ms,
                http_status=status_code,
                message=f"连接成功（{latency_ms} ms）",
                response_model=resp_model,
            )
        except urllib.error.HTTPError as err:
            err_body = ""
            try:
                err_body = err.read().decode("utf-8", errors="replace")[:400]
            except (OSError, ValueError):
                err_body = ""

            # 兼容仅接受 max_completion_tokens 的模型端点（如部分推理模型）
            if err.code == 400 and "max_completion_tokens" in err_body:
                try:
                    status_code, body = _send(endpoint, "max_completion_tokens")
                    latency_ms = max(1, int((time.monotonic() - started) * 1000))
                    return ModelProbeView(
                        ok=True,
                        model=model,
                        base_url_host=host,
                        latency_ms=latency_ms,
                        http_status=status_code,
                        message=f"连接成功（{latency_ms} ms）",
                        response_model=str(body.get("model") or model),
                    )
                except urllib.error.HTTPError as retry_err:
                    err = retry_err
                except (urllib.error.URLError, TimeoutError, ConnectionError, ValueError):
                    latency_ms = max(1, int((time.monotonic() - started) * 1000))
                    return ModelProbeView(
                        ok=False,
                        model=model,
                        base_url_host=host,
                        latency_ms=latency_ms,
                        http_status=None,
                        message="连接超时或网络异常",
                    )

            if err.code == 404 and idx + 1 < len(endpoints):
                continue

            latency_ms = max(1, int((time.monotonic() - started) * 1000))
            if err.code in {401, 403}:
                msg = f"鉴权失败（HTTP {err.code}），请检查 API_KEY"
            elif err.code == 404:
                msg = f"模型不可用或路径不存在（HTTP {err.code}）"
            elif err.code == 429:
                msg = "触发频率限制或余额不足（HTTP 429）"
            else:
                msg = f"请求失败（HTTP {err.code}）"
            return ModelProbeView(
                ok=False,
                model=model,
                base_url_host=host,
                latency_ms=latency_ms,
                http_status=err.code,
                message=msg,
            )
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            latency_ms = max(1, int((time.monotonic() - started) * 1000))
            return ModelProbeView(
                ok=False,
                model=model,
                base_url_host=host,
                latency_ms=latency_ms,
                http_status=None,
                message="连接超时或网络不可达",
            )
        except ValueError:
            latency_ms = max(1, int((time.monotonic() - started) * 1000))
            return ModelProbeView(
                ok=False,
                model=model,
                base_url_host=host,
                latency_ms=latency_ms,
                http_status=None,
                message="响应格式非 JSON，请确认接口兼容 OpenAI 协议",
            )

    latency_ms = max(1, int((time.monotonic() - started) * 1000))
    return ModelProbeView(
        ok=False,
        model=model,
        base_url_host=host,
        latency_ms=latency_ms,
        http_status=404,
        message="接口路径不可用（HTTP 404）",
    )


@router.get("/config", response_model=ApiResponse[ModelConfigView])
def get_model_config(
    request: Request,
    _account: Account = Depends(get_current_account),
) -> ApiResponse[ModelConfigView]:
    """返回全部模型角色的脱敏路由配置、自定义模型库与密钥注入状态。"""
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.put("/config", response_model=ApiResponse[ModelConfigView])
def update_model_config(
    payload: ModelConfigUpdateRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """校验并保存用户自定义模型路由配置（models.json 仅允许 api_key_env，严禁明文密钥）。"""
    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)

    seen_roles: set[str] = set()
    for item in payload.roles:
        if item.role not in KNOWN_ROLES:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"未知的模型角色：{item.role!r}",
                status_code=422,
            )
        if item.role in seen_roles:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"角色重复提交：{item.role!r}",
                status_code=422,
            )
        seen_roles.add(item.role)

        prev_entry = merged_roles.get(item.role, {})
        next_entry: dict[str, Any] = {
            "provider": item.provider.strip(),
            "model": item.model.strip(),
            "base_url": item.base_url.strip(),
            "api_key_env": item.api_key_env.strip(),
            "enabled": item.enabled,
            "supports_tools": item.supports_tools,
        }
        if item.max_output_tokens is not None:
            next_entry["max_output_tokens"] = item.max_output_tokens
        if item.timeout_seconds is not None:
            next_entry["timeout_seconds"] = item.timeout_seconds
        if "price_micro" in prev_entry:
            next_entry["price_micro"] = prev_entry["price_micro"]
        merged_roles[item.role] = next_entry

    stored_presets = _read_stored_presets(existing_raw)
    dismissed = _read_dismissed_models(existing_raw)
    stored_bundles = read_stored_bundles(existing_raw)
    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=stored_presets,
        dismissed=dismissed,
        bundles=stored_bundles,
    )

    _atomic_write_document(target_path, document)
    prune_unused_vault_keys(_referenced_env_names(stored_presets, merged_roles, stored_bundles))
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.post("/discover", response_model=ApiResponse[ModelDiscoverView])
def discover_models(
    payload: ModelDiscoverRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelDiscoverView]:
    """使用提供的 BASE_URL 与 API_KEY 自动拉取远端可用模型列表。"""
    normalized_base, raw_key, _ = _resolve_live_credentials(
        preset_id=payload.preset_id,
        base_url=payload.base_url,
        api_key=payload.api_key,
        api_key_env=payload.api_key_env,
    )
    endpoint_used, pairs, latency_ms = _http_discover_models(normalized_base, raw_key)

    current = _build_config_view()
    existing_pairs = {
        (p.model.strip(), p.base_url.rstrip("/")) for p in current.custom_models
    }
    models = [
        DiscoveredModelItem(
            id=model_id,
            owned_by=owned_by,
            already_added=(model_id, normalized_base) in existing_pairs,
        )
        for model_id, owned_by in pairs
    ]
    return ApiResponse(
        request_id=get_request_id(request),
        data=ModelDiscoverView(
            base_url=normalized_base,
            endpoint_used=endpoint_used,
            models=models,
            latency_ms=latency_ms,
        ),
    )


@router.post("/probe", response_model=ApiResponse[ModelProbeView])
def probe_model(
    payload: ModelProbeRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelProbeView]:
    """向指定模型发送极小请求（max_tokens=1）判断连通性与响应耗时。"""
    normalized_base, raw_key, resolved_model = _resolve_live_credentials(
        preset_id=payload.preset_id,
        base_url=payload.base_url,
        api_key=payload.api_key,
        api_key_env=payload.api_key_env,
        model=payload.model,
    )
    if not resolved_model:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "缺少待测试的模型名称",
            status_code=422,
        )
    result = _http_probe_model(normalized_base, resolved_model, raw_key)
    return ApiResponse(
        request_id=get_request_id(request),
        data=result,
    )


@router.post("/presets", response_model=ApiResponse[ModelConfigView])
def upsert_custom_model_preset(
    payload: CustomModelPresetCreateRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """添加或更新一个自定义模型到可选模型库（明文 api_key 自动隔离写入密钥库，绝不入 models.json）。"""
    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)
    presets = _read_stored_presets(existing_raw)
    dismissed = _read_dismissed_models(existing_raw)

    existing_entry = next(
        (item for item in presets if payload.id and str(item.get("id") or "") == payload.id),
        None,
    )
    resolved_env = _resolve_target_key_env(
        api_key=payload.api_key,
        api_key_env=payload.api_key_env,
        existing_env=str(existing_entry.get("api_key_env") or "") if existing_entry else None,
    )

    provider, model, base_url, api_key_env = _validate_preset_fields(
        provider=payload.provider,
        model=payload.model,
        base_url=payload.base_url,
        api_key_env=resolved_env,
        max_output_tokens=payload.max_output_tokens,
        timeout_seconds=payload.timeout_seconds,
    )

    preset_id = _slugify_preset_id(payload.id or f"{provider}-{model}")
    existing_ids = {str(p.get("id") or "") for p in presets}
    if not payload.id and preset_id in existing_ids:
        suffix = 2
        while f"{preset_id}-{suffix}" in existing_ids:
            suffix += 1
        preset_id = f"{preset_id}-{suffix}"

    new_entry: dict[str, Any] = {
        "id": preset_id,
        "name": (payload.name or "").strip() or model,
        "provider": provider,
        "model": model,
        "base_url": base_url,
        "api_key_env": api_key_env,
        "supports_tools": payload.supports_tools,
    }
    if payload.max_output_tokens is not None:
        new_entry["max_output_tokens"] = payload.max_output_tokens
    if payload.timeout_seconds is not None:
        new_entry["timeout_seconds"] = payload.timeout_seconds

    replaced = False
    for idx, item in enumerate(presets):
        if str(item.get("id") or "") == preset_id:
            presets[idx] = new_entry
            replaced = True
            break
    if not replaced:
        presets.append(new_entry)

    fp = _fingerprint(provider, model, base_url, api_key_env)
    dismissed = [item for item in dismissed if item != fp]

    stored_bundles = read_stored_bundles(existing_raw)
    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=presets,
        dismissed=dismissed,
        bundles=stored_bundles,
    )

    _atomic_write_document(target_path, document)
    prune_unused_vault_keys(_referenced_env_names(presets, merged_roles, stored_bundles))
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.post("/presets/batch", response_model=ApiResponse[ModelConfigView])
def batch_add_custom_model_presets(
    payload: CustomModelPresetBatchRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """批量导入从远端拉取的多个模型（共享同一 BASE_URL 与隔离密钥标识）。"""
    resolved_env = _resolve_target_key_env(
        api_key=payload.api_key,
        api_key_env=payload.api_key_env,
    )
    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)
    presets = _read_stored_presets(existing_raw)
    dismissed = set(_read_dismissed_models(existing_raw))

    existing_ids = {str(p.get("id") or "") for p in presets}
    existing_fps = {
        _fingerprint(
            str(p.get("provider") or ""),
            str(p.get("model") or ""),
            str(p.get("base_url") or ""),
            str(p.get("api_key_env") or ""),
        )
        for p in presets
    }

    for item in payload.models:
        provider, model, base_url, api_key_env = _validate_preset_fields(
            provider=payload.provider,
            model=item.model,
            base_url=payload.base_url,
            api_key_env=resolved_env,
            max_output_tokens=item.max_output_tokens,
            timeout_seconds=item.timeout_seconds,
        )
        fp = _fingerprint(provider, model, base_url, api_key_env)
        dismissed.discard(fp)
        if fp in existing_fps:
            continue

        base_id = _slugify_preset_id(f"{provider}-{model}")
        candidate_id = base_id
        suffix = 2
        while candidate_id in existing_ids:
            candidate_id = f"{base_id}-{suffix}"
            suffix += 1
        existing_ids.add(candidate_id)
        existing_fps.add(fp)

        entry: dict[str, Any] = {
            "id": candidate_id,
            "name": (item.name or "").strip() or model,
            "provider": provider,
            "model": model,
            "base_url": base_url,
            "api_key_env": api_key_env,
            "supports_tools": item.supports_tools,
        }
        if item.max_output_tokens is not None:
            entry["max_output_tokens"] = item.max_output_tokens
        if item.timeout_seconds is not None:
            entry["timeout_seconds"] = item.timeout_seconds
        presets.append(entry)

    stored_bundles = read_stored_bundles(existing_raw)
    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=presets,
        dismissed=sorted(dismissed),
        bundles=stored_bundles,
    )

    _atomic_write_document(target_path, document)
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.delete("/presets/{preset_id}", response_model=ApiResponse[ModelConfigView])
def delete_custom_model_preset(
    preset_id: str,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """从自定义模型库移除指定模型（含初始派生模型），并清理无引用的隔离密钥。"""
    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)
    current_view = _build_config_view()
    dismissed = set(_read_dismissed_models(existing_raw))

    target_view = next((p for p in current_view.custom_models if p.id == preset_id), None)
    if target_view is not None:
        dismissed.add(
            _fingerprint(
                target_view.provider,
                target_view.model,
                target_view.base_url,
                target_view.api_key_env,
            )
        )

    presets = [
        item for item in _read_stored_presets(existing_raw) if str(item.get("id") or "") != preset_id
    ]
    stored_bundles = read_stored_bundles(existing_raw)
    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=presets,
        dismissed=sorted(dismissed),
        bundles=stored_bundles,
    )

    _atomic_write_document(target_path, document)
    prune_unused_vault_keys(_referenced_env_names(presets, merged_roles, stored_bundles))
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.post("/bundles", response_model=ApiResponse[ModelConfigView])
def upsert_model_bundle(
    payload: ModelBundleUpsertRequest,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """新建或更新一套可复用的整套模型搭配方案（严禁明文密钥）。"""
    bundle_name = payload.name.strip()
    if not bundle_name:
        raise AppException(ErrorCode.VALIDATION_ERROR, "搭配方案名称不能为空", status_code=422)

    roles_map: dict[str, dict[str, Any]] = {}
    for item in payload.roles:
        if item.role in roles_map:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"搭配方案内角色重复：{item.role!r}",
                status_code=422,
            )
        roles_map[item.role] = _validate_role_item_to_dict(item)

    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)
    presets = _read_stored_presets(existing_raw)
    dismissed = _read_dismissed_models(existing_raw)
    bundles = read_stored_bundles(existing_raw)

    existing_ids = {str(b.get("id") or "") for b in bundles}
    bundle_id = _slugify_preset_id(payload.id or bundle_name)
    if not payload.id and bundle_id in existing_ids:
        suffix = 2
        while f"{bundle_id}-{suffix}" in existing_ids:
            suffix += 1
        bundle_id = f"{bundle_id}-{suffix}"

    new_bundle: dict[str, Any] = {
        "id": bundle_id,
        "name": bundle_name,
        "description": payload.description.strip(),
        "roles": roles_map,
    }
    replaced = False
    for idx, b in enumerate(bundles):
        if str(b.get("id") or "") == bundle_id:
            bundles[idx] = new_bundle
            replaced = True
            break
    if not replaced:
        bundles.append(new_bundle)

    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=presets,
        dismissed=dismissed,
        bundles=bundles,
    )
    _atomic_write_document(target_path, document)
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


@router.delete("/bundles/{bundle_id}", response_model=ApiResponse[ModelConfigView])
def delete_model_bundle(
    bundle_id: str,
    request: Request,
    _account: Account = Depends(get_current_account),
    _csrf: None = Depends(require_csrf),
) -> ApiResponse[ModelConfigView]:
    """删除指定的全局模型搭配方案。"""
    target_path = _resolve_config_target_path()
    existing_raw = _load_raw_payload(target_path)
    merged_roles = _build_baseline_roles(existing_raw)
    presets = _read_stored_presets(existing_raw)
    dismissed = _read_dismissed_models(existing_raw)
    bundles = [
        b for b in read_stored_bundles(existing_raw) if str(b.get("id") or "") != bundle_id
    ]
    document = _build_document(
        existing_raw,
        merged_roles=merged_roles,
        presets=presets,
        dismissed=dismissed,
        bundles=bundles,
    )
    _atomic_write_document(target_path, document)
    prune_unused_vault_keys(_referenced_env_names(presets, merged_roles, bundles))
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_config_view(),
    )


def _build_project_routing_view(project: Project) -> ProjectModelRoutingView:
    global_view = _build_config_view()
    bundle_id, raw_overrides = parse_project_routing_json(
        getattr(project, "model_routing_json", None)
    )
    matched_bundle = next((b for b in global_view.bundles if b.id == bundle_id), None)
    effective_bundle_id = matched_bundle.id if matched_bundle is not None else None
    effective_bundle_name = matched_bundle.name if matched_bundle is not None else None

    override_views: dict[str, ModelRoleConfigView] = {}
    for role, entry in raw_overrides.items():
        route = dict_to_safe_route(role, entry)
        if route is None:
            continue
        view = _route_to_view(role, route, is_custom=True, is_enabled=True)
        override_views[role] = view.model_copy(update={"source": "project"})

    effective_roles: list[ModelRoleConfigView] = []
    for base_role in global_view.roles:
        if base_role.role in override_views:
            effective_roles.append(override_views[base_role.role])
        elif matched_bundle is not None and base_role.role in matched_bundle.roles:
            effective_roles.append(
                matched_bundle.roles[base_role.role].model_copy(update={"source": "bundle"})
            )
        else:
            effective_roles.append(base_role)

    return ProjectModelRoutingView(
        project_id=int(project.id),
        bundle_id=effective_bundle_id,
        bundle_name=effective_bundle_name,
        is_custom=bool(effective_bundle_id or override_views),
        override_count=len(override_views),
        role_overrides=override_views,
        effective_roles=effective_roles,
    )


@project_models_router.get(
    "/{project_id}/model-routing",
    response_model=ApiResponse[ProjectModelRoutingView],
)
def get_project_model_routing(
    request: Request,
    project: Project = Depends(require_project_owner),
) -> ApiResponse[ProjectModelRoutingView]:
    """读取当前项目专用的模型搭配方案与按角色覆写状态。"""
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_project_routing_view(project),
    )


@project_models_router.put(
    "/{project_id}/model-routing",
    response_model=ApiResponse[ProjectModelRoutingView],
)
def update_project_model_routing(
    payload: ProjectModelRoutingUpdateRequest,
    request: Request,
    project: Project = Depends(require_project_owner),
    _csrf: None = Depends(require_csrf),
    db: Session = Depends(get_db),
) -> ApiResponse[ProjectModelRoutingView]:
    """保存当前项目专用的模型搭配（选中搭配方案 + 可选单角色覆写；严禁明文密钥）。"""
    bundle_id = (payload.bundle_id or "").strip() or None
    if bundle_id is not None:
        bundles = read_stored_bundles()
        if not any(str(b.get("id") or "").strip() == bundle_id for b in bundles):
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"指定的搭配方案不存在：{bundle_id!r}",
                status_code=422,
            )

    cleaned_overrides: dict[str, dict[str, Any]] = {}
    for item in payload.role_overrides:
        if item.role in cleaned_overrides:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                f"角色覆写重复：{item.role!r}",
                status_code=422,
            )
        cleaned_overrides[item.role] = _validate_role_item_to_dict(item)

    if bundle_id is None and not cleaned_overrides:
        project.model_routing_json = None
    else:
        project.model_routing_json = json.dumps(
            {
                "bundle_id": bundle_id,
                "role_overrides": cleaned_overrides,
            },
            ensure_ascii=False,
        )
    db.add(project)
    db.flush()
    db.refresh(project)
    return ApiResponse(
        request_id=get_request_id(request),
        data=_build_project_routing_view(project),
    )
