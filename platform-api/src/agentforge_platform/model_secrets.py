"""受控本地模型密钥存储（方案二：与 models.json 严格物理隔离）。

安全设计：
- ``models.json`` 仍然**严禁**出现任何明文密钥，仅存放符合 A04 规范的大写逻辑标识
  （如 ``DEEPSEEK_API_KEY`` 或自动生成的 ``AF_CUSTOM_KEY_<12位摘要>``）；
- 用户在 UI 填入的真实 ``API_KEY`` 单独写入仅本机属主可读（``0600``）的隔离密钥文件
  （已加入 ``.gitignore``），绝不回传前端、不落日志；
- ``resolve_api_key(env_name)`` 优先读取进程环境变量，未命中再动态读取本地密钥文件，
  使 ``platform-api`` 与独立 ``worker`` 进程无需重启即可共享最新密钥。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

from agentforge_platform.errors import AppException, ErrorCode

CUSTOM_KEY_PREFIX = "AF_CUSTOM_KEY_"
_SAFE_ENV_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$")


def _default_secrets_path() -> Path:
    explicit = os.environ.get("AGENTFORGE_MODEL_SECRETS_FILE", "").strip()
    if explicit:
        return Path(explicit)
    models_cfg = os.environ.get("AGENTFORGE_MODELS_CONFIG", "").strip()
    if models_cfg:
        return Path(models_cfg).resolve().parent / ".model_secrets.json"
    return Path(__file__).resolve().parents[2] / "var" / ".model_secrets.json"


def _load_vault() -> dict[str, str]:
    path = _default_secrets_path()
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for k, v in raw.items():
        if isinstance(k, str) and isinstance(v, str) and v.strip():
            out[k.strip()] = v.strip()
    return out


def _save_vault(data: dict[str, str]) -> None:
    path = _default_secrets_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(path.parent),
            prefix=".secrets-",
            suffix=".tmp",
            delete=False,
        ) as handle:
            os.chmod(handle.name, 0o600)
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            tmp_path = Path(handle.name)
        os.chmod(tmp_path, 0o600)
        tmp_path.replace(path)
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def mask_api_key(raw_key: str) -> str:
    """对真实 API_KEY 进行不可逆脱敏展示（绝不返回完整密钥）。"""
    cleaned = raw_key.strip()
    if not cleaned:
        return ""
    if len(cleaned) <= 8:
        return "••••••"
    prefix_len = 3 if cleaned.lower().startswith("sk-") else 2
    return f"{cleaned[:prefix_len]}••••{cleaned[-4:]}"


def make_custom_key_env_name(raw_key: str) -> str:
    """为明文 API_KEY 生成稳定、符合 A04 大写环境变量格式的逻辑标识。"""
    digest = hashlib.sha256(raw_key.strip().encode("utf-8")).hexdigest()[:12].upper()
    return f"{CUSTOM_KEY_PREFIX}{digest}"


def store_api_key(raw_key: str, *, env_name: str | None = None) -> str:
    """将用户提供的明文 API_KEY 写入隔离密钥文件，返回对应的 A04 逻辑标识。"""
    cleaned = raw_key.strip()
    if not cleaned:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "API_KEY 不能为空",
            status_code=422,
        )
    if len(cleaned) > 512:
        raise AppException(
            ErrorCode.VALIDATION_ERROR,
            "API_KEY 长度超出限制",
            status_code=422,
        )
    if env_name is not None:
        target_name = env_name.strip()
        if not target_name or _SAFE_ENV_NAME_RE.fullmatch(target_name) is None:
            raise AppException(
                ErrorCode.VALIDATION_ERROR,
                "密钥标识名不符合大写环境变量规范",
                status_code=422,
            )
    else:
        target_name = make_custom_key_env_name(cleaned)

    vault = _load_vault()
    if vault.get(target_name) != cleaned:
        vault[target_name] = cleaned
        _save_vault(vault)
    return target_name


def resolve_api_key(env_name: str) -> str:
    """优先从进程环境变量读取密钥，未命中时从受控本地密钥文件动态读取。"""
    name = env_name.strip()
    if not name:
        return ""
    from_env = os.environ.get(name, "").strip()
    if from_env:
        return from_env
    return _load_vault().get(name, "").strip()


def has_api_key(env_name: str) -> bool:
    return bool(resolve_api_key(env_name))


def describe_api_key(env_name: str) -> tuple[bool, str, str]:
    """返回 ``(present, key_source, masked_preview)``，严禁泄露任何环境变量真实内容。"""
    name = env_name.strip()
    if not name:
        return False, "missing", ""
    if os.environ.get(name, "").strip():
        return True, "env", ""
    vault_val = _load_vault().get(name, "").strip()
    if vault_val:
        return True, "vault", mask_api_key(vault_val)
    return False, "missing", ""


def prune_unused_vault_keys(referenced_env_names: set[str]) -> None:
    """清理不再被任何模型或角色引用的 ``AF_CUSTOM_KEY_*`` 隔离密钥。"""
    vault = _load_vault()
    if not vault:
        return
    next_vault = {
        k: v
        for k, v in vault.items()
        if not k.startswith(CUSTOM_KEY_PREFIX) or k in referenced_env_names
    }
    if next_vault != vault:
        _save_vault(next_vault)
