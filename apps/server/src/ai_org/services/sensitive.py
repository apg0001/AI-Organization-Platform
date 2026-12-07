"""민감한(시크릿) 경로 판정(#133).

auto 모드에서 작업 폴더 밖 '읽기'를 허용하면서도, 자격 증명·키·기록·앱 데이터는 계속 사람이 확인하게 한다.
이름 목록으로 시크릿을 찾는 방식은 빠진 것(~/.pgpass, ~/.bash_history, rclone.conf …)이 열리므로
**기본 시크릿 + 안전 허용 목록** 방식으로 판정한다(리뷰 C1).

- `/proc`·`/sys`·`/dev`는 전부 시크릿(`/dev/null` 같은 안전 장치 파일은 호출하는 쪽이 먼저 뺀다).
- 경로 조각 중 하나라도 점(.)으로 시작하면 시크릿: 홈의 설정·기록(`~/.bashrc`, `~/.config/**`,
  `~/.local/**`, `~/.cache/**`)과 다른 저장소의 `.git/**`(config에 토큰 URL)·`.env*`·`.vscode` 등.
  예외는 내용이 설정일 뿐 비밀이 아닌 SAFE_DOT_NAMES(`.github/**`, `.gitignore`, `.editorconfig` …)뿐이다.
- 어디서든 시크릿인 파일 이름: 키·인증서·자격 증명·토큰·기록(`*.key`, `*.pem`, `id_*`, `*token*`,
  `*secret*`, `*_history` …). `/etc`의 shadow·sudoers·개인 키 등.
- 앱 데이터·Claude 설정 폴더(설정값으로 바뀐 경로 포함)는 점으로 시작하지 않아도 시크릿.
- 경로는 호출하는 쪽이 심볼릭 링크를 해석한 실제 경로로 넘긴다. 비교는 대소문자를 무시한다.
- 작업 폴더 **안**의 경로는 여기서 보지 않는다(기존 규칙 그대로 — 폴더 안 `.env`는 지금처럼 읽을 수 있다).
"""

from __future__ import annotations

import contextlib
import fnmatch
import os
from pathlib import Path

SAFE_DEVICES = frozenset(
    {"/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero", "/dev/urandom"}
)
# 점으로 시작해도 시크릿이 아닌 이름(내용이 공개 설정). `.github`은 그 아래 전체.
SAFE_DOT_NAMES = (
    ".github",
    ".gitignore",
    ".gitattributes",
    ".editorconfig",
    ".prettierrc*",
    ".eslintrc*",
    ".nvmrc",
    ".python-version",
    ".dockerignore",
    ".npmignore",
)
# 어디서든 시크릿인 파일 이름(소문자 글롭)
SECRET_NAME_GLOBS = (
    "*.key",
    "*.pem",
    "*.ppk",
    "*.p12",
    "*.pfx",
    "*.kdbx",
    "id_*",
    "*_history",
    "credentials*",
    "*token*",
    "*secret*",
    "*_key",
    "*_key.*",
)
SYSTEM_ROOTS = ("/proc", "/sys", "/dev")
SYSTEM_SECRETS = ("/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/ssl/private")
SCAN_LIMIT = 5000  # 디렉터리 검사에서 살펴볼 최대 항목 수(넘으면 시크릿이 있을 수 있다고 본다)
# 이전 판정과의 호환용(글롭 조각 검사에서 씀): 점으로 시작하는 조각은 safe_dot이 아니면 모두 시크릿이다.
SECRET_DIR_NAMES = frozenset({"keyrings"})


def _lower(path: Path | str) -> str:
    return str(path).lower()


def _under(path: str, parent: str) -> bool:
    return path == parent or path.startswith(parent.rstrip("/") + "/")


def app_secret_dirs() -> list[str]:
    """점으로 시작하지 않을 수도 있는 앱 데이터·Claude 설정 폴더(설정값 반영, 소문자)."""
    home = Path.home()
    out = []
    for env, default in (("AI_ORG_HOME", home / ".ai-org"), ("AI_ORG_CLAUDE_HOME", home / ".claude")):
        path = Path(os.environ.get(env, default)).expanduser()
        with contextlib.suppress(OSError, RuntimeError):
            path = path.resolve()
        out.append(_lower(path))
    return out


def safe_dot(name: str) -> bool:
    low = name.lower()
    return any(fnmatch.fnmatchcase(low, pattern) for pattern in SAFE_DOT_NAMES)


def secret_name(name: str) -> bool:
    """이 이름 하나만으로 시크릿인가(점으로 시작하는 이름은 안전 허용 목록에 없으면 시크릿)."""
    low = name.lower()
    if low.startswith(".") and low not in (".", ".."):
        return not safe_dot(low)
    return any(fnmatch.fnmatchcase(low, pattern) for pattern in SECRET_NAME_GLOBS)


def is_secret_path(path: Path) -> bool:
    """해석된 경로 하나가 시크릿인가."""
    text = _lower(path)
    if text in SAFE_DEVICES:
        return False
    if any(_under(text, root) for root in SYSTEM_ROOTS):
        return True
    if any(_under(text, s) for s in SYSTEM_SECRETS) or text.startswith("/etc/sudoers"):
        return True
    if _under(text, "/etc/ssh") and "_key" in path.name.lower():
        return True
    if any(_under(text, d) for d in app_secret_dirs()):
        return True
    parts = path.parts[1:] if path.is_absolute() else path.parts
    for part in parts:
        low = part.lower()
        if low.startswith(".") and low not in (".", ".."):
            if safe_dot(low):
                if low == ".github":
                    break  # `.github/**`는 그 아래 전체가 공개 설정이다
                continue
            return True
    return secret_name(path.name)


def dir_may_hold_secret(directory: Path) -> bool:
    """디렉터리를 통째로(내용까지) 읽을 때 시크릿을 읽을 수 있는가(시크릿 쪽으로 보수적).

    그 아래에 점으로 시작하는 항목(`.git` 포함)·시크릿 이름·시크릿을 가리키는 링크가 있거나,
    시스템·앱 시크릿 폴더를 품고 있거나, 항목이 너무 많아 다 보지 못하면 True.
    """
    if is_secret_path(directory):
        return True
    text = _lower(directory)
    if any(_under(root, text) for root in (*SYSTEM_ROOTS, *SYSTEM_SECRETS, *app_secret_dirs())):
        return True
    seen = 0
    for current, dirs, files in os.walk(directory, followlinks=False):
        for name in [*dirs, *files]:
            seen += 1
            if seen > SCAN_LIMIT or secret_name(name):
                return True
            full = Path(current) / name
            if full.is_symlink():
                try:
                    if is_secret_path(full.resolve()):
                        return True
                except (OSError, RuntimeError):
                    return True
        dirs[:] = [d for d in dirs if not (d.startswith(".") and not safe_dot(d))]
    return False
