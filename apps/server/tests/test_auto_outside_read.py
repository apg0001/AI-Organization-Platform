"""#133: auto 모드의 작업 폴더 밖 읽기 허용(시크릿은 계속 차단)."""

from __future__ import annotations

from pathlib import Path

import pytest

from ai_org.schemas import AgentPermissions
from ai_org.services import policy


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """임시 HOME: ~/other(일반 폴더, git 저장소 흉내), ~/.ssh·~/.ai-org(시크릿)."""
    home = tmp_path / "home"
    (home / "other").mkdir(parents=True)
    (home / "other" / "README.md").write_text("hi")
    (home / "other" / "a.txt").write_text("a")
    (home / "other" / "x.py").write_text("print(1)")
    (home / ".ssh").mkdir()
    (home / ".ssh" / "id_rsa").write_text("KEY")
    (home / ".ai-org").mkdir()
    (home / ".ai-org" / "ai-org.db").write_text("db")
    (home / "other" / "notes").symlink_to(home / ".ssh" / "id_rsa")  # 일반 이름 → 시크릿을 가리킴
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AI_ORG_HOME", raising=False)
    monkeypatch.delenv("AI_ORG_CLAUDE_HOME", raising=False)
    return home


@pytest.fixture
def roots(home: Path) -> list[Path]:
    work = home / "work"
    work.mkdir()
    return [work]


def perms(mode: str) -> AgentPermissions:
    return AgentPermissions(permission_mode=mode, allow_shell=True)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("tool", "tool_input"),
    [
        ("Read", {"file_path": "~/other/README.md"}),
        ("Grep", {"pattern": "x", "path": "~/other"}),
        ("Glob", {"pattern": "~/other/*.md"}),
        ("LS", {"path": "~/other"}),
    ],
)
def test_auto_file_read_outside_is_explicit_allow(
    roots: list[Path], home: Path, tool: str, tool_input: dict[str, str]
) -> None:
    (home / "other" / "notes").unlink()  # 디렉터리 검색이 시크릿 링크에 걸리지 않게
    for source in ("hook", "runtime"):
        verdict = policy.decide(perms("auto"), tool, tool_input, roots, source=source)  # type: ignore[arg-type]
        assert verdict.action == "allow" and verdict.explicit is True and verdict.outside is True
    for mode in ("default", "acceptEdits", "plan"):
        assert policy.decide(perms(mode), tool, tool_input, roots).action == "deny", mode


@pytest.mark.parametrize(
    ("tool", "tool_input"),
    [
        ("Read", {"file_path": "~/.ssh/id_rsa"}),
        ("Read", {"file_path": "~/.ai-org/ai-org.db"}),
        ("Read", {"file_path": "/x/.env"}),
        ("Read", {"file_path": "/x/.env.local"}),
        ("Read", {"file_path": "/x/server.PEM"}),
        ("Read", {"file_path": "/etc/shadow"}),
        ("Read", {"file_path": "/proc/1/environ"}),
        ("Read", {"file_path": "~/other/notes"}),  # 심볼릭 링크 → ~/.ssh/id_rsa
        ("Read", {"file_path": "/home/someone/.aws/credentials"}),
        ("Glob", {"pattern": "~/**"}),  # 시크릿 폴더를 포괄하는 글롭
        ("Glob", {"pattern": "~/.*"}),
        ("Glob", {"pattern": "/home/x/*/.ssh/*"}),
        ("Glob", {"pattern": "{/etc/passwd,x}"}),
        ("Grep", {"pattern": "token", "path": "~"}),
        ("Grep", {"pattern": "token", "path": "~/other"}),  # 그 아래에 시크릿 링크가 있다
    ],
)
def test_auto_secret_reads_denied(roots: list[Path], tool: str, tool_input: dict[str, str]) -> None:
    verdict = policy.decide(perms("auto"), tool, tool_input, roots)
    assert verdict.action == "deny" and verdict.outside is True, tool_input


