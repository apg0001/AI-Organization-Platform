"""#123: 프로젝트 git 그래프(읽기 전용) API."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_org.services import git_graph

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git이 없습니다")

EMAIL = "secret-person@example.com"


def git(repo: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "테스터",
        "GIT_AUTHOR_EMAIL": EMAIL,
        "GIT_COMMITTER_NAME": "테스터",
        "GIT_COMMITTER_EMAIL": EMAIL,
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    out = subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, env=env)
    return out.stdout.strip()


def commit(repo: Path, name: str, subject: str) -> str:
    (repo / name).write_text(subject)
    git(repo, "add", name)
    git(repo, "commit", "-q", "-m", subject)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """develop ← feature 병합 뒤 feature에 커밋 2개가 더 있는 저장소. 현재 브랜치는 feature."""
    root = tmp_path / "code" / "proj"
    root.mkdir(parents=True)
    (root / "package.json").write_text("{}")
    git(root, "init", "-q", "-b", "develop")
    commit(root, "a.txt", "첫 커밋")
    git(root, "checkout", "-q", "-b", "feature")
    commit(root, "b.txt", "기능 1")
    git(root, "checkout", "-q", "develop")
    commit(root, "c.txt", "develop 수정")
    git(root, "merge", "-q", "--no-ff", "-m", "기능 병합", "feature")
    git(root, "tag", "v1.0")
    git(root, "checkout", "-q", "feature")
    commit(root, "d.txt", "기능 2")
    commit(root, "e.txt", "x" * 300)
    git(root, "branch", "main", "develop~1")
    return root


def register(client: TestClient, root: Path) -> dict[str, Any]:
    client.post("/api/v1/project-roots", json={"path": str(root.parent)})
    res = client.post("/api/v1/projects", json={"path": str(root)})
    assert res.status_code == 201, res.text
    project: dict[str, Any] = res.json()
    return project


def graph(client: TestClient, project: dict[str, Any], **params: Any) -> Any:
    return client.get(f"/api/v1/projects/{project['id']}/git/graph", params=params)


def test_graph_commits_parents_refs_and_base(client: TestClient, repo: Path) -> None:
    project = register(client, repo)
    res = graph(client, project)
    assert res.status_code == 200
    body = res.json()
    assert body["available"] is True and body["branch"] == "feature"
    assert body["head"] == git(repo, "rev-parse", "HEAD")
    # 자동 기준: origin/HEAD 없음 → develop(현재 브랜치가 아님)
    assert body["base"] == {"name": "develop", "ahead": 2, "behind": 2}
    subjects = [c["subject"] for c in body["commits"]]
    assert subjects[0] == "x" * 200  # 200자로 자름
    assert set(subjects) == {"x" * 200, "기능 2", "기능 병합", "develop 수정", "기능 1", "첫 커밋"}
    by_subject = {c["subject"]: c for c in body["commits"]}
    merge = by_subject["기능 병합"]
    assert len(merge["parents"]) == 2 and "develop" in merge["refs"] and "v1.0" in merge["refs"]
    assert "feature" in body["commits"][0]["refs"]
    assert by_subject["첫 커밋"]["parents"] == []
    first = body["commits"][0]
    assert first["short"] == first["sha"][:7] and first["author_name"] == "테스터" and first["committed_at"]
    assert set(first) == {"sha", "short", "parents", "subject", "author_name", "committed_at", "refs"}
    # 위상 순서: 자식이 부모보다 먼저 나온다.
    order = {c["sha"]: i for i, c in enumerate(body["commits"])}
    for c in body["commits"]:
        for parent in c["parents"]:
            assert order[parent] > order[c["sha"]]
    assert EMAIL not in json.dumps(body) and body["truncated"] is False


def test_base_selection_and_validation(client: TestClient, repo: Path) -> None:
    project = register(client, repo)
    body = graph(client, project, base="main").json()
    # main = develop~1(= "develop 수정"): feature에 없는 그 커밋 1개가 뒤짐, 기능 1·2·x가 앞섬.
    assert body["base"] == {"name": "main", "ahead": 3, "behind": 1}
    # origin/HEAD가 있으면 그것이 먼저다.
    git(repo, "update-ref", "refs/remotes/origin/main", "main")
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    assert graph(client, project).json()["base"]["name"] == "main"
    assert graph(client, project, base="origin/main").json()["base"]["name"] == "origin/main"
    # develop 브랜치에 있으면 자기 자신은 건너뛴다.
    git(repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
    git(repo, "checkout", "-q", "develop")
    assert graph(client, project).json()["base"]["name"] == "main"
    for bad in ("--output=x", "../x", "-n", "a b", "main..feature", "HEAD@{1}", "main~1", "nope", "x;ls"):
        res = graph(client, project, base=bad)
        assert res.status_code == 422, bad


def test_limit_and_truncation(client: TestClient, repo: Path) -> None:
    project = register(client, repo)
    body = graph(client, project, limit=2).json()
    assert len(body["commits"]) == 2 and body["truncated"] is True
    assert graph(client, project, limit=0).status_code == 422
    assert git_graph.MAX_LIMIT == 100
    body = graph(client, project, limit=1000).json()  # 상한 100으로 자른다
    assert len(body["commits"]) == 6 and body["truncated"] is False


def test_not_repo_empty_repo_and_missing(client: TestClient, tmp_path: Path) -> None:
    plain = tmp_path / "code" / "plain"
    plain.mkdir(parents=True)
    (plain / "package.json").write_text("{}")
    project = register(client, plain)
    assert graph(client, project).json() == {"available": False, "reason": "git 저장소가 아닙니다."}
    empty = tmp_path / "code" / "empty"
    empty.mkdir()
    (empty / "package.json").write_text("{}")
    git(empty, "init", "-q", "-b", "main")
    project = register(client, empty)
    body = graph(client, project).json()
    assert body == {
        "available": True,
        "branch": "main",
        "head": None,
        "base": None,
        "commits": [],
        "truncated": False,
    }
    assert graph(client, project, base="--output=x").status_code == 422
    assert client.get("/api/v1/projects/nope/git/graph").status_code == 404


def test_git_unavailable_is_503(client: TestClient, repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    project = register(client, repo)
    monkeypatch.setattr(git_graph, "GIT_ENV", {**git_graph.GIT_ENV, "PATH": "/nonexistent"})
    res = graph(client, project)
    assert res.status_code == 503 and "git" in res.json()["detail"]
