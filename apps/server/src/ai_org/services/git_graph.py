"""프로젝트 git 그래프(읽기 전용, #123).

- 등록된 프로젝트 경로에서만 쓴다(API가 DB의 경로를 넘긴다. 사용자 입력 경로는 받지 않는다).
- `git`은 인자 배열로 호출한다(셸 없음). `-C <루트>`, `--no-pager`, 시간 제한, 출력 크기 상한,
  최소 환경(GIT_TERMINAL_PROMPT=0, 사용자 전역 설정·자격 증명 도우미를 읽지 않게 HOME 없음).
- 저장소를 바꾸는 명령·원격 접근(fetch)은 쓰지 않는다. 앞섬·뒤짐은 로컬에 있는 ref 기준이다.
- 작성자 이메일은 읽지 않는다(이름만).
"""

from __future__ import annotations

import re
import subprocess
import threading
from pathlib import Path
from typing import Any

GIT_TIMEOUT = 5.0
MAX_OUTPUT = 512 * 1024
MAX_LIMIT = 100
MAX_SUBJECT = 200
# 커밋 하나: 필드는 NUL, 커밋 끝은 RS(0x1e). %s(제목)는 한 줄이라 구분자와 섞이지 않는다.
LOG_FORMAT = "%H%x00%P%x00%an%x00%cI%x00%D%x00%s%x1e"
GIT_ENV = {
    "PATH": "/usr/bin:/bin:/usr/local/bin",
    "LC_ALL": "C",
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_CONFIG_NOSYSTEM": "1",
}
# base 파라미터: 브랜치 이름처럼 보이는 것만(옵션·범위·공백·제어 문자·ref 특수 문법 금지).
BASE_NAME = re.compile(r"^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$")


class GitUnavailable(Exception):
    """git 실행 파일이 없거나 시간 안에 끝나지 않음(503)."""


class BadBase(ValueError):
    """잘못된·없는 base(422)."""


def _run(root: Path, *args: str) -> tuple[int, str]:
    """git을 실행해 (종료 코드, stdout)을 돌려준다. 출력은 MAX_OUTPUT에서 자른다."""
    cmd = ["git", "-C", str(root), "--no-pager", "-c", "log.showSignature=false", *args]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=GIT_ENV)
    except OSError as exc:
        raise GitUnavailable("git을 실행할 수 없습니다.") from exc
    timed_out = threading.Event()

    def kill() -> None:
        timed_out.set()
        proc.kill()

    timer = threading.Timer(GIT_TIMEOUT, kill)
    timer.start()
    try:
        assert proc.stdout is not None
        data = proc.stdout.read(MAX_OUTPUT + 1)
        if len(data) > MAX_OUTPUT:
            proc.kill()
            data = data[:MAX_OUTPUT]
        proc.stdout.close()
        code = proc.wait()
    finally:
        timer.cancel()
    if timed_out.is_set():
        raise GitUnavailable("git 명령이 시간 안에 끝나지 않았습니다.")
    return code, data.decode("utf-8", errors="replace")


def _ok(root: Path, *args: str) -> str | None:
    code, out = _run(root, *args)
    return out.strip() if code == 0 else None


def _ref_exists(root: Path, ref: str) -> bool:
    return _ok(root, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}") is not None


def resolve_base(root: Path, requested: str | None, current_ref: str | None) -> str | None:
    """기준 ref(전체 이름)를 고른다.

    요청 값이 있으면 실제로 있는 로컬·원격 브랜치만 허용한다(없거나 형식이 틀리면 BadBase).
    없으면 origin/HEAD가 가리키는 브랜치 → develop → main 순(로컬 → origin), 현재 브랜치 자신은 건너뛴다.
    """
    if requested is not None:
        name = requested.strip()
        if (
            not BASE_NAME.fullmatch(name)
            or name.startswith("-")
            or ".." in name
            or "//" in name
            or name.endswith((".", "/", ".lock"))
        ):
            raise BadBase("base는 존재하는 브랜치 이름이어야 합니다.")
        for ref in (f"refs/heads/{name}", f"refs/remotes/{name}", f"refs/remotes/origin/{name}"):
            if _ref_exists(root, ref):
                return ref
        raise BadBase(f"브랜치를 찾을 수 없습니다: {name[:60]}")
    candidates: list[str] = []
    origin_head = _ok(root, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
    if origin_head and origin_head.startswith("refs/remotes/origin/"):
        short = origin_head.removeprefix("refs/remotes/origin/")
        candidates += [f"refs/heads/{short}", origin_head]
    for name in ("develop", "main"):
        candidates += [f"refs/heads/{name}", f"refs/remotes/origin/{name}"]
    for ref in candidates:
        if ref != current_ref and _ref_exists(root, ref):
            return ref
    return None


def _short(ref: str) -> str:
    return ref.removeprefix("refs/heads/").removeprefix("refs/remotes/").removeprefix("refs/tags/")


def _refs(decoration: str) -> list[str]:
    names = []
    for part in decoration.split(", "):
        part = part.strip().removeprefix("HEAD -> ").removeprefix("tag: ")
        if part and part != "HEAD":
            names.append(part)
    return names


def graph(root: Path, limit: int = 30, base: str | None = None) -> dict[str, Any]:
    """git 그래프. 저장소가 아니면 {"available": False, "reason": …}."""
    limit = max(1, min(limit, MAX_LIMIT))
    if _ok(root, "rev-parse", "--is-inside-work-tree") != "true":
        return {"available": False, "reason": "git 저장소가 아닙니다."}
    branch = _ok(root, "symbolic-ref", "--short", "-q", "HEAD")
    head = _ok(root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
    if head is None:  # 커밋이 없는 새 저장소
        if base is not None:
            resolve_base(root, base, None)  # 형식 검사는 똑같이 한다
        return {
            "available": True,
            "branch": branch,
            "head": None,
            "base": None,
            "commits": [],
            "truncated": False,
        }
    base_ref = resolve_base(root, base, f"refs/heads/{branch}" if branch else None)
    base_info: dict[str, Any] | None = None
    if base_ref is not None:
        counts = _ok(root, "rev-list", "--left-right", "--count", f"{base_ref}...HEAD")
        behind = ahead = 0
        if counts:
            left, _, right = counts.partition("\t")
            behind, ahead = int(left or 0), int(right or 0)
        base_info = {"name": _short(base_ref), "ahead": ahead, "behind": behind}
    args = ["log", "--topo-order", f"--format={LOG_FORMAT}", "--decorate=full", "-n", str(limit + 1), "HEAD"]
    if base_ref is not None:
        args.append(base_ref)
    _code, out = _run(root, *args)  # 출력 상한으로 잘려 종료 코드가 0이 아니어도 읽은 만큼 쓴다
    commits: list[dict[str, Any]] = []
    for record in out.split("\x1e"):
        fields = record.strip("\n").split("\x00")
        if len(fields) != 6 or not fields[0]:
            continue
        sha, parents, author, committed, decoration, subject = fields
        commits.append(
            {
                "sha": sha,
                "short": sha[:7],
                "parents": parents.split(),
                "subject": subject[:MAX_SUBJECT],
                "author_name": author[:100],
                "committed_at": committed,
                "refs": [_short(r) for r in _refs(decoration) if not r.startswith("refs/stash")],
            }
        )
    truncated = len(commits) > limit
    return {
        "available": True,
        "branch": branch,
        "head": head,
        "base": base_info,
        "commits": commits[:limit],
        "truncated": truncated,
    }
