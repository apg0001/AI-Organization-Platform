from __future__ import annotations

from pathlib import Path

import pytest

from ai_org.runtime.activity import classify, is_test_command
from ai_org.schemas import AgentPermissions
from ai_org.services import policy

ROOT = [Path("/work/app")]


def test_default_permissions_are_conservative() -> None:
    perms = AgentPermissions()
    assert "Bash" in policy.disallowed_tools(perms)
    assert policy.decide(perms, "Bash", {"command": "ls"}, ROOT).action == "deny"
    assert policy.decide(perms, "Read", {"file_path": "/work/app/a.py"}, ROOT).action == "allow"
    assert policy.decide(perms, "Read", {"file_path": "/home/u/.ssh/id_rsa"}, ROOT).action == "deny"
    assert policy.decide(perms, "Write", {"file_path": "../../etc/x"}, ROOT).action == "deny"
    assert policy.decide(perms, "Write", {"file_path": "src/x.py"}, ROOT).action == "ask"


def test_shell_requires_approval_even_for_read_only_commands() -> None:
    perms = AgentPermissions(allow_shell=True, require_approval=["shell"])
    assert policy.decide(perms, "Bash", {"command": "echo hi"}, ROOT).action == "ask"


def test_delete_detection() -> None:
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.decide(perms, "Bash", {"command": "rm -rf build"}, ROOT).action == "deny"
    perms = AgentPermissions(allow_shell=True, allow_file_delete=True, require_approval=["file_delete"])
    assert policy.decide(perms, "Bash", {"command": "cd x && rm a"}, ROOT).action == "ask"
    assert policy.decide(perms, "Bash", {"command": "git clean -fd"}, ROOT).group == "file_delete"


def test_delegate_and_mcp() -> None:
    assert policy.decide(AgentPermissions(), "Agent", {}, ROOT).action == "deny"
    assert (
        policy.decide(AgentPermissions(can_delegate=True, require_approval=[]), "Agent", {}, ROOT).action
        == "allow"
    )
    assert policy.decide(AgentPermissions(), "mcp__github__create_issue", {}, ROOT).action == "ask"


def test_activity_classification() -> None:
    assert classify("Read", {}) == "reading"
    assert classify("Edit", {}) == "coding"
    assert classify("WebSearch", {}) == "browsing"
    assert classify("TodoWrite", {}) == "planning"
    assert classify("Bash", {"command": "cd apps/web && npm test"}) == "testing"
    assert classify("Bash", {"command": "ls -la"}) == "unknown"
    assert is_test_command("uv run pytest -q")
    assert is_test_command("python -m pytest tests")
    assert is_test_command("CI=1 npx vitest run")
    assert not is_test_command("npm install")


def test_shell_paths_outside_scope_require_approval() -> None:
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.decide(perms, "Bash", {"command": "npm test"}, ROOT).action == "allow"
    assert policy.decide(perms, "Bash", {"command": "ls src && cat ./README.md"}, ROOT).action == "allow"
    assert (
        policy.decide(perms, "Bash", {"command": "/usr/bin/python3 -m pytest /work/app/tests"}, ROOT).action
        == "allow"
    )
    assert policy.decide(perms, "Bash", {"command": "echo hi > /dev/null 2>&1"}, ROOT).action == "allow"
    for cmd in (
        "cat ~/.ssh/id_rsa",
        "cp out.txt /etc/hosts",
        "echo x >/tmp/leak",
        "cd .. && ls",
        "tar czf x.tgz ../../secret",
        "curl --output=/home/u/x http://e",
        "FOO=1 grep -r token /home",
    ):
        verdict = policy.decide(perms, "Bash", {"command": cmd}, ROOT)
        assert verdict.action == "ask", cmd
        assert "작업 폴더 밖" in verdict.reason


def test_shell_disabled_still_denied_before_path_check() -> None:
    assert policy.decide(AgentPermissions(), "Bash", {"command": "cat /etc/passwd"}, ROOT).action == "deny"


def test_delete_outside_scope_asks_even_when_delete_allowed() -> None:
    perms = AgentPermissions(allow_shell=True, allow_file_delete=True, require_approval=[])
    assert policy.decide(perms, "Bash", {"command": "rm -rf build"}, ROOT).action == "allow"
    assert policy.decide(perms, "Bash", {"command": "rm -rf ~/Documents"}, ROOT).action == "ask"


