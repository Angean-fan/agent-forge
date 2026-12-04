"""模型配置接口（/api/models/config）测试：脱敏读取、受控写入与 A04 安全红线。"""

from __future__ import annotations

from pathlib import Path

import pytest
from conftest import ALICE
from fastapi.testclient import TestClient

from agentforge_platform.model_gateway import resolve_route


def _login(client: TestClient) -> str:
    resp = client.post(
        "/api/auth/login",
        json={"username": ALICE["username"], "password": ALICE["password"]},
    )
    assert resp.status_code == 200
    csrf = resp.cookies.get("af_csrf")
    assert csrf
    return csrf


def test_get_model_config_requires_auth(platform_app):
    app, _ = platform_app
    with TestClient(app) as client:
        resp = client.get("/api/models/config")
        assert resp.status_code == 401


def test_get_and_update_model_config_roundtrip(
    platform_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    app, _ = platform_app
    cfg_path = tmp_path / "models.custom.json"
    monkeypatch.setenv("AGENTFORGE_MODELS_CONFIG", str(cfg_path))
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds-demo-secret-not-exposed")
    monkeypatch.delenv("DASHSCOPE_API_KEY", raising=False)

    with TestClient(app) as client:
        csrf = _login(client)

        get_resp = client.get("/api/models/config")
        assert get_resp.status_code == 200
        body = get_resp.json()["data"]
        roles = {r["role"]: r for r in body["roles"]}
        assert "user_interaction" in roles
        assert "dept_coder" in roles
        assert roles["user_interaction"]["api_key_present"] is True
        assert roles["dept_coder"]["api_key_present"] is False
        # 绝不暴露环境变量密钥值
        assert "ds-demo-secret-not-exposed" not in get_resp.text

        put_resp = client.put(
            "/api/models/config",
            headers={"X-CSRF-Token": csrf},
            json={
                "roles": [
                    {
                        "role": "dept_coder",
                        "provider": "deepseek_official",
                        "model": "deepseek-chat",
                        "base_url": "https://api.deepseek.com/v1",
                        "api_key_env": "DEEPSEEK_API_KEY",
                        "enabled": True,
                        "supports_tools": True,
                        "max_output_tokens": 8192,
                        "timeout_seconds": 180,
                    }
                ]
            },
        )
        assert put_resp.status_code == 200
        updated = {r["role"]: r for r in put_resp.json()["data"]["roles"]}
        assert updated["dept_coder"]["model"] == "deepseek-chat"
        assert updated["dept_coder"]["base_url_host"] == "api.deepseek.com"
        assert updated["dept_coder"]["api_key_present"] is True
        assert updated["dept_coder"]["source"] == "custom"
        assert cfg_path.is_file()

        resolved = resolve_route("dept_coder")
        assert resolved.model == "deepseek-chat"
        assert resolved.provider == "deepseek_official"


def test_update_model_config_rejects_raw_secret_and_no_tools(
    platform_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    app, _ = platform_app
    cfg_path = tmp_path / "models.reject.json"
    monkeypatch.setenv("AGENTFORGE_MODELS_CONFIG", str(cfg_path))

    with TestClient(app) as client:
        csrf = _login(client)

        # 禁止直接写明文密钥到 api_key_env
        resp_secret = client.put(
            "/api/models/config",
            headers={"X-CSRF-Token": csrf},
            json={
                "roles": [
                    {
                        "role": "user_interaction",
                        "provider": "deepseek_official",
                        "model": "deepseek-flash",
                        "base_url": "https://api.deepseek.com/v1",
                        "api_key_env": "sk-1234567890abcdef",
                        "enabled": True,
                        "supports_tools": True,
                    }
                ]
            },
        )
        assert resp_secret.status_code == 422
        assert not cfg_path.exists()

        # 编码角色禁止 supports_tools=False
        resp_tools = client.put(
            "/api/models/config",
            headers={"X-CSRF-Token": csrf},
            json={
                "roles": [
                    {
                        "role": "dept_coder",
                        "provider": "deepseek_official",
                        "model": "deepseek-reasoner",
                        "base_url": "https://api.deepseek.com/v1",
                        "api_key_env": "DEEPSEEK_API_KEY",
                        "enabled": True,
                        "supports_tools": False,
                    }
                ]
            },
        )
        assert resp_tools.status_code == 422
        assert not cfg_path.exists()


def test_custom_model_presets_crud_and_secret_guard(
    platform_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    app, _ = platform_app
    cfg_path = tmp_path / "models.presets.json"
    monkeypatch.setenv("AGENTFORGE_MODELS_CONFIG", str(cfg_path))
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds-secret-never-return")
    monkeypatch.setenv("QWEN_API_KEY", "qwen-secret-never-return")

    with TestClient(app) as client:
        csrf = _login(client)

        # 拒绝在预设中直写明文密钥
        bad_resp = client.post(
            "/api/models/presets",
            headers={"X-CSRF-Token": csrf},
            json={
                "name": "Bad Secret Model",
                "provider": "openai_compatible",
                "model": "qwen3-coder-plus",
                "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "api_key_env": "sk-plaintext-secret-99999",
                "supports_tools": True,
            },
        )
        assert bad_resp.status_code == 422

        # 正常添加一个自定义模型到模型库
        add_resp = client.post(
            "/api/models/presets",
            headers={"X-CSRF-Token": csrf},
            json={
                "name": "Qwen3 Coder",
                "provider": "openai_compatible",
                "model": "qwen3-coder-plus",
                "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "api_key_env": "QWEN_API_KEY",
                "supports_tools": True,
                "max_output_tokens": 16384,
                "timeout_seconds": 240,
            },
        )
        assert add_resp.status_code == 200
        assert "qwen-secret-never-return" not in add_resp.text
        presets = add_resp.json()["data"]["custom_models"]
        added = next(p for p in presets if p["model"] == "qwen3-coder-plus")
        assert added["name"] == "Qwen3 Coder"
        assert added["api_key_present"] is True
        assert added["removable"] is True
        preset_id = added["id"]

        # 为角色切换该自定义模型后，custom_models 依然持久化保留
        put_resp = client.put(
            "/api/models/config",
            headers={"X-CSRF-Token": csrf},
            json={
                "roles": [
                    {
                        "role": "dept_coder",
                        "provider": added["provider"],
                        "model": added["model"],
                        "base_url": added["base_url"],
                        "api_key_env": added["api_key_env"],
                        "enabled": True,
                        "supports_tools": True,
                        "max_output_tokens": 16384,
                        "timeout_seconds": 240,
                    }
                ]
            },
        )
        assert put_resp.status_code == 200
        assert any(p["id"] == preset_id for p in put_resp.json()["data"]["custom_models"])
        assert resolve_route("dept_coder").model == "qwen3-coder-plus"

        # 删除自定义预设成功且不影响已保存的角色配置
        del_resp = client.delete(
            f"/api/models/presets/{preset_id}",
            headers={"X-CSRF-Token": csrf},
        )
        assert del_resp.status_code == 200
        assert not any(
            p["id"] == preset_id and p["removable"] for p in del_resp.json()["data"]["custom_models"]
        )
        assert resolve_route("dept_coder").model == "qwen3-coder-plus"


def test_vault_api_key_batch_import_discover_probe_and_delete(
    platform_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import io
    import json
    import urllib.error
    import urllib.request

    from agentforge_platform.model_secrets import resolve_api_key

    app, _ = platform_app
    cfg_path = tmp_path / "models.vault.json"
    secrets_path = tmp_path / ".model_secrets.json"
    monkeypatch.setenv("AGENTFORGE_MODELS_CONFIG", str(cfg_path))
    monkeypatch.setenv("AGENTFORGE_MODEL_SECRETS_FILE", str(secrets_path))
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds-env-secret-keep-hidden")

    raw_user_key = "sk-ccswitch-demo-secret-9876543210"
    seen_requests: list[tuple[str, str, dict | None]] = []

    class _FakeResp:
        def __init__(self, payload: dict, status: int = 200):
            self._data = json.dumps(payload).encode("utf-8")
            self.status = status
            self.headers = {}

        def read(self) -> bytes:
            return self._data

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req: urllib.request.Request, timeout: float = 10.0):
        url = req.full_url
        method = req.get_method()
        body = json.loads(req.data.decode("utf-8")) if req.data else None
        seen_requests.append((method, url, body))
        assert req.get_header("Authorization") == f"Bearer {raw_user_key}"

        # 模拟不带 /v1 返回 404、自动回退到 /v1/models 成功
        if url == "https://relay.example.com/models":
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, io.BytesIO(b"not found"))
        if url == "https://relay.example.com/v1/models":
            return _FakeResp(
                {
                    "data": [
                        {"id": "gpt-4.1-mini", "owned_by": "openai"},
                        {"id": "deepseek-chat", "owned_by": "deepseek"},
                    ]
                }
            )
        if url.endswith("/chat/completions"):
            if body and body.get("model") == "o3-reasoning" and "max_tokens" in body:
                raise urllib.error.HTTPError(
                    url,
                    400,
                    "Bad Request",
                    {},
                    io.BytesIO(b'{"error":{"message":"Use max_completion_tokens instead"}}'),
                )
            if body and body.get("model") == "missing-model":
                raise urllib.error.HTTPError(url, 404, "Not Found", {}, io.BytesIO(b"no such model"))
            return _FakeResp({"model": body["model"], "choices": [{"message": {"content": "ok"}}]})
        raise AssertionError(f"unexpected url: {url}")

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    with TestClient(app) as client:
        csrf = _login(client)

        # 1) 自动拉取远端可用模型（自动从 /models 回退 /v1/models）
        disc = client.post(
            "/api/models/discover",
            headers={"X-CSRF-Token": csrf},
            json={
                "base_url": "https://relay.example.com",
                "api_key": raw_user_key,
            },
        )
        assert disc.status_code == 200
        assert raw_user_key not in disc.text
        disc_data = disc.json()["data"]
        assert disc_data["endpoint_used"] == "https://relay.example.com/v1/models"
        assert [m["id"] for m in disc_data["models"]] == ["deepseek-chat", "gpt-4.1-mini"]

        # 2) 批量添加拉取到的模型（明文 api_key 写入隔离密钥文件，绝不入 models.json）
        batch = client.post(
            "/api/models/presets/batch",
            headers={"X-CSRF-Token": csrf},
            json={
                "base_url": "https://relay.example.com/v1",
                "api_key": raw_user_key,
                "models": [
                    {"model": "gpt-4.1-mini", "name": "GPT 4.1 Mini"},
                    {"model": "o3-reasoning", "name": "O3 Reasoning"},
                ],
            },
        )
        assert batch.status_code == 200
        assert raw_user_key not in batch.text
        assert raw_user_key not in cfg_path.read_text(encoding="utf-8")
        assert secrets_path.is_file()

        presets = batch.json()["data"]["custom_models"]
        gpt = next(p for p in presets if p["model"] == "gpt-4.1-mini")
        o3 = next(p for p in presets if p["model"] == "o3-reasoning")
        assert gpt["api_key_present"] is True
        assert gpt["key_source"] == "vault"
        assert gpt["api_key_masked"].startswith("sk-••••")
        assert gpt["api_key_env"].startswith("AF_CUSTOM_KEY_")
        assert gpt["api_key_env"] == o3["api_key_env"]
        assert resolve_api_key(gpt["api_key_env"]) == raw_user_key

        # 3) 极小探活请求：按 preset_id 测通（含 max_completion_tokens 自动兼容 & 404 失败结构）
        probe_ok = client.post(
            "/api/models/probe",
            headers={"X-CSRF-Token": csrf},
            json={"preset_id": gpt["id"]},
        )
        assert probe_ok.status_code == 200
        assert probe_ok.json()["data"]["ok"] is True
        assert probe_ok.json()["data"]["http_status"] == 200
        assert raw_user_key not in probe_ok.text

        probe_o3 = client.post(
            "/api/models/probe",
            headers={"X-CSRF-Token": csrf},
            json={"preset_id": o3["id"]},
        )
        assert probe_o3.status_code == 200
        assert probe_o3.json()["data"]["ok"] is True

        probe_fail = client.post(
            "/api/models/probe",
            headers={"X-CSRF-Token": csrf},
            json={
                "base_url": "https://relay.example.com/v1",
                "api_key": raw_user_key,
                "model": "missing-model",
            },
        )
        assert probe_fail.status_code == 200
        assert probe_fail.json()["data"]["ok"] is False
        assert probe_fail.json()["data"]["http_status"] == 404
        assert raw_user_key not in probe_fail.text

        # 4) 删除所有新增模型及初始派生模型后，列表真正消失且无引用密钥被清理
        key_env = gpt["api_key_env"]
        assert client.delete(f"/api/models/presets/{gpt['id']}", headers={"X-CSRF-Token": csrf}).status_code == 200
        # 仍有 o3 引用该密钥，不应提前删除
        assert resolve_api_key(key_env) == raw_user_key

        del_o3 = client.delete(f"/api/models/presets/{o3['id']}", headers={"X-CSRF-Token": csrf})
        assert del_o3.status_code == 200
        # 最后一个引用删除后，隔离密钥被自动清理
        assert resolve_api_key(key_env) == ""

        # 删除初始从默认 roles 派生的模型，刷新后不再幽灵重现
        remaining = del_o3.json()["data"]["custom_models"]
        if remaining:
            first_id = remaining[0]["id"]
            del_derived = client.delete(f"/api/models/presets/{first_id}", headers={"X-CSRF-Token": csrf})
            assert del_derived.status_code == 200
            assert not any(p["id"] == first_id for p in del_derived.json()["data"]["custom_models"])
            reloaded = client.get("/api/models/config").json()["data"]["custom_models"]
            assert not any(p["id"] == first_id for p in reloaded)


def test_global_bundles_and_per_project_model_routing_isolation(
    platform_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from agentforge_platform.models import Project
    from agentforge_platform.project_routing import enter_project_routing

    app, session_factory = platform_app
    cfg_path = tmp_path / "models.bundles.json"
    secrets_path = tmp_path / ".model_secrets.json"
    monkeypatch.setenv("AGENTFORGE_MODELS_CONFIG", str(cfg_path))
    monkeypatch.setenv("AGENTFORGE_MODEL_SECRETS_FILE", str(secrets_path))
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds-bundle-secret")
    monkeypatch.setenv("QWEN_API_KEY", "qwen-bundle-secret")

    with TestClient(app) as client:
        csrf = _login(client)

        # 创建两个项目用于验证项目间隔离
        p1 = client.post(
            "/api/projects",
            headers={"X-CSRF-Token": csrf},
            json={"name": "项目A", "requirement": "做一个社区活动预约管理系统，支持活动发布与报名。"},
        )
        assert p1.status_code == 201
        p1_id = p1.json()["data"]["id"]

        p2 = client.post(
            "/api/projects",
            headers={"X-CSRF-Token": csrf},
            json={"name": "项目B", "requirement": "做一个企业库存管理系统，支持商品入库与出库审批。"},
        )
        assert p2.status_code == 201
        p2_id = p2.json()["data"]["id"]

        # 1) 在总模型配置中新建一套整套搭配方案（bundle）
        bundle_resp = client.post(
            "/api/models/bundles",
            headers={"X-CSRF-Token": csrf},
            json={
                "name": "旗舰编码方案",
                "description": "Qwen 负责编码与总管",
                "roles": [
                    {
                        "role": "user_interaction",
                        "provider": "deepseek_official",
                        "model": "deepseek-chat",
                        "base_url": "https://api.deepseek.com/v1",
                        "api_key_env": "DEEPSEEK_API_KEY",
                        "enabled": True,
                        "supports_tools": True,
                    },
                    {
                        "role": "dept_coder",
                        "provider": "openai_compatible",
                        "model": "qwen3-coder-plus",
                        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                        "api_key_env": "QWEN_API_KEY",
                        "enabled": True,
                        "supports_tools": True,
                    },
                ],
            },
        )
        assert bundle_resp.status_code == 200
        bundles = bundle_resp.json()["data"]["bundles"]
        assert len(bundles) == 1
        bundle_id = bundles[0]["id"]
        assert bundles[0]["name"] == "旗舰编码方案"

        # 2) 为项目A 套用搭配方案 + 单独覆写 user_interaction（优先级：单角色覆写 > 方案 > 全局）
        put_p1 = client.put(
            f"/api/projects/{p1_id}/model-routing",
            headers={"X-CSRF-Token": csrf},
            json={
                "bundle_id": bundle_id,
                "role_overrides": [
                    {
                        "role": "user_interaction",
                        "provider": "openai_compatible",
                        "model": "qwen-max-latest",
                        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                        "api_key_env": "QWEN_API_KEY",
                        "enabled": True,
                        "supports_tools": True,
                    }
                ],
            },
        )
        assert put_p1.status_code == 200
        p1_data = put_p1.json()["data"]
        assert p1_data["bundle_id"] == bundle_id
        assert p1_data["bundle_name"] == "旗舰编码方案"
        assert p1_data["is_custom"] is True
        assert p1_data["override_count"] == 1
        eff_p1 = {r["role"]: r for r in p1_data["effective_roles"]}
        assert eff_p1["user_interaction"]["model"] == "qwen-max-latest"
        assert eff_p1["user_interaction"]["source"] == "project"
        assert eff_p1["dept_coder"]["model"] == "qwen3-coder-plus"
        assert eff_p1["dept_coder"]["source"] == "bundle"

        # 项目B 保持全局默认，不受项目A影响
        get_p2 = client.get(f"/api/projects/{p2_id}/model-routing")
        assert get_p2.status_code == 200
        assert get_p2.json()["data"]["is_custom"] is False

        # 3) 验证 ContextVar 运行时隔离：项目A上下文解析出项目A模型，退出后恢复全局
        with session_factory() as db:
            proj_a = db.get(Project, p1_id)
            proj_b = db.get(Project, p2_id)
            with enter_project_routing(proj_a):
                assert resolve_route("user_interaction").model == "qwen-max-latest"
                assert resolve_route("dept_coder").model == "qwen3-coder-plus"
            with enter_project_routing(proj_b):
                assert resolve_route("user_interaction").model != "qwen-max-latest"
                from agentforge_platform.model_gateway import load_custom_routes

                proj_b_custom = load_custom_routes()
                assert (
                    "dept_coder" not in proj_b_custom
                    or proj_b_custom["dept_coder"].model != "qwen3-coder-plus"
                )

        # 4) 拒绝在项目路由覆写中写入明文密钥
        bad_p1 = client.put(
            f"/api/projects/{p1_id}/model-routing",
            headers={"X-CSRF-Token": csrf},
            json={
                "role_overrides": [
                    {
                        "role": "user_interaction",
                        "provider": "openai_compatible",
                        "model": "gpt-4o",
                        "base_url": "https://api.openai.com/v1",
                        "api_key_env": "sk-raw-secret-123456",
                        "enabled": True,
                        "supports_tools": True,
                    }
                ],
            },
        )
        assert bad_p1.status_code == 422

        # 5) 恢复项目A为全局默认，并删除全局搭配方案
        reset_p1 = client.put(
            f"/api/projects/{p1_id}/model-routing",
            headers={"X-CSRF-Token": csrf},
            json={"bundle_id": None, "role_overrides": []},
        )
        assert reset_p1.status_code == 200
        assert reset_p1.json()["data"]["is_custom"] is False

        del_bundle = client.delete(
            f"/api/models/bundles/{bundle_id}",
            headers={"X-CSRF-Token": csrf},
        )
        assert del_bundle.status_code == 200
        assert del_bundle.json()["data"]["bundles"] == []
