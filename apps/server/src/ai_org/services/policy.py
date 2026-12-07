"""에이전트 권한 정책 → 런타임 설정·도구 결정.

원칙: 이 정책은 모든 도구 호출에 대해 PreToolUse 훅에서 먼저 평가된다(runtime/claude_code.py).
- deny: 즉시 거부. ask: 사용자 승인을 기다림. allow: 통과.
  allow는 둘로 나뉜다 — 명시적 허용(허용 리스트 일치)과 단순 통과(우리 정책이 막지 않음).
- 판단 순서(decide): ① 꺼 둔 도구 차단 ② 작업 폴더 밖 경로(파일 도구는 거부, 셸은 승인)
  ③ 허용 리스트 일치면 허용
  ④ (auto 모드가 아니면) require_approval 묶음은 승인 ⑤ 나머지는 통과.
  ①②는 허용 리스트·auto 모드보다 먼저라서 어떤 설정으로도 건너뛸 수 없다.
- 금지 도구 묶음은 disallowed_tools로도 아예 막는다(deny 규칙은 어떤 모드에서도 우선).
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from ai_org.schemas import AgentPermissions
from ai_org.services import rules, sensitive

SHELL_TOOLS = ("Bash", "BashOutput", "KillShell", "KillBash", "Monitor")
WRITE_TOOLS = ("Edit", "MultiEdit", "Write", "NotebookEdit")
NETWORK_TOOLS = ("WebFetch", "WebSearch")
PATH_KEYS = ("file_path", "notebook_path", "path")
DELETE_PATTERN = rules.DELETE_PATTERN

SAFE_DEVICES = {
    "/dev/null",
    "/dev/stdin",
    "/dev/stdout",
    "/dev/stderr",
    "/dev/tty",
    "/dev/zero",
    "/dev/urandom",
}
REDIRECT = re.compile(r"^(?:\d?>>?|<|&>)")


def _is_path_like(arg: str) -> bool:
    """경로 인자로 볼지.

    `/status` 같은 한 단계짜리 절대 문자열은 실제로 있을 때만 경로로 본다(검색어 오탐 방지).
    슬래시 2개 이상으로만 된 인자(`//`, `///`)는 경로로 보지 않는다(#94). 루트를 가리키려고 `//`를 쓰는
    일은 사실상 없고, 주석 기호 검색(`grep -rn "//" src`)·구분자로 흔하다. 단일 `/`는 루트로 본다
    (`ls /`, `find / -name x`는 승인). `//etc/passwd`처럼 뒤에 이름이 붙으면 실제로 `/etc/passwd`이므로
    아래 판정대로 경로다.
    """
    if arg.startswith("~") or arg == ".." or arg.startswith("../") or "/../" in arg:
        return True
    if len(arg) >= 2 and arg.strip("/") == "":
        return False
    if arg.startswith("/"):
        parts = [p for p in arg.split("/") if p]
        return len(parts) >= 2 or Path(arg).exists()
    return False


# 셸 단어: (값, 확장 표시). 표시는 값과 길이가 같다.
# "u": 따옴표 밖(글롭·중괄호·변수·치환 모두 확장될 수 있음)
# "d": 큰따옴표 안(글롭·중괄호는 확장 안 됨, `$`·백틱은 bash처럼 확장됨)
# "q": 작은따옴표 안이거나 이스케이프된 글자(완전히 글자 그대로)
Word = tuple[str, str]
OPERATORS = ("&&", "||", ";", "|", "&", "(", ")", "\n")


def shell_segments(command: str) -> list[list[Word]]:
    """셸 명령을 연결 기호(`&&` `||` `;` `|` `&` `(` `)` 줄바꿈)로 나눈 조각별 단어 목록(#105).

    shlex.split은 따옴표를 지워 `'.[].name'`(jq 필터)과 `.?`(글롭)을 구분하지 못한다. 그래서 POSIX 셸의
    따옴표 규칙만 따라, 글자마다 따옴표 밖인지 기록하는 작은 토크나이저를 쓴다.
    - 작은따옴표 안은 모두 글자 그대로. 큰따옴표 안은 `\\` 다음의 `$` `` ` `` `"` `\\`만 이스케이프.
    - 따옴표 밖 `\\x`는 x를 글자 그대로(확장 안 함). 단어 첫머리의 `#`부터 줄 끝까지는 주석.
    - 연결 기호는 따옴표 밖에서만 나눈다(`jq ".[] | .id"`의 `|`는 나누지 않는다).
    - 따옴표가 닫히지 않으면 그 따옴표 안 글자를 따옴표 밖으로 본다(확장 가능 쪽 = 더 묻는 쪽).
    변수·명령 치환(`$`, `` ` ``)은 해석하지 않고 글자로 둔다(기존 shlex 방식과 같다).
    """
    segments: list[list[Word]] = [[]]
    value: list[str] = []
    mask: list[str] = []
    started = False  # 빈 따옴표("")도 단어로 친다

    def flush() -> None:
        nonlocal started
        if started:
            segments[-1].append(("".join(value), "".join(mask)))
        value.clear()
        mask.clear()
        started = False

    i, n = 0, len(command)
    while i < n:
        ch = command[i]
        op = next((o for o in OPERATORS if command.startswith(o, i)), None)
        if op is not None:
            flush()
            if segments[-1]:
                segments.append([])
            i += len(op)
        elif ch in " \t\r":
            flush()
            i += 1
        elif ch == "#" and not started:
            while i < n and command[i] != "\n":
                i += 1
        elif ch == "\\":
            started = True
            if i + 1 < n and command[i + 1] != "\n":
                value.append(command[i + 1])
                mask.append("q")
            i += 2
        elif ch in "'\"" and command.find(ch, i + 1) < 0:
            # 닫히지 않은 따옴표: 남은 글자를 따옴표 없는 단어들로 다시 나눈다(확장 가능 쪽 = 더 묻는 쪽).
            flush()
            rest = shell_segments(command[i + 1 :].replace("'", " ").replace('"', " "))
            if rest:
                segments[-1].extend(rest[0])
                segments.extend(rest[1:])
            break
        elif ch == "'":
            started = True
            end = command.find("'", i + 1)
            value.extend(command[i + 1 : end])
            mask.extend("q" * (end - i - 1))
            i = end + 1
        elif ch == '"':
            started = True
            i += 1
            start = len(mask)
            closed = False
            while i < n:
                c = command[i]
                if c == '"':
                    closed = True
                    i += 1
                    break
                if c == "\\" and i + 1 < n and command[i + 1] in '$`"\\\n':
                    if command[i + 1] != "\n":
                        value.append(command[i + 1])
                        mask.append("q")
                    i += 2
                    continue
                value.append(c)
                mask.append("d")
                i += 1
            if not closed:
                mask[start:] = ["u"] * (len(mask) - start)
        else:
            started = True
            value.append(ch)
            mask.append("u")
            i += 1
    flush()
    return [seg for seg in segments if seg]


def shell_paths(command: str, cwd: Path | None = None) -> list[tuple[str, Path | None]]:
    """셸 명령에서 경로로 보이는 인자와 그 상대 경로의 기준 폴더를 찾는다.

    명령 이름 자리는 제외하고, 같은 명령 안의 `cd <폴더>`를 따라 이후 상대 경로의 기준을 바꾼다
    (`cd` 대상 자체도 검사 대상이다).
    """
    return [(arg, base) for arg, base, _ in _shell_args(command, cwd)]


def _shell_args(command: str, cwd: Path | None) -> list[tuple[str, Path | None, bool]]:
    """(경로로 보이는 인자, 상대 경로 기준 폴더, 셸 확장 뒤 작업 폴더 밖일 수 있는지)."""
    found: list[tuple[str, Path | None, bool]] = []
    base = cwd

    def check(arg: str, amask: str) -> None:
        if _expand_user(arg) is None:
            found.append((arg, base, True))  # `~-`·`~+`·`~없는사용자`: 해석할 수 없으면 밖일 수 있음
            return
        expands = _may_expand_outside(arg, amask)
        if _is_path_like(arg) or expands or _is_relative_path(arg, base):
            found.append((arg, base, expands))

    for words in shell_segments(command):
        while words and ASSIGN_WORD.match(words[0][0]):
            # VAR=value 접두사·단독 대입: 값도 경로로 검사한다(`f=../x`, N3).
            cut = words[0][0].index("=") + 1
            check(words[0][0][cut:], words[0][1][cut:])
            words = words[1:]
        if not words:
            continue
        head, args = words[0][0], words[1:]
        if head == "cd" and args and base is not None:
            raw = args[0][0]
            target = _expand_user(raw)
            if target is None:
                found.append((raw, base, True))
                continue
            found.append((raw, base, _may_expand_outside(*args[0])))
            try:
                base = (target if target.is_absolute() else base / target).resolve()
            except (OSError, RuntimeError):
                found.append((raw, base, True))
            continue
        for word, mask in args:
            arg, amask = word, mask
            if (m := REDIRECT.match(arg)) is not None:
                arg, amask = arg[m.end() :], amask[m.end() :]
            if "=" in arg and not arg.startswith(("/", "~", ".")):
                cut = arg.index("=") + 1  # --out=/path
                arg, amask = arg[cut:], amask[cut:]
            check(arg, amask)
    return found


def _expand_user(raw: str) -> Path | None:
    """`~` 확장. `~-`(OLDPWD)·`~+`(PWD)·없는 사용자(`~nouser`)처럼 해석할 수 없으면 None(= 밖일 수 있음)."""
    if raw.startswith(("~-", "~+")):
        return None
    try:
        return Path(raw).expanduser()
    except (RuntimeError, KeyError, OSError):
        return None


# 중괄호 확장 안에 `.`·`/`·`~`가 있는 형태(`.{.,}` → `..`, `{/etc,x}`).
BRACE_PATH = re.compile(r"\{[^}]*[./~][^}]*\}")
# `.`으로 시작하고 글롭 문자가 있는 경로 조각(`.?`·`.*`는 `..`과 일치할 수 있다).
DOT_GLOB = re.compile(r"(^|/)\.[^/]*[*?\[]")


def _may_expand_outside(arg: str, mask: str | None = None) -> bool:
    """셸 확장 뒤에 작업 폴더 밖을 가리킬 수 있는 인자인가(정적으로 알 수 없으므로 '밖일 수 있음').

    mask(shell_segments의 확장 표시)가 있으면 글롭 문자·중괄호가 따옴표 밖에 있을 때만 확장으로 본다
    (`'.[].name'`, `".[]"`, `\\*`는 확장 아님). mask가 없으면 전부 따옴표 밖으로 본다(보수적).
    """
    marks = mask if mask is not None and len(mask) == len(arg) else "u" * len(arg)
    for m in BRACE_PATH.finditer(arg):
        if marks[m.start()] == "u" and marks[m.end() - 1] == "u":
            return True
    return any(marks[m.end() - 1] == "u" for m in DOT_GLOB.finditer(arg))


def _is_relative_path(arg: str, base: Path | None) -> bool:
    """작업 폴더 기준 상대 경로로 볼 인자인가.

    `/`가 들어 있거나 실제로 있는 이름이면 경로로 보고 심볼릭 링크를 해석해 범위를 확인한다
    (`link/secret`처럼 폴더 안 링크가 밖을 가리키는 경우). 없는 이름은 경로로 보지 않는다.
    """
    # 절대 경로·`~`는 _is_path_like가 판정한다(`/status` 같은 검색어 오탐 방지 포함).
    if base is None or not arg or arg.startswith(("-", "/", "~")) or len(arg) > 1024 or "\x00" in arg:
        return False
    if "/" in arg:
        return True
    try:
        return os.path.lexists(base / arg)
    except OSError:
        return False


def outside_targets(command: str, roots: list[Path]) -> list[tuple[str, Path | None]]:
    """작업 폴더 밖을 가리키는 셸 인자와 그 실제 경로. 확장·해석할 수 없으면 경로는 None(= 알 수 없음)."""
    out: list[tuple[str, Path | None]] = []
    for raw, base, expands in _shell_args(command, roots[0]):
        if raw in SAFE_DEVICES:
            continue
        target = _expand_user(raw)
        if expands or target is None:
            out.append((raw, None))
            continue
        try:
            resolved = target.resolve() if target.is_absolute() else ((base or roots[0]) / target).resolve()
        except (OSError, RuntimeError):
            out.append((raw, None))  # 해석할 수 없는 경로(링크 순환 등)는 밖일 수 있다고 본다.
            continue
        if not within(resolved, roots):
            out.append((raw, resolved))
    return out


def outside_paths(command: str, roots: list[Path]) -> list[str]:
    return list(dict.fromkeys(raw for raw, _ in outside_targets(command, roots)))  # 같은 값은 한 번만


# ── auto 모드의 작업 폴더 밖 읽기(#133) ─────────────────────────────────────
# auto에서는 시크릿이 아닌 폴더 밖 '읽기'를 허용한다. 쓰기·실행 가능한 명령은 계속 승인(기존과 같다).

# 파일을 읽기만 하는 Claude Code 도구(쓰기 도구는 넣지 않는다).
READ_FILE_TOOLS = frozenset({"Read", "Grep", "Glob", "NotebookRead", "LS"})
SECRET_REASON = "작업 폴더 밖의 민감한 경로(자격 증명·키·앱 데이터)를 참조합니다"  # noqa: S105
# 읽기 전용 셸 명령. 근거: 파일·표준 출력 말고는 쓰지 않고 다른 명령을 실행하지 않는다.
# 아래 옵션 검사(_read_only_segment)로 쓰기·실행 옵션(`sort -o`, `find -exec`, `rg --pre` 등)은 걸러 낸다.
# sed·awk·python3·node·gh·docker·curl은 쓰기·실행·네트워크가 가능해 넣지 않는다.
READ_ONLY_COMMANDS = frozenset(
    {
        "cd",
        "pwd",
        "ls",
        "cat",
        "head",
        "tail",
        "wc",
        "stat",
        "file",
        "du",
        "tree",
        "realpath",
        "readlink",
        "grep",
        "egrep",
        "fgrep",
        "rg",
        "find",
        "git",
        "jq",
        "sort",
        "uniq",
        "cut",
        "diff",
        "cmp",
        "md5sum",
        "sha1sum",
        "sha256sum",
        "sha512sum",
        "basename",
        "dirname",
        "echo",
        "printf",
        "test",
        "[",
        "true",
        "false",
        "for",
        "done",
    }
)
# 읽기 전용 명령에서 허용하는 긴 옵션(출력 형식·필터·범위만). 쓰기(`--output`)·실행(`--pre`,
# `--compress-program`, `--ext-diff`)·임시 파일(`--temporary-directory`) 옵션은 넣지 않는다.
SAFE_LONG_OPTIONS = frozenset(
    {
        # 공통
        "--help",
        "--version",
        "--color",
        "--colour",
        "--no-color",
        "--null",
        "--zero",
        "--quiet",
        "--silent",
        "--verbose",
        # grep·rg
        "--recursive",
        "--dereference-recursive",
        "--line-number",
        "--ignore-case",
        "--smart-case",
        "--case-sensitive",
        "--include",
        "--exclude",
        "--exclude-dir",
        "--files-with-matches",
        "--files-without-match",
        "--count",
        "--fixed-strings",
        "--extended-regexp",
        "--basic-regexp",
        "--perl-regexp",
        "--word-regexp",
        "--line-regexp",
        "--invert-match",
        "--context",
        "--after-context",
        "--before-context",
        "--max-count",
        "--only-matching",
        "--no-filename",
        "--with-filename",
        "--text",
        "--binary-files",
        "--no-messages",
        "--regexp",
        "--heading",
        "--no-heading",
        "--hidden",
        "--no-ignore",
        "--glob",
        "--iglob",
        "--type",
        "--type-not",
        "--files",
        "--max-depth",
        "--max-filesize",
        "--column",
        "--vimgrep",
        "--json",
        "--sort",
        "--multiline",
        "--trim",
        "--null-data",
        "--label",
        "--stats",
        # ls·tree·du·stat·file·wc·head·tail
        "--all",
        "--almost-all",
        "--long",
        "--human-readable",
        "--reverse",
        "--time",
        "--time-style",
        "--classify",
        "--directory",
        "--group-directories-first",
        "--full-time",
        "--inode",
        "--size",
        "--format",
        "--width",
        "--quoting-style",
        "--literal",
        "--indicator-style",
        "--dereference",
        "--summarize",
        "--apparent-size",
        "--total",
        "--bytes",
        "--block-size",
        "--threshold",
        "--files0-from",
        "--printf",
        "--terse",
        "--file-system",
        "--brief",
        "--mime",
        "--mime-type",
        "--mime-encoding",
        "--no-dereference",
        "--dirsfirst",
        "--noreport",
        "--charset",
        "--gitignore",
        "--lines",
        "--words",
        "--chars",
        "--max-line-length",
        "--zero-terminated",
        # realpath·readlink
        "--canonicalize",
        "--canonicalize-existing",
        "--canonicalize-missing",
        "--no-newline",
        "--relative-to",
        "--relative-base",
        "--strip",
        "--logical",
        "--physical",
        # jq(`--from-file`·`--rawfile`·`--slurpfile`은 파일을 읽기만 한다
        # — 그 경로도 폴더 밖·시크릿 검사를 받는다)
        "--raw-output",
        "--compact-output",
        "--slurp",
        "--null-input",
        "--arg",
        "--argjson",
        "--rawfile",
        "--slurpfile",
        "--tab",
        "--indent",
        "--sort-keys",
        "--exit-status",
        "--join-output",
        "--raw-input",
        "--from-file",
        "--ascii-output",
        "--seq",
        "--stream",
        # sort·uniq·cut
        "--numeric-sort",
        "--human-numeric-sort",
        "--unique",
        "--key",
        "--field-separator",
        "--stable",
        "--version-sort",
        "--general-numeric-sort",
        "--month-sort",
        "--check",
        "--merge",
        "--ignore-leading-blanks",
        "--dictionary-order",
        "--repeated",
        "--skip-fields",
        "--skip-chars",
        "--check-chars",
        "--all-repeated",
        "--fields",
        "--delimiter",
        "--characters",
        "--complement",
        "--only-delimited",
        "--output-delimiter",
        # diff·cmp·해시
        "--unified",
        "--new-file",  # diff
        "--ignore-all-space",
        "--ignore-space-change",
        "--ignore-blank-lines",
        "--side-by-side",
        "--suppress-common-lines",
        "--report-identical-files",
        "--minimal",
        "--strip-trailing-cr",
        "--normal",
        "--print-bytes",
        "--ignore-initial",
        "--binary",
        "--tag",
        "--status",
        "--strict",
        "--warn",
        # git(읽기 하위 명령의 출력 옵션. `--no-ext-diff`·`--no-textconv`는 외부 프로그램을 끄는 쪽이다)
        "--oneline",
        "--stat",
        "--shortstat",
        "--name-only",
        "--name-status",
        "--graph",
        "--decorate",
        "--pretty",
        "--since",
        "--until",
        "--after",
        "--before",
        "--author",
        "--committer",
        "--grep",
        "--skip",
        "--short",
        "--porcelain",
        "--branch",
        "--cached",
        "--staged",
        "--numstat",
        "--summary",
        "--abbrev-commit",
        "--abbrev",
        "--abbrev-ref",
        "--show-toplevel",
        "--is-inside-work-tree",
        "--verify",
        "--symbolic-full-name",
        "--patch",
        "--no-patch",
        "--first-parent",
        "--merges",
        "--no-merges",
        "--follow",
        "--date",
        "--relative-date",
        "--word-diff",
        "--color-words",
        "--others",
        "--exclude-standard",
        "--modified",
        "--deleted",
        "--ignored",
        "--untracked-files",
        "--show-current",
        "--list",
        "--remotes",
        "--contains",
        "--merged",
        "--no-merged",
        "--no-index",
        "--function-context",
        "--dirstat",
        "--raw",
        "--parents",
        "--topo-order",
        "--date-order",
        "--left-right",
        "--boundary",
        "--line-porcelain",
        "--no-ext-diff",
        "--no-textconv",
        "--no-pager",
    }
)
GIT_READ_SUBCOMMANDS = frozenset(
    {"log", "show", "status", "diff", "branch", "rev-parse", "ls-files", "blame"}
)
GIT_UNSAFE_ARGS = ("--output", "--ext-diff", "--exec-path", "--git-dir", "--work-tree", "--textconv")
FIND_UNSAFE = re.compile(r"^-(exec|execdir|ok|okdir|delete|fprint\w*|fls)$")
# 허용하는 리다이렉션: 오류·출력 버리기만(`2>/dev/null`, `> /dev/null`, `2>&1`)
DISCARD_FD = re.compile(r"^\d?>&\d$")
DISCARD_NULL = re.compile(r"^(\d|&)?>>?/dev/null$")
DISCARD_OP = re.compile(r"^(\d|&)?>>?$")


def _read_only_segment(words: list[Word]) -> bool:
    index, name = _head(words)
    before = [w[0] for w in words[:index]]
    # 앞 대입(`GIT_EXTERNAL_DIFF=./x.sh git diff`, `GIT_CONFIG_GLOBAL=…`)·래퍼(env·sudo·nohup)를 거친
    # 명령은 읽기 전용으로 보지 않는다(환경 변수로 실행할 프로그램을 바꿀 수 있다, 리뷰 I1).
    if any(_name(v) not in KEYWORDS for v in before):
        return False
    if index >= len(words):
        return True
    if name not in READ_ONLY_COMMANDS:
        return False
    args = [w[0] for w in words[index + 1 :]]
    # 긴 옵션은 알려진 안전 옵션만(허용 목록, 리뷰 I2). 모르는 `--xxx`가 있으면 읽기 전용이 아니다
    # (`sort --compress-program=./x.sh`처럼 실행·쓰기 옵션이 숨어 있을 수 있다).
    if any(a.startswith("--") and a != "--" and a.split("=", 1)[0] not in SAFE_LONG_OPTIONS for a in args):
        return False
    for position, (value, mask) in enumerate(words):
        if ">" not in "".join(ch for ch, mark in zip(value, mask, strict=False) if mark == "u"):
            continue
        nxt = words[position + 1][0] if position + 1 < len(words) else ""
        if DISCARD_FD.match(value) or DISCARD_NULL.match(value):
            continue
        if DISCARD_OP.match(value) and nxt == "/dev/null":
            continue
        return False  # 파일로 쓰는 리다이렉션
    if name == "rg" and any(a.startswith("--pre") for a in args):
        return False
    if name == "find" and any(FIND_UNSAFE.match(a) for a in args):
        return False
    if name == "sort" and any(
        a.startswith("--output") or (a.startswith("-") and not a.startswith("--") and "o" in a) for a in args
    ):
        return False  # `sort -o 파일`은 쓴다
    if name == "uniq" and len([a for a in args if not a.startswith("-")]) > 1:
        return False  # 두 번째 인자는 출력 파일
    if name in ("tree", "file") and any(a.startswith(("-o", "-C")) for a in args):
        return False
    if name == "git":
        rest = list(args)
        while rest and rest[0].startswith("-"):
            if rest[0] != "-C" or len(rest) < 2:
                return False  # -c·--git-dir 등 전역 옵션
            rest = rest[2:]  # `git -C <경로>`: 경로는 폴더 밖·시크릿 검사를 받는다
        if not rest or rest[0] not in GIT_READ_SUBCOMMANDS:
            return False
        if any(a.startswith(GIT_UNSAFE_ARGS) or a == "-c" for a in rest[1:]):
            return False
        if rest[0] == "branch" and any(
            a not in ("-a", "-r", "--list", "-v", "-vv", "--all") for a in rest[1:]
        ):
            return False
    return True


def read_only_command(command: str) -> bool:
    """모든 조각이 읽기 전용 명령인가(쓰기 리다이렉션·tee·실행 옵션 없음)."""
    segments = shell_segments(command)
    return bool(segments) and all(_read_only_segment(words) for words in segments)


def _resolve(raw: str, base: Path) -> Path | None:
    target = _expand_user(raw)
    if target is None:
        return None
    try:
        return target.resolve() if target.is_absolute() else (base / target).resolve()
    except (OSError, RuntimeError):
        return None


def _target_secret(path: Path | None, deep: bool) -> bool:
    """폴더 밖 대상 하나가 시크릿일 수 있는가(해석 불가 포함).

    deep: 디렉터리 내용을 통째로 읽는 요청(`grep -r`·`rg`·Grep 도구·`**` 글롭)이면 그 아래까지 본다.
    이름만 보거나 들어가기만 하는 요청(`cd`, `ls`, `find -name`, `git -C`)은 그 경로 자체만 본다.
    """
    if path is None:
        return True
    if deep and path.is_dir():
        return sensitive.dir_may_hold_secret(path)
    return sensitive.is_secret_path(path)


RECURSIVE_GREP = re.compile(r"^-[A-Za-z]*[rR][A-Za-z]*$")


def reads_recursively(command: str) -> bool:
    """디렉터리 내용을 재귀로 읽는 조각이 있는가(`grep -r`, `rg`, `diff -r`)."""
    for words in shell_segments(command):
        index, name = _head(words)
        args = [w[0] for w in words[index + 1 :]]
        if name == "rg":
            return True
        if name in ("grep", "egrep", "fgrep", "diff") and any(
            RECURSIVE_GREP.match(a) or a in ("--recursive", "--dereference-recursive") for a in args
        ):
            return True
    return False


def _file_read_targets(
    tool: str, tool_input: dict[str, Any], roots: list[Path]
) -> list[tuple[Path | None, bool]]:
    """파일 읽기 도구가 실제로 읽을 폴더 밖 대상과 깊이 검사 여부. 알 수 없으면 경로 None."""
    base = roots[0]
    targets: list[tuple[Path | None, bool]] = []
    for key in PATH_KEYS:
        raw = tool_input.get(key)
        if isinstance(raw, str) and raw:
            resolved = _resolve(raw, roots[0])
            targets.append((resolved, tool == "Grep"))  # Grep은 디렉터리 내용을 통째로 읽는다
            if key == "path" and resolved is not None and resolved.is_dir():
                base = resolved
    pattern = tool_input.get("pattern") if tool == "Glob" else None
    if isinstance(pattern, str) and pattern:
        parts = pattern.split("/")
        static: list[str] = []
        for part in parts:
            if any(ch in part for ch in "*?[{"):
                break
            static.append(part)
        rest = parts[len(static) :]
        names = [p.lower() for p in rest]
        if any(n in sensitive.SECRET_DIR_NAMES or sensitive.secret_name(n) for n in names):
            targets.append((None, True))  # 글롭 부분에 시크릿 폴더·파일 이름(`*/.ssh/*`, `**/*.pem`)
        elif rules.BRACE_ESCAPE.search(pattern) or any(
            p == ".." or (p.startswith(".") and any(ch in p for ch in "*?[{")) for p in rest
        ):
            targets.append((None, True))  # 글롭이 `..`으로 풀릴 수 있으면 대상을 알 수 없다
        else:
            prefix = "/".join(static) or "."
            resolved = _resolve(prefix if prefix.startswith(("/", "~")) else str(base / prefix), base)
            targets.append((resolved, "**" in pattern))  # `**`는 그 아래 전체를 훑는다
    return [(t, deep) for t, deep in targets if t is None or not within(t, roots)]


# ── 정적으로 경로를 확정할 수 없는 명령(#105 H1) ────────────────────────────
# 원칙: 확정할 수 없으면 작업 폴더 밖일 수 있다 → 승인. 치환 안이나 `sh -c` 문자열을 재귀로 분석하지 않는다
# (셸 문법을 정확히 다시 구현해야 하고, 틀리면 그대로 우회가 된다). 그런 명령은 통째로 묻는다.

SHELLS = frozenset({"bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "busybox"})
# 인자를 다른 명령으로 실행하는 도구: 인자 안의 경로를 이 앱이 볼 수 없다.
REEXEC = frozenset({"eval", "xargs", "watch", "ssh", "parallel", "script", "flock", "setsid"})
FIND_EXEC = frozenset({"-exec", "-execdir", "-ok", "-okdir"})
# 실제 명령 앞에 붙는 래퍼와 셸 예약어(그 뒤의 단어가 실제 명령이다).
WRAPPERS = frozenset(
    {
        "env",
        "sudo",
        "doas",
        "nohup",
        "time",
        "nice",
        "ionice",
        "timeout",
        "command",
        "exec",
        "builtin",
        "stdbuf",
    }
)
KEYWORDS = frozenset({"do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"})
# 래퍼별로 값을 따로 받는 옵션(실제 옵션 기준). `env -i`는 값이 없고, `stdbuf -i MODE`는 값이 있다.
WRAPPER_VALUE_OPTIONS: dict[str, frozenset[str]] = {
    "env": frozenset({"-u", "--unset", "-C", "--chdir"}),
    "sudo": frozenset({"-u", "-g", "-C", "-D", "-p", "-h", "-r", "-t", "-U", "-T"}),
    "doas": frozenset({"-u", "-C"}),
    "nice": frozenset({"-n"}),
    "ionice": frozenset({"-c", "-n", "-p", "-P", "-u"}),
    "timeout": frozenset({"-s", "--signal", "-k", "--kill-after"}),
    "stdbuf": frozenset({"-i", "-o", "-e"}),
}
# 인라인 코드를 받는 인터프리터와 그 옵션(첫 스크립트 인자 앞의 옵션만 본다).
INTERPRETER = re.compile(r"^(python|pypy|node|deno|ruby|perl|php|lua)[0-9.]*$")
INLINE_CODE = {
    "python": re.compile(r"^-[A-Za-z]*c"),
    "pypy": re.compile(r"^-[A-Za-z]*c"),
    "node": re.compile(r"^(-[A-Za-z]*[ep]|--eval|--print)"),
    "perl": re.compile(r"^-[A-Za-z]*[eE]"),
    "ruby": re.compile(r"^-[A-Za-z]*e"),
    "php": re.compile(r"^-[A-Za-z]*r"),
    "lua": re.compile(r"^-[A-Za-z]*e"),
}
SHELL_INLINE = re.compile(r"^-[A-Za-z]*c[A-Za-z]*$")
# 셸·인터프리터를 이 옵션만으로 부르면 코드를 실행하지 않는다.
INFO_ONLY = frozenset({"--version", "-V", "--help", "-h", "-v", "-version"})
# 값을 출력·설정만 하는 명령: `$VAR` 하나만 인자로 받아도 파일 경로로 쓰지 않는다.
VALUE_COMMANDS = frozenset(
    {
        "echo",
        "printf",
        "export",
        "local",
        "declare",
        "readonly",
        "typeset",
        "test",
        "[",
        "[[",
        "true",
        "false",
        ":",
        "return",
        "exit",
        "shift",
        "set",
        "unset",
        "let",
        "for",
        "case",
    }
)
BARE_VARIABLE = re.compile(r"\$(\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])")
ASSIGN_WORD = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")


def _raw_reason(command: str) -> str | None:
    """따옴표 상태를 따라 원문에서 찾는 확장: 명령·프로세스 치환, ANSI-C·로캘 따옴표(`$'…'`, `$"…"`)."""
    single = double = False
    i, n = 0, len(command)
    while i < n:
        c = command[i]
        if single:
            single = c != "'"
        elif c == "\\":
            i += 2
            continue
        elif c == "'" and not double:
            single = True
        elif c == '"':
            double = not double
        elif c == "`" or command.startswith("$(", i) or (not double and command.startswith(("<(", ">("), i)):
            return "명령 치환은 실행 전에 경로를 알 수 없어 확인이 필요합니다."
        elif not double and command.startswith(("$'", '$"'), i):
            # `$'\x2e\x2e'`는 `..`이 된다. 이스케이프를 다시 구현하지 않고 항상 묻는다(N1).
            return "`$'…'` 따옴표는 실행 전에 값을 알 수 없어 확인이 필요합니다."
        i += 1
    return None


def _name(value: str) -> str:
    """명령 단어의 이름: 붙은 리다이렉션(`bash<x`)과 경로를 떼고 소문자로."""
    return re.split(r"[<>]", value, maxsplit=1)[0].rsplit("/", 1)[-1].lower()


def _head(words: list[Word]) -> tuple[int, str]:
    """조각의 실제 명령 위치와 이름. 변수 대입·래퍼(와 그 옵션)·셸 예약어를 건너뛴다."""
    i = 0
    while i < len(words):
        value = words[i][0]
        name = _name(value)
        if ASSIGN_WORD.match(value) or name in KEYWORDS:
            i += 1
            continue
        if name in WRAPPERS:
            takes_value = WRAPPER_VALUE_OPTIONS.get(name, frozenset())
            i += 1
            while i < len(words) and (
                words[i][0].startswith("-")
                or ASSIGN_WORD.match(words[i][0])
                or words[i][0].replace(".", "", 1).isdigit()
            ):
                i += 2 if words[i][0] in takes_value else 1
            continue
        return i, name
    return len(words), ""


def _reexec_reason(words: list[Word], head: int) -> str | None:
    """조각 안 어디에든(따옴표 밖 단어) 다시 셸로 해석되는 문자열이 있으면 사유(N2).

    머리 자리만 보면 래퍼 옵션을 잘못 건너뛸 때 놓친다(`env -i sh -c …`). 그래서 모든 단어를 본다.
    `grep -rn eval src`처럼 단어가 인자로만 쓰여도 묻게 되지만, 따옴표로 감싸면(`"eval"`) 묻지 않는다.
    단, 명령 이름 자리(head와 그 앞의 래퍼)는 따옴표가 있어도 셸이 같은 명령으로 실행하므로
    (`'sh'`, `"bash"`, `s\\h`는 모두 sh·bash) 따옴표를 뗀 값으로 검사한다(N4). shell_segments의 값은
    이미 따옴표·백슬래시가 제거된 것이다.
    """
    for index, (value, mask) in enumerate(words):
        if index > head and set(mask) != {"u"}:
            continue  # 인자 자리의 따옴표·이스케이프가 섞인 단어는 데이터로 본다
        name = _name(value)
        later = [w[0] for w in words[index + 1 :]]
        if name in SHELLS and any(SHELL_INLINE.fullmatch(v) for v in later):
            return f"'{name} -c'로 실행하는 명령은 경로를 미리 알 수 없어 확인이 필요합니다."
        if name in REEXEC or value in FIND_EXEC or (name == "su" and "-c" in later):
            return f"'{name}'는 다른 명령을 실행해 경로를 미리 알 수 없으므로 확인이 필요합니다."
        if name == "env" and any(v.startswith(("-S", "--split-string")) for v in later):
            return "'env -S'는 문자열을 다시 나눠 실행하므로 경로를 미리 알 수 없어 확인이 필요합니다."
        if (m := INTERPRETER.match(name)) is not None:
            options = []
            for v in later:
                if not v.startswith("-"):
                    break
                options.append(v)
            inline = INLINE_CODE.get(m.group(1))
            if (inline is not None and any(inline.match(v) for v in options)) or (
                m.group(1) == "deno" and later[:1] == ["eval"]
            ):
                return f"'{name}'로 넘긴 인라인 코드는 경로를 미리 알 수 없어 확인이 필요합니다."
    return None


def _stdin_code_reason(words: list[Word], index: int, name: str) -> str | None:
    """셸·인터프리터가 스크립트 파일 없이 표준 입력(파이프·`<`·`<<`·`<<<`)에서 코드를 읽으면 사유(N3).

    `bash scripts/dev.sh`처럼 폴더 안 스크립트 파일을 실행하는 것은 묻지 않는다. 스크립트 안의 경로는
    이 앱이 알 수 없다(기존 한계, SECURITY 문서에 적힌 대로).
    """
    interpreter = INTERPRETER.match(name) is not None
    if name not in SHELLS and not interpreter:
        return None
    values = [w[0] for w in words[index:]]
    args = values[1:]
    if args and all(a in INFO_ONLY for a in args):
        return None
    if "<" in values[0] or any(a.startswith("<") for a in args) or "-" in args or "-s" in args:
        return f"'{name}'가 표준 입력에서 코드를 읽어 경로를 미리 알 수 없으므로 확인이 필요합니다."
    if not any(not a.startswith(("-", "+")) for a in args):
        return f"'{name}'를 스크립트 파일 없이 실행해 경로를 미리 알 수 없으므로 확인이 필요합니다."
    return None


REDIRECT_ONLY = re.compile(r"^(?:\d?>>?|<<?<?|&>>?|>\|)$")


def _expanding_dollar(value: str, mask: str) -> bool:
    return any(ch == "$" and mark in "ud" for ch, mark in zip(value, mask, strict=False))


def unresolvable_reason(command: str) -> str | None:
    """경로를 미리 알 수 없어 작업 폴더 밖일 수 있는 명령이면 사람이 읽을 사유, 아니면 None.

    - 명령·프로세스 치환(`$(…)`, 백틱, `<(…)`): 큰따옴표 안도 확장되므로 포함한다.
    - 다시 셸로 해석되는 문자열: `bash -c`, `eval`, `xargs`, `find -exec`, `ssh`, `su -c`, `watch` 등.
    - 변수로 만든 경로(경계): `$`(큰따옴표 안, `$'…'` 포함)가
      ① `/`와 같은 단어에 있거나(`$HOME/x`, `"$r"/x`, `x/$y`, `${HOME}/x`) ② 명령 이름 자리에 있거나
      ③ 값 출력·설정 명령(echo·printf·export·test 등)이 아닌 명령의 인자가 `$VAR` 하나뿐이면(`cat $F`) 묻는다.
      `echo $r`, `echo "=== $r"`, `--jobs=$N`처럼 `/` 없는 값은 경로로 쓰이지 않는 흔한 경우라 묻지 않는다.
    """
    if (reason := _raw_reason(command)) is not None:
        return reason
    for words in shell_segments(command):
        index, name = _head(words)
        if (reason := _reexec_reason(words, index)) is not None:
            return reason
        if index < len(words) and (reason := _stdin_code_reason(words, index, name)) is not None:
            return reason
        for position, (value, mask) in enumerate(words):
            if not _expanding_dollar(value, mask):
                continue
            # 리다이렉션 대상이 변수면(`> "$f"`, `>>$f`, `< $f`) 어디에 쓰는지 알 수 없다(N3).
            redirect = REDIRECT.match(value) is not None or (
                position > 0 and REDIRECT_ONLY.match(words[position - 1][0]) is not None
            )
            bare = BARE_VARIABLE.fullmatch(value) is not None
            if (
                redirect
                or position == index
                or "/" in value
                or (bare and position > index and name not in VALUE_COMMANDS)
            ):
                return f"변수로 만든 경로('{value}')는 실행 전에 알 수 없어 확인이 필요합니다."
    return None


Group = Literal["shell", "file_write", "file_delete", "network", "delegate", "mcp"]


@dataclass(frozen=True)
class Verdict:
    action: Literal["allow", "deny", "ask"]
    group: Group | None = None
    reason: str = ""
    explicit: bool = False  # allow일 때: 허용 리스트에 맞아 명시적으로 허용됨(단순 통과와 구분)
    outside: bool = False  # 작업 폴더 밖 경로 때문에 내린 판정


def disallowed_tools(perms: AgentPermissions) -> tuple[str, ...]:
    tools: list[str] = []
    if not perms.allow_shell:
        tools += SHELL_TOOLS
    if not perms.allow_file_write:
        tools += WRITE_TOOLS
    if not perms.allow_network:
        tools += NETWORK_TOOLS
    return tuple(tools)


def group_of(tool: str, tool_input: dict[str, Any]) -> Group | None:
    if tool in SHELL_TOOLS:
        command = tool_input.get("command")
        if isinstance(command, str) and rules.is_delete(command):
            return "file_delete"  # 대소문자·따옴표·`/bin/rm` 변형 포함
        return "shell"
    if tool in WRITE_TOOLS:
        return "file_write"
    if tool in NETWORK_TOOLS:
        return "network"
    if tool in ("Agent", "Task") or tool.startswith("mcp__org__"):
        return "delegate"
    if tool.startswith("mcp__"):
        return "mcp"
    return None


def within(path: Path, roots: list[Path]) -> bool:
    return any(path == root or root in path.parents for root in roots)


Source = Literal["hook", "runtime"]


def decide(
    perms: AgentPermissions,
    tool: str,
    tool_input: dict[str, Any],
    roots: list[Path],
    *,
    source: Source = "hook",
    mode: str | None = None,
) -> Verdict:
    """도구 호출을 판정한다.

    source: "hook"은 모든 도구 호출 전(PreToolUse),
    "runtime"은 Claude Code가 스스로 되물은 호출(can_use_tool).
    mode: 이 실행이 시작된 권한 모드(없으면 perms.permission_mode).
    """
    mode = mode or perms.permission_mode
    group = group_of(tool, tool_input)
    shell = group in ("shell", "file_delete")
    command = tool_input.get("command")
    outside_read = False  # auto에서 폴더 밖 읽기로 통과시킨 셸 명령인가(#133)

    # ① 꺼 둔 도구는 auto 모드여도, 허용 규칙이 있어도 쓸 수 없다.
    if shell and not perms.allow_shell:
        return Verdict("deny", group, "이 에이전트는 셸 명령을 실행할 수 없습니다.")
    if group == "file_delete" and not perms.allow_file_delete:
        return Verdict("deny", group, "이 에이전트는 파일을 삭제할 수 없습니다.")
    if group == "file_write" and not perms.allow_file_write:
        return Verdict("deny", group, "이 에이전트는 파일을 수정할 수 없습니다.")
    if group == "network" and not perms.allow_network:
        return Verdict("deny", group, "이 에이전트는 네트워크를 사용할 수 없습니다.")
    if group == "delegate" and not perms.can_delegate:
        return Verdict("deny", group, "이 에이전트는 하위 에이전트에 위임할 수 없습니다.")

    # ② 경로를 정적으로 확정할 수 없는 명령(치환·변수 경로·다시 셸로 해석되는 문자열)은
    # 작업 폴더 밖일 수 있다고 보고 사람이 확인한다(허용 리스트·auto보다 먼저, #105 H1).
    if shell and isinstance(command, str) and (unknown := unresolvable_reason(command)):
        return Verdict("ask", group, unknown, outside=True)

    # ③ 시크릿 → ④ 작업 폴더 밖. 경로성 인자 전부를 본다: file_path·notebook_path·path, Glob의 pattern,
    # Grep의 glob. 기본: 파일 도구는 거부, 셸은 사람이 확인(허용 리스트·auto보다 먼저).
    # auto 모드의 '읽기'만 예외(#133): 시크릿이 아니면 폴더 밖이어도 읽게 한다.
    if rules.file_outside(tool, tool_input, roots):
        if tool in READ_FILE_TOOLS:
            if any(_target_secret(t, deep) for t, deep in _file_read_targets(tool, tool_input, roots)):
                return Verdict("deny", group, SECRET_REASON, outside=True)
            if mode == "auto":
                # 파일 읽기 도구는 명시적 허용: Claude Code가 되물어도 그대로 통과한다(읽기만 하므로).
                return Verdict("allow", group, "auto 모드: 작업 폴더 밖 읽기", explicit=True, outside=True)
        return Verdict("deny", group, "허용된 작업 범위 밖의 경로입니다.", outside=True)
    if shell and isinstance(command, str) and roots:
        targets = outside_targets(command, roots)
        if targets:
            deep = reads_recursively(command)
            secret = [raw for raw, path in targets if _target_secret(path, deep)]
            if mode == "auto" and not secret and group == "shell" and read_only_command(command):
                # 셸은 단순 통과(명시적 허용 아님): Claude Code가 스스로 되물으면 사람에게 묻는다.
                # 셸 문법을 정적으로 다 알 수 없으므로 Claude Code의 판단을 한 겹 더 남긴다.
                outside_read = True
            else:
                escaped = list(dict.fromkeys(secret or [raw for raw, _ in targets]))
                if secret:
                    reason = SECRET_REASON + ": " + ", ".join(f"'{p}'" for p in escaped[:3])
                else:
                    verb = "삭제하려 합니다" if group == "file_delete" else "참조합니다"
                    reason = f"작업 폴더 밖 경로를 {verb}: " + ", ".join(f"'{p}'" for p in escaped[:3])
                return Verdict("ask", group, reason, outside=True)

    # ③ 허용 리스트에 맞으면 묻지 않는다(삭제·위임은 규칙 대상이 아니다).
    if group not in ("file_delete", "delegate"):
        matched = rules.match(perms.allow_rules, tool, tool_input, roots)
        if matched is not None and outside_read:
            # 폴더 밖 읽기는 허용 규칙에 맞아도 단순 통과로 낮춘다(Claude Code 판단 한 겹을 남긴다).
            return Verdict("allow", group, f"허용 규칙 일치(폴더 밖 읽기): {matched}")
        if matched is not None:
            return Verdict("allow", group, f"허용 규칙 일치: {matched}", explicit=True)

    if mode == "auto":
        # auto: 묶음별 승인을 적용하지 않고 Claude Code의 판단에 맡긴다.
        # Claude Code가 되물은 호출만 앱 승인으로 사용자에게 묻는다.
        if source == "runtime":
            return Verdict("ask", group, "Claude Code가 확인을 요청했습니다.")
        return Verdict("allow", group)

    # ④ 묶음별 승인.
    if group is not None and group in perms.require_approval:
        return Verdict("ask", group)
    # ⑤ 읽기·검색 등 위험 묶음이 아닌 도구는 우리 정책이 막지 않는다.
    # (Claude Code가 자체 규칙으로 확인을 요청하면 그 판단은 그대로 유지된다.)
    return Verdict("allow", group)