@pytest.mark.parametrize(
    "command",
    [
        "cat ~/other/a.txt",
        "cd ~/other && git log -5",
        "git -C ~/other status",
        "find ~/other -name '*.md'",
        "ls ~/other 2>/dev/null",
        "grep -n hi ~/other/README.md | wc -l",
        "head -5 ~/other/a.txt && tail -2 ~/other/a.txt",
        "jq . ~/other/a.txt",
        "sort ~/other/a.txt | uniq -c",
        "for f in a b; do cat ~/other/a.txt; done",
        "rg hi ~/other/README.md",
        "diff ~/other/a.txt ~/other/README.md",
    ],
)
def test_auto_read_only_shell_outside_passes(roots: list[Path], home: Path, command: str) -> None:
    (home / "other" / "notes").unlink()  # 디렉터리 검사가 시크릿 링크에 걸리지 않게
    verdict = policy.decide(perms("auto"), "Bash", {"command": command}, roots)
    assert verdict.action == "allow" and verdict.explicit is False, (command, verdict.reason)
    # 셸은 단순 통과: Claude Code가 되물으면 사람에게 묻는다.
    asked = policy.decide(perms("auto"), "Bash", {"command": command}, roots, source="runtime")
    assert asked.action == "ask"
    for mode in ("default", "acceptEdits"):
        verdict = policy.decide(perms(mode), "Bash", {"command": command}, roots)
        assert verdict.action == "ask" and verdict.outside is True, (mode, command)


@pytest.mark.parametrize(
    "command",
    [
        "ls ~/.ssh",
        "cat ~/.ssh/id_rsa",
        "cat ~/other/notes",  # 심볼릭 링크 → 시크릿
        "grep -r token ~",  # 홈 전체 내용(점 폴더 포함)
        "cat ../x > /tmp/y",
        "cat ~/other/a.txt | tee ~/other/b",
        "find ~/other -fprint ~/other/out",
        "find ~/other -exec cat {} \\;",
        "rg --pre sh x ~/other",
        "sed -n 1p ~/other/a.txt",
        "python3 ~/other/x.py",
        "sort -o ~/other/b ~/other/a.txt",
        "uniq ~/other/a.txt ~/other/b",
        "git -c core.pager=x -C ~/other log",
        "git -C ~/other diff --output=x",
        "git -C ~/other branch new-branch",
        "git -C ~/other checkout x",
        "sudo cat ~/other/a.txt",
        "cat /etc/shadow",
        "cp ~/other/a.txt ./a",
    ],
)
def test_auto_unsafe_or_secret_shell_asks(roots: list[Path], command: str) -> None:
    verdict = policy.decide(perms("auto"), "Bash", {"command": command}, roots)
    assert verdict.action == "ask" and verdict.outside is True, command


def test_secret_reason_and_inside_env_unchanged(roots: list[Path]) -> None:
    verdict = policy.decide(perms("auto"), "Bash", {"command": "cat ~/.ssh/id_rsa"}, roots)
    assert "민감한 경로" in verdict.reason and "~/.ssh/id_rsa" in verdict.reason
    # 작업 폴더 안의 .env는 기존 규칙 그대로(폴더 안 읽기는 막지 않는다).
    (roots[0] / ".env").write_text("A=1")
    assert policy.decide(perms("auto"), "Read", {"file_path": ".env"}, roots).action == "allow"
    assert policy.decide(perms("default"), "Read", {"file_path": ".env"}, roots).action == "allow"


# ── 리뷰 C1·I1·I2: 기본 시크릿·환경 변수 접두·모르는 긴 옵션 ────────────────


@pytest.fixture
def repo_home(home: Path) -> Path:
    """다른 저장소(~/other)에 .git·.github·.env가 있고, 홈에 각종 점 파일이 있는 상태."""
    other = home / "other"
    (other / "notes").unlink()
    (other / ".git").mkdir()
    (other / ".git" / "config").write_text("[remote]\nurl = https://TOKEN@x")
    (other / ".github" / "workflows").mkdir(parents=True)
    (other / ".github" / "workflows" / "ci.yml").write_text("on: push")
    (other / ".env").write_text("K=1")
    (other / ".gitignore").write_text("x")
    (other / "src").mkdir()
    (other / "src" / "a.py").write_text("x = 1")
    for name in (".pgpass", ".bash_history", ".vault-token"):
        (home / name).write_text("s")
    (home / ".config" / "rclone").mkdir(parents=True)
    (home / ".config" / "rclone" / "rclone.conf").write_text("s")
    return home


