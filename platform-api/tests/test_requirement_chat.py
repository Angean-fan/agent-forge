"""需求对话助手（POST /api/projects/{id}/chat）与上下文感知澄清问题单元测试。"""

from __future__ import annotations

import json

from fastapi.testclient import TestClient

from agentforge_platform.clients import Completion, Usage
from agentforge_platform.db import session_scope
from agentforge_platform.interview_generation import generate_questions
from agentforge_platform.models import Project, SpecVersion
from agentforge_platform.spec import (
    AcceptanceCase,
    BusinessRule,
    Entity,
    Field,
    Permission,
    SoftwareSpecification,
    Source,
    TechnicalProfile,
)
from agentforge_platform.spec_service import canonical_json, content_hash

ALICE = {"username": "alice", "password": "alice-secret"}


def _login(app) -> TestClient:
    client = TestClient(app)
    assert client.post("/api/auth/login", json=ALICE).status_code == 200
    return client


def _sample_spec() -> SoftwareSpecification:
    return SoftwareSpecification(
        schema_version="0.1",
        project_type="crud_web",
        goal="宠物寄养预约管理",
        actors=["ADMIN", "MEMBER"],
        entities=[
            Entity(
                name="Booking",
                source=Source.PENDING,
                fields=[Field(name="id", type="long", required=True)],
            )
        ],
        permissions=[Permission(role="ADMIN", actions=["create", "read"], source=Source.PENDING)],
        business_rules=[
            BusinessRule(id="BR01", text="同一笼位同一天不能重复预约", source=Source.PENDING)
        ],
        acceptance_cases=[
            AcceptanceCase(id="AC01", scenario="满位预约", expected="提示已满", source=Source.PENDING)
        ],
        technical_profile=TechnicalProfile(
            profile_id="demo-ts-mp", profile_version="0.3", template_version="demo-0.2"
        ),
    )


def _install_fake_llm(monkeypatch, responses: list[str]) -> list[dict]:
    calls: list[dict] = []
    idx = {"i": 0}

    def fake_complete(self, **kwargs):
        calls.append(kwargs)
        content = responses[min(idx["i"], len(responses) - 1)]
        idx["i"] += 1
        return Completion(content, "deepseek-flash", "rid", Usage(20, 10), "stop")

    monkeypatch.setattr("agentforge_platform.clients.DeepSeekClient.complete", fake_complete)
    return calls