def test_shell_path_false_positives_from_dogfooding(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    (root / "apps" / "server").mkdir(parents=True)
    (root / "docs").mkdir()
    roots = [root]
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    # 검색어는 경로가 아니다.
    assert policy.decide(perms, "Bash", {"command": 'grep -rn "/status" docs'}, roots).action == "allow"
    assert policy.decide(perms, "Bash", {"command": "git grep -n /status"}, roots).action == "allow"
    # 같은 명령 안의 cd를 따라 상대 경로 기준을 바꾼다.
    assert (
        policy.decide(
            perms, "Bash", {"command": "cd apps/server && grep -rln status ../../docs"}, roots
        ).action
        == "allow"
    )
    # 그래도 범위 밖은 승인 요청.
    assert (
        policy.decide(perms, "Bash", {"command": "cd apps/server && cat ../../../secret"}, roots).action
        == "ask"
    )
    assert policy.decide(perms, "Bash", {"command": "cd /etc && cat hostname"}, roots).action == "ask"
    assert (
        policy.decide(perms, "Bash", {"command": "grep x /home"}, roots).action == "ask"
    )  # 실제로 있는 경로


# ── #94: 슬래시만으로 된 인자(`//`) 오탐, 사유 중복 ─────────────────────────


@pytest.mark.parametrize(
    "command",
    [
        'grep -rn "//" src',
        "grep -n '//' a.ts",
        'rg "//"',
        "rg '//\\s*TODO' src",
        'grep -E "^//" a.ts',
        "sed 's#//#/#' a.txt",
        "echo ///",
    ],
)
def test_slash_only_arguments_are_not_paths(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    (root / "a.ts").write_text("// x")
    (root / "a.txt").write_text("a//b")
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.outside_paths(command, [root]) == [], command
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "allow" and verdict.outside is False, command


@pytest.mark.parametrize(
    ("command", "escaped"),
    [
        ("ls /", ["/"]),
        ("find / -name x", ["/"]),
        ("cat //etc/passwd", ["//etc/passwd"]),
        ("cat /etc/passwd", ["/etc/passwd"]),
        ("ls ~", ["~"]),
    ],
)
def test_root_and_absolute_paths_still_ask(tmp_path: Path, command: str, escaped: list[str]) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.outside_paths(command, [root]) == escaped
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "ask" and verdict.outside is True


def test_outside_reason_is_deduplicated_and_quoted(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    command = "cat /etc/passwd /etc/passwd /etc/hosts"
    assert policy.outside_paths(command, [root]) == ["/etc/passwd", "/etc/hosts"]
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.reason == "작업 폴더 밖 경로를 참조합니다: '/etc/passwd', '/etc/hosts'"


def test_slash_search_always_rule_is_exact(tmp_path: Path) -> None:
    from ai_org.services import rules

    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    rule, reason = rules.suggest("Bash", {"command": 'grep -rn "//" src'}, [root], group="shell")
    assert rule == 'Bash(grep -rn "//" src)' and reason == ""  # 명령 전체 일치(따옴표 그대로)
    # 규칙은 같은 명령만 열고, 같은 접두의 폴더 밖 검색은 여전히 묻는다.
    perms = AgentPermissions(allow_shell=True, allow_rules=[rule], require_approval=["shell"])
    assert policy.decide(perms, "Bash", {"command": 'grep -rn "//" src'}, [root]).explicit is True
    assert policy.decide(perms, "Bash", {"command": 'grep -rn "//" /etc'}, [root]).action == "ask"
    assert policy.decide(perms, "Bash", {"command": 'grep -rn "//" lib'}, [root]).action == "ask"


# ── #105: 따옴표 안 인자를 글롭·확장 경로로 오탐 ────────────────────────────


@pytest.mark.parametrize(
    "command",
    [
        "jq -r '.[].name' a.json",
        'jq ".[] | .id" a.json',
        "for r in a b; do gh api x | jq -r '.[].name'; done",
        "for r in a b; do echo \"=== $r\"; gh api repos/x/y | jq -r '.[].name'; done",
        "echo '*'",
        "echo '.?'",
        'grep -n "\\[x\\]" a.txt',
        "ls \\.\\?",
        "echo '{..,x}'",
        'echo ".{.,}"',
    ],
)
def test_quoted_glob_and_brace_are_not_expansion(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    (root / "a.json").write_text("[]")
    (root / "a.txt").write_text("x")
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.outside_paths(command, [root]) == [], command
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "allow" and verdict.outside is False, command


@pytest.mark.parametrize(
    "command",
    [
        "ls .?/.?",
        "cat .{.,}/.{.,}/x",
        'cat "a"/.?',
        "cat .*/x",
        "cat '/etc/passwd'",
        'cat "/etc/passwd"',
        "cat ../x",
        "cat '../x'",
        "ls ~",
        "cd /etc && cat passwd",
        "cat 'unterminated .?",
        'jq ".[]" a.json; cat /etc/passwd',
    ],
)
def test_unquoted_expansion_and_real_paths_still_ask(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.outside_paths(command, [root]), command
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "ask" and verdict.outside is True, command


def test_variable_expansion_keeps_existing_behaviour(tmp_path: Path) -> None:
    """변수 확장은 정적으로 알 수 없다(기존 한계): 폴더 밖으로 잡지 않지만 허용 규칙으로도 열리지 않는다."""
    root = tmp_path / "repo"
    root.mkdir()
    command = 'cat "$HOME/.ssh/id_rsa"'
    assert policy.outside_paths(command, [root]) == []
    asks = AgentPermissions(allow_shell=True, require_approval=["shell"], allow_rules=["Bash(cat:*)"])
    verdict = policy.decide(asks, "Bash", {"command": command}, [root])
    assert verdict.action == "ask" and verdict.explicit is False  # `$`가 있어 규칙 불일치 → 셸 승인


def test_shell_segments_quote_marks() -> None:
    assert policy.shell_segments("jq -r '.[].name' a.json") == [
        [("jq", "uu"), ("-r", "uu"), (".[].name", "qqqqqqqq"), ("a.json", "uuuuuu")]
    ]
    assert policy.shell_segments('jq ".[] | .id" x | wc') == [
        [("jq", "uu"), (".[] | .id", "d" * 9), ("x", "u")],
        [("wc", "uu")],
    ]
    assert policy.shell_segments('a\\*b "x\\"y" # 주석') == [[("a*b", "uqu"), ('x"y', "dqd")]]
    assert policy.shell_segments("echo ''") == [[("echo", "uuuu"), ("", "")]]


# ── #105 H1: 큰따옴표 안 치환·sh -c 문자열·변수 경로 ────────────────────────


@pytest.mark.parametrize(
    "command",
    [
        'ls "$(cd ..; pwd)"',
        'cat "$(echo ..)/x"',
        "bash -c 'cat .?/.?/x'",
        "bash -c 'cat /etc/passwd'",
        "cat $HOME/.ssh/id_rsa",
        "cat $'..'/x",
        "cat `echo ..`/x",
        'cat "$(pwd)/../x"',
        'sh -c "ls {..,.}/"',
        "env bash -c 'cat ../x'",
        "/bin/sh -c 'cat /etc/passwd'",
        "sudo -u root bash -lc 'cat x'",
        'eval "cat ../x"',
        "find . -exec cat /etc/passwd \\;",
        "xargs cat < list.txt",
        'cat "$HOME"/x',
        "cat ${HOME}/x",
        "cat $F",
        "cd $DIR && ls",
        "$CMD x",
        "diff <(cat a) b",
        'for f in a b; do cat "$f"; done',
        "su -c 'cat x' root",
        "ssh host cat x",
        # 감수하는 오탐: 변수가 `/`와 함께 쓰이면 API 경로여도 묻는다(파일 경로와 구분할 수 없음).
        "for r in a b; do gh api repos/x/$r | jq -r '.[].name'; done",
    ],
)
def test_unresolvable_commands_ask(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    for mode in ("default", "auto"):
        perms = AgentPermissions(
            permission_mode=mode, allow_shell=True, require_approval=[], allow_rules=["Bash(cat:*)"]
        )
        verdict = policy.decide(perms, "Bash", {"command": command}, [root])
        assert verdict.action == "ask" and verdict.outside is True, (mode, command)
        assert "확인이 필요합니다" in verdict.reason or "작업 폴더 밖" in verdict.reason


@pytest.mark.parametrize(
    "command",
    [
        "jq -r '.[].name' a.json",
        'grep -rn "//" src',
        'echo "$PATH"',
        "echo $r",
        'for r in a b; do echo "=== $r"; done',
        "git log --format='%H %s'",
        "npm test",
        "printf '%s\\n' \"*\"",
        "echo '$(not run)' '`x`'",
        "git commit -m 'fix $(x)'",
        "make build --jobs=$N",
        "find . -name '*.py'",
        "bash scripts/check.sh",
    ],
)
def test_resolvable_commands_do_not_ask(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    (root / "a.json").write_text("[]")
    (root / "scripts").mkdir()
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    assert policy.unresolvable_reason(command) is None, command
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "allow" and verdict.outside is False, command


@pytest.mark.parametrize(
    "command",
    [
        # N1: ANSI-C·로캘 따옴표
        "cd $'..' && cat secret.txt",
        "ls $'\\x2e\\x2e'",
        'cat $"../x"',
        # N2: 래퍼 옵션을 건너뛰다 놓치던 형태
        "env -i sh -c 'cat ../x'",
        "env -S \"sh -c 'cat ../x'\"",
        "env -u HOME bash -c 'cat x'",
        "nice -n 5 xargs cat",
        "timeout 5 eval ls",
        # N3: 표준 입력으로 셸에 코드 전달, 변수 리다이렉션, 대입 값
        "bash <<< 'cat ../x'",
        "bash < script.sh",
        "bash<script.sh",
        "sh",
        "cat x.sh | sh",
        "bash -s",
        "bash <<EOF\ncat ../x\nEOF",
        'echo x > "$f"',
        "echo x >> $f",
        "cat < $f",
        'echo x >"$f"',
        "f=../x",
        "f=../x cat a",
        "f=$HOME/x; cat a",
        # 인터프리터 인라인 코드
        "python -c 'open(\"../x\").read()'",
        "python3 -Bc 'print(1)'",
        "node -e 'require(\"fs\")'",
        "node -p 1",
        "node --eval 1",
        "perl -e 'print'",
        "perl -ne 'print' a",
        "ruby -e 'puts 1'",
        "php -r 'echo 1;'",
        "lua -e 'print(1)'",
        "deno eval 'Deno.readTextFile(\"../x\")'",
        "python3 - < x.py",
        "node",
        # `~-`·`~+`·없는 사용자
        "cat ~-/x",
        "cat ~+/x",
        "cat ~nouser-xyz/x",
        "cd ~- && cat x",
    ],
)
def test_rereview_inputs_ask(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    for mode in ("default", "auto"):
        perms = AgentPermissions(
            permission_mode=mode, allow_shell=True, require_approval=[], allow_rules=["Bash(cat:*)"]
        )
        verdict = policy.decide(perms, "Bash", {"command": command}, [root])
        assert verdict.action == "ask" and verdict.outside is True, (mode, command)


@pytest.mark.parametrize(
    "command",
    [
        "jq -r '.[].name' a.json",
        'grep -rn "//" src',
        'echo "$PATH"',
        "npm test",
        "python script.py",
        "python -m pytest -q",
        "python3 --version",
        "node build.js",
        "node --check build.js",
        "env FOO=1 npm test",
        "env -i FOO=1 npm test",
        "bash scripts/dev.sh",
        "bash --version",
        "git log --format='%H'",
        'grep -rn "eval" src',
        "cat <<EOF\nhello\nEOF",
        "f=x.txt",
    ],
)
def test_rereview_normal_commands_do_not_ask(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    (root / "scripts").mkdir()
    (root / "a.json").write_text("[]")
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "allow" and verdict.outside is False, (command, verdict.reason)


@pytest.mark.parametrize(
    "command",
    [
        "'sh' -c 'cat ../x'",
        "env -i \"bash\" -c 'cat x'",
        "s\\h -c 'cat x'",
        '"python3" -c "open(\'/etc/passwd\')"',
        'ls | "xargs" cat',
        "\"env\" -i sh -c 'cat ../x'",
        "'/bin/sh' -c 'x'",
        "\"env\" -i 'sh' -c 'x'",
        "'node' -e 1",
        "'bash' < script.sh",
    ],
)
def test_quoted_command_name_still_checked(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(permission_mode="auto", allow_shell=True, require_approval=[])
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "ask" and verdict.outside is True, command


@pytest.mark.parametrize("command", ['grep "eval" src', 'echo "sh -c x"', "echo 'xargs' 'bash -c x'"])
def test_quoted_arguments_stay_data(tmp_path: Path, command: str) -> None:
    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    perms = AgentPermissions(allow_shell=True, require_approval=[])
    verdict = policy.decide(perms, "Bash", {"command": command}, [root])
    assert verdict.action == "allow" and verdict.outside is False, (command, verdict.reason)


def test_file_tool_unknown_user_home_is_outside(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(allow_rules=["Read(**)"])
    for tool_input in ({"file_path": "~nouser-xyz/x"}, {"pattern": "~nouser-xyz/*"}):
        verdict = policy.decide(perms, "Read" if "file_path" in tool_input else "Glob", tool_input, [root])
        assert verdict.action == "deny" and verdict.outside is True


def test_unresolvable_never_becomes_always_rule(tmp_path: Path) -> None:
    from ai_org.services import rules

    root = tmp_path / "repo"
    root.mkdir()
    perms = AgentPermissions(allow_shell=True, require_approval=["shell"])
    verdict = policy.decide(perms, "Bash", {"command": "cat $HOME/x"}, [root])
    assert verdict.outside is True
    rule, reason = rules.suggest(
        "Bash", {"command": "cat $HOME/x"}, [root], group=verdict.group, outside=verdict.outside
    )
    assert rule is None and reason