@pytest.mark.parametrize(
    "path",
    [
        "~/.pgpass",
        "~/.bash_history",
        "~/.vault-token",
        "~/.config/rclone/rclone.conf",
        "~/.bashrc",
        "~/.local/share/x",
        "~/.cache/x",
        "/proc/1/task/1/environ",
        "/proc/1/cmdline",
        "/sys/kernel/x",
        "/dev/sda",
        "~/other/.git/config",
        "~/other/.env",
        "/srv/repo/.env.production",
        "/srv/putty.ppk",
        "/srv/app/zsh_history",
        "/srv/app/api_token.txt",
        "/srv/app/client_secret.json",
        "/etc/ssh/ssh_host_ed25519_key",
        "/etc/ssl/private/x",
        "/etc/sudoers.d/x",
    ],
)
def test_default_secret_paths_denied(roots: list[Path], repo_home: Path, path: str) -> None:
    verdict = policy.decide(perms("auto"), "Read", {"file_path": path}, roots)
    assert verdict.action == "deny" and verdict.outside is True, path
    command = f"cat {path}"
    assert policy.decide(perms("auto"), "Bash", {"command": command}, roots).action == "ask", command


@pytest.mark.parametrize(
    "path",
    ["~/other/.github/workflows/ci.yml", "~/other/.gitignore", "~/other/README.md", "~/other/src/a.py"],
)
def test_safe_dot_exceptions_and_normal_files_pass(roots: list[Path], repo_home: Path, path: str) -> None:
    verdict = policy.decide(perms("auto"), "Read", {"file_path": path}, roots)
    assert verdict.action == "allow" and verdict.explicit is True, path


@pytest.mark.parametrize(
    "command",
    [
        "cat ~/other/README.md",
        "cd ~/other && git log -5",
        "grep -n x ~/other/src/a.py",
        "git -C ~/other status --short",
        "ls ~/other",
        "find ~/other -name '*.py'",
        "git -C ~/other log --oneline --no-ext-diff -3",
    ],
)
def test_normal_outside_reads_still_pass(roots: list[Path], repo_home: Path, command: str) -> None:
    verdict = policy.decide(perms("auto"), "Bash", {"command": command}, roots)
    assert verdict.action == "allow", (command, verdict.reason)


@pytest.mark.parametrize(
    "command",
    [
        # 저장소 폴더 내용을 통째로 읽으면 .git·.env를 읽을 수 있다
        "grep -rn x ~/other",
        "rg x ~/other",
        "grep -r --exclude-dir=.git x ~/other",
        # I1: 앞 대입·env 래퍼
        "GIT_EXTERNAL_DIFF=./x.sh git -C ~/other diff",
        "GIT_CONFIG_GLOBAL=/tmp/c git -C ~/other log",
        "env cat ~/other/README.md",
        "f=../x",
        # I2: 모르는 긴 옵션
        "sort --compress-program=./x.sh ~/other/README.md",
        "sort --output=~/other/b ~/other/README.md",
        "sort --temporary-directory=/tmp ~/other/README.md",
        "grep --pre=x y ~/other/README.md",
        "git -C ~/other log --show-signature",
        "ls --unknown-option ~/other",
    ],
)
def test_review_bypasses_ask(roots: list[Path], repo_home: Path, command: str) -> None:
    verdict = policy.decide(perms("auto"), "Bash", {"command": command}, roots)
    assert verdict.action == "ask" and verdict.outside is True, command


def test_outside_read_matching_rule_is_not_explicit(roots: list[Path], repo_home: Path) -> None:
    rule_perms = AgentPermissions(permission_mode="auto", allow_shell=True, allow_rules=["Bash(cat:*)"])
    verdict = policy.decide(rule_perms, "Bash", {"command": "cat ~/other/README.md"}, roots)
    assert verdict.action == "allow" and verdict.explicit is False  # 폴더 밖 읽기는 단순 통과로 낮춘다
    inside = policy.decide(rule_perms, "Bash", {"command": "cat a.txt"}, roots)
    assert inside.action == "allow" and inside.explicit is True  # 폴더 안은 기존대로 명시적 허용