def test_chat_question_replies_without_polluting_business_rules(platform_app, monkeypatch) -> None:
    app, factory = platform_app
    spec = _sample_spec()
    body = canonical_json(spec)
    with session_scope(factory) as db:
        project = Project(owner_id=1, name="宠物寄养小店", requirement_text="我想做一个宠物寄养预约的小网站")
        db.add(project)
        db.flush()
        db.add(
            SpecVersion(
                project_id=project.id,
                version=1,
                body_json=body,
                hash=content_hash(spec),
                summary="宠物寄养预约系统",
            )
        )
        db.flush()
        project_id = project.id

    _install_fake_llm(
        monkeypatch,
        [
            json.dumps(
                {
                    "reply": "支持免登录预约！如果您希望顾客只填手机号和宠物名字就能预约，我可以帮您加上这条要求。",
                    "should_update_requirement": False,
                    "appended_requirement_note": None,
                    "added_business_rules": [],
                    "added_exclusions": [],
                    "suggested_next_action": "continue_chat",
                },
                ensure_ascii=False,
            )
        ],
    )

    client = _login(app)
    res = client.post(
        f"/api/projects/{project_id}/chat",
        json={"message": "请问顾客必须注册登录才能预约吗？", "history": []},
        headers={"X-CSRF-Token": client.cookies.get("af_csrf")},
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert "免登录预约" in data["reply"]
    assert data["updated"] is False
    # 提问不得被机械塞进业务规则
    assert len(data["spec"]["spec"]["business_rules"]) == 1


def test_chat_requirement_update_persists_requirement_and_draft_rule(
    platform_app, monkeypatch
) -> None:
    app, factory = platform_app
    spec = _sample_spec()
    body = canonical_json(spec)
    with session_scope(factory) as db:
        project = Project(owner_id=1, name="宠物寄养小店", requirement_text="我想做一个宠物寄养预约的小网站")
        db.add(project)
        db.flush()
        db.add(
            SpecVersion(
                project_id=project.id,
                version=1,
                body_json=body,
                hash=content_hash(spec),
                summary="宠物寄养预约系统",
            )
        )
        db.flush()
        project_id = project.id

    _install_fake_llm(
        monkeypatch,
        [
            json.dumps(
                {
                    "reply": "好的，已经记录下来：猫笼和狗笼将分开设置并按不同价格计费。",
                    "should_update_requirement": True,
                    "appended_requirement_note": "区分猫笼和狗笼，价格分开计算",
                    "added_business_rules": ["猫笼和狗笼分别配置并按各自单价计费"],
                    "added_exclusions": [],
                    "suggested_next_action": "continue_chat",
                },
                ensure_ascii=False,
            )
        ],
    )

    client = _login(app)
    res = client.post(
        f"/api/projects/{project_id}/chat",
        json={"message": "另外希望能区分猫和狗的笼位，价格不一样"},
        headers={"X-CSRF-Token": client.cookies.get("af_csrf")},
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["updated"] is True
    assert "区分猫笼和狗笼" in data["requirement"]
    rules = data["spec"]["spec"]["business_rules"]
    assert len(rules) == 2
    assert rules[1]["source"] == "user_explicit"
    assert "猫笼和狗笼" in rules[1]["text"]


def test_interview_generation_includes_project_context_in_prompt(platform_app) -> None:
    _, factory = platform_app
    captured: list[str] = []

    class CaptureClient:
        def complete(self, *, model, prompt, **_kwargs):
            captured.append(prompt)
            return Completion(
                json.dumps(
                    {
                        "unresolved_fields": [],
                        "questions": [
                            {
                                "question_id": "q1",
                                "type": "single_choice",
                                "prompt": "宠物寄养预约是否区分猫笼和狗笼？",
                                "options": ["需要区分", "统一笼位"],
                                "allow_custom": True,
                                "required": True,
                                "affects": ["entities"],
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                model,
                "rid",
                Usage(10, 5),
                "stop",
            )

    with session_scope(factory) as db:
        project = Project(
            owner_id=1,
            name="宠物寄养小店",
            requirement_text="开宠物店做寄养预约，顾客选日期和笼位，店主后台接单",
        )
        db.add(project)
        db.flush()
        draft = SpecVersion(
            project_id=project.id,
            version=1,
            body_json="{}",
            hash="x",
            summary="宠物寄养预约网站",
            questions_json=json.dumps(["顾客是否需要登录？"], ensure_ascii=False),
        )
        db.add(draft)
        db.flush()
        result = generate_questions(
            db,
            project,
            draft,
            missing_fields=["entities"],
            decisions=[],
            client=CaptureClient(),
        )

    assert len(result.questions) == 1
    assert captured
    assert "宠物寄养小店" in captured[0]
    assert "顾客选日期和笼位" in captured[0]
    assert "顾客是否需要登录" in captured[0]


def test_get_spec_falls_back_to_active_confirmed_when_latest_is_empty_placeholder(
    platform_app,
) -> None:
    from datetime import UTC, datetime

    from agentforge_platform.requirement_extraction import _empty_spec

    app, factory = platform_app
    confirmed = _sample_spec()
    empty = _empty_spec()
    with session_scope(factory) as db:
        project = Project(owner_id=1, name="民宿预订系统", requirement_text="民宿预订系统需求原文至少二十字")
        db.add(project)
        db.flush()
        v1 = SpecVersion(
            project_id=project.id,
            version=1,
            draft_revision=1,
            body_json=canonical_json(confirmed),
            hash=content_hash(confirmed),
            confirmed_at=datetime.now(UTC).replace(tzinfo=None),
        )
        db.add(v1)
        db.flush()
        project.active_spec_id = v1.id
        v2 = SpecVersion(
            project_id=project.id,
            version=2,
            draft_revision=1,
            body_json=canonical_json(empty),
            hash=content_hash(empty),
            confirmed_at=None,
        )
        db.add(v2)
        db.flush()
        project_id = project.id

    client = _login(app)
    res = client.get(f"/api/projects/{project_id}/spec")
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["version"] == 1
    assert data["confirmed"] is True
    assert len(data["spec"]["entities"]) == 1
    assert data["spec"]["goal"] == "宠物寄养预约管理"
