#!/usr/bin/env bash
# AI Organization 서버 설치(헤드리스, systemd 사용자 유닛 + 풀어 둔 AppImage) 자동 업데이트(#140).
#
# 0.4.0~0.9.0을 사람이 손으로 올릴 때의 절차를 그대로 자동화한다:
#   최신 릴리스 조회 → 바쁨 확인 → 내려받기·검증 → 풀기 → 임시 포트 스모크 → DB 온라인 백업
#   → 유닛 백업·ExecStart 교체 → 재시작 → 헬스 확인 → 실패 시 이전 유닛으로 복구.
#
# 원칙
# - 기존 설치본·백업·유닛 백업은 지우거나 덮어쓰지 않는다(오래된 설치본 정리는 사람이 한다).
# - 이 스크립트는 ai-org-auto-update.service(별도 유닛)로 실행되므로 ai-org.service를 재시작해도 끊기지 않는다.
# - 서버와는 파일로만 소통한다(apps/server/src/ai_org/services/update_signal.py):
#     서버 → 스크립트: <데이터 폴더>/runtime/activity.json  {pid, version, running_runs, pending_approvals, updated_at}
#     스크립트 → 서버: <데이터 폴더>/update/status.json     {checked_at, current_version, latest_version, result, message, updated_at, log_path}
#
# 사용법: ai-org-auto-update.sh [--dry-run]
#   --dry-run  조회·버전 비교·바쁨 판단까지만 하고 아무 파일도 쓰지 않는다(결과는 표준 출력).
#
# 설정(환경 변수, 괄호는 기본값)
#   AI_ORG_UPDATE_REPO (apg0001/AI-Organization-Platform)   AI_ORG_APPS_DIR (~/Applications)
#   AI_ORG_HOME (~/.ai-org)                                  AI_ORG_UNIT (ai-org.service)
#   AI_ORG_PORT (8770, 실서버 포트)                          AI_ORG_UPDATE_PRERELEASE (1 = 사전 릴리스 포함)
#   AI_ORG_UPDATE_SMOKE_PORT (8771)                          AI_ORG_UPDATE_HEALTH_WAIT (90초)
#   AI_ORG_UPDATE_ACTIVITY_MAX_AGE (300초)                   AI_ORG_UPDATE_ALLOW_NO_ACTIVITY (0)
#   끄기: <데이터 폴더>/update/disabled 파일이 있으면 아무것도 하지 않는다(result=disabled).
set -euo pipefail

DRY_RUN=0
case "${1:-}" in
  --dry-run) DRY_RUN=1 ;;
  "") ;;
  *) echo "사용법: $0 [--dry-run]" >&2; exit 2 ;;
esac

REPO="${AI_ORG_UPDATE_REPO:-apg0001/AI-Organization-Platform}"
APPS_DIR="${AI_ORG_APPS_DIR:-$HOME/Applications}"
DATA_DIR="${AI_ORG_HOME:-$HOME/.ai-org}"
UNIT="${AI_ORG_UNIT:-ai-org.service}"
LIVE_PORT="${AI_ORG_PORT:-8770}"
# 사전 릴리스 포함이 기본(1)이다: 지금까지(0.1.0~0.9.0) 모든 릴리스가 사전 릴리스라 0이면 자동 업데이트가 영영 돌지 않는다.
# 정식 릴리스를 내기 시작하면 0을 권장한다(리뷰 경미 지적).
INCLUDE_PRERELEASE="${AI_ORG_UPDATE_PRERELEASE:-1}"
SMOKE_PORT="${AI_ORG_UPDATE_SMOKE_PORT:-8771}"
HEALTH_WAIT="${AI_ORG_UPDATE_HEALTH_WAIT:-90}"
ACTIVITY_MAX_AGE="${AI_ORG_UPDATE_ACTIVITY_MAX_AGE:-300}"
ALLOW_NO_ACTIVITY="${AI_ORG_UPDATE_ALLOW_NO_ACTIVITY:-0}"

UPDATE_DIR="$DATA_DIR/update"
STATUS_FILE="$UPDATE_DIR/status.json"
LOG_FILE="$UPDATE_DIR/update.log"
LOCK_FILE="$UPDATE_DIR/update.lock"
DISABLED_FILE="$UPDATE_DIR/disabled"
ACTIVITY_FILE="$DATA_DIR/runtime/activity.json"
LOG_MAX_BYTES=$((1024 * 1024))
HEALTH_PATH="/api/v1/system/health"

case "$(uname -m)" in
  aarch64|arm64) ASSET_SUFFIX="_aarch64.AppImage" ;;
  x86_64|amd64) ASSET_SUFFIX="_amd64.AppImage" ;;
  *) echo "지원하지 않는 아키텍처: $(uname -m)" >&2; exit 2 ;;
esac

CHECKED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
CURRENT_VERSION=""
LATEST_VERSION=""

# ---------- 기록 ----------
log() {
  local line
  line="[$(date '+%F %T')] $*"
  if [ "$DRY_RUN" = 1 ]; then
    echo "$line"
    return
  fi
  mkdir -p "$UPDATE_DIR"
  if [ -f "$LOG_FILE" ] && [ "$(stat -c %s "$LOG_FILE")" -gt "$LOG_MAX_BYTES" ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1"   # 회전: 직전 한 개만 보관(update.log.1은 이 스크립트의 로그만 덮어쓴다)
  fi
  echo "$line" >> "$LOG_FILE"
}

# 결과를 status.json에 원자적으로 쓰고 종료한다. $1=result $2=message $3=종료 코드
finish() {
  local result="$1" message="$2" code="${3:-0}"
  log "결과: $result — $message"
  if [ "$DRY_RUN" = 1 ]; then
    echo "dry-run 결과: result=$result current=$CURRENT_VERSION latest=$LATEST_VERSION ($message)"
    exit "$code"
  fi
  mkdir -p "$UPDATE_DIR"
  python3 - "$STATUS_FILE" "$CHECKED_AT" "$CURRENT_VERSION" "$LATEST_VERSION" "$result" "$message" "$LOG_FILE" <<'PY'
import json, os, sys, tempfile
from datetime import UTC, datetime
path, checked, cur, latest, result, message, log_path = sys.argv[1:8]
data = {
    "checked_at": checked,
    "current_version": cur or None,
    "latest_version": latest or None,
    "result": result,
    "message": message[:500],
    "updated_at": datetime.now(UTC).isoformat(),
    "log_path": log_path,
}
fd, tmp = tempfile.mkstemp(prefix=".status-", suffix=".tmp", dir=os.path.dirname(path))
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False)
    fh.flush()
    os.fsync(fh.fileno())
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  exit "$code"
}

# ---------- 현재 상태 ----------
unit_file() {
  local p
  p="$(systemctl --user show "$UNIT" -p FragmentPath --value 2>/dev/null || true)"
  if [ -n "$p" ] && [ -f "$p" ]; then
    echo "$p"
    return
  fi
  echo "$HOME/.config/systemd/user/$UNIT"
}

current_version_from_unit() {
  # ExecStart=%h/Applications/ai-organization-0.9.0/usr/bin/ai-org-server → 0.9.0
  sed -n 's#^ExecStart=.*/ai-organization-\([0-9][0-9A-Za-z.+-]*\)/usr/bin/ai-org-server[[:space:]]*$#\1#p' "$1" | head -n 1
}

health_ok() {  # $1=포트
  curl -fsS --max-time 4 "http://127.0.0.1:$1$HEALTH_PATH" 2>/dev/null | grep -q '"ok"'
}

# 최신 릴리스: 공개 GitHub API(인증 없음). 출력: 버전<TAB>자산 URL<TAB>크기<TAB>sha256(없으면 빈칸)
latest_release() {
  local json
  json="$(curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$REPO/releases?per_page=5")" || return 1
  printf '%s' "$json" | python3 -c '
import json, re, sys
prerelease_ok, suffix = sys.argv[1] == "1", sys.argv[2]
best = None
for rel in json.load(sys.stdin):
    if rel.get("draft") or (rel.get("prerelease") and not prerelease_ok):
        continue
    m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", rel.get("tag_name") or "")
    if not m:
        continue
    key = tuple(int(x) for x in m.groups())
    assets = [a for a in rel.get("assets") or [] if a.get("name", "").endswith(suffix)]
    if not assets:
        continue
    if best is None or key > best[0]:
        best = (key, assets[0])
if best is None:
    sys.exit(1)
key, a = best
digest = a.get("digest") or ""
sha = digest.split(":", 1)[1] if digest.startswith("sha256:") else ""
print("%d.%d.%d\t%s\t%s\t%s" % (*key, a["browser_download_url"], a["size"], sha))
' "$INCLUDE_PRERELEASE" "$ASSET_SUFFIX"
}

version_newer() {  # $1 > $2 이면 참
  python3 -c '
import sys
def k(v): return tuple(int(x) for x in v.split("+")[0].split("-")[0].split("."))
sys.exit(0 if k(sys.argv[1]) > k(sys.argv[2]) else 1)
' "$1" "$2"
}

# 바쁨 판단. 출력: "busy <사유>" 또는 "idle <사유>"
#   서버(유닛)가 꺼져 있으면 → idle(끊길 작업이 없다)
#   activity.json의 pid가 살아 있고 updated_at이 최근이면 → running_runs·pending_approvals로 판단
#   서버가 켜져 있는데 파일이 없거나 오래됐거나 pid가 없으면 → 판단 근거 부족 → busy(보수적으로 미룸)
#     예외: AI_ORG_UPDATE_ALLOW_NO_ACTIVITY=1이고 파일이 아예 없으면 idle
#     (activity.json을 쓰지 않는 옛 서버(0.9.0 이하)에서 처음 한 번 넘어갈 때만 쓴다)
busy_check() {
  if ! systemctl --user is-active --quiet "$UNIT"; then
    echo "idle 서버가 실행 중이 아님"
    return
  fi
  if [ ! -f "$ACTIVITY_FILE" ]; then
    if [ "$ALLOW_NO_ACTIVITY" = 1 ]; then
      echo "idle 바쁨 신호 파일 없음(AI_ORG_UPDATE_ALLOW_NO_ACTIVITY=1로 진행)"
    else
      echo "busy 바쁨 신호 파일이 없어 실행 중 작업을 알 수 없음(옛 서버일 수 있음)"
    fi
    return
  fi
  python3 - "$ACTIVITY_FILE" "$ACTIVITY_MAX_AGE" <<'PY'
import json, os, sys
from datetime import UTC, datetime
path, max_age = sys.argv[1], float(sys.argv[2])
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    pid = int(data["pid"])
    updated = datetime.fromisoformat(str(data["updated_at"]).replace("Z", "+00:00"))
    runs, approvals = int(data.get("running_runs", 0)), int(data.get("pending_approvals", 0))
except Exception as exc:  # noqa: BLE001 - 깨진 파일은 판단 근거 부족
    print(f"busy 바쁨 신호 파일을 읽을 수 없음({type(exc).__name__})")
    sys.exit()
if updated.tzinfo is None:
    updated = updated.replace(tzinfo=UTC)
age = (datetime.now(UTC) - updated).total_seconds()
if not os.path.exists(f"/proc/{pid}"):
    print(f"busy 바쁨 신호의 서버 pid {pid}가 없음(신호가 오래됨)")
elif age > max_age:
    print(f"busy 바쁨 신호가 {int(age)}초 전 것(기준 {int(max_age)}초)")
elif runs > 0 or approvals > 0:
    print(f"busy 실행 중 {runs}건, 승인 대기 {approvals}건")
else:
    print(f"idle 실행 중 0건, 승인 대기 0건({int(age)}초 전 신호)")
PY
}

# ---------- 시작 ----------
if [ "$DRY_RUN" = 0 ]; then
  mkdir -p "$UPDATE_DIR"
  exec 9> "$LOCK_FILE"
  if ! flock -n 9; then
    echo "다른 업데이트가 실행 중이라 끝낸다." >&2
    exit 0
  fi
fi

UNIT_FILE="$(unit_file)"
if [ ! -f "$UNIT_FILE" ]; then
  finish failed "유닛 파일을 찾을 수 없음: $UNIT_FILE" 1
fi
CURRENT_VERSION="$(current_version_from_unit "$UNIT_FILE")"
if [ -z "$CURRENT_VERSION" ]; then
  finish failed "유닛의 ExecStart에서 현재 버전을 읽을 수 없음(…/ai-organization-<버전>/usr/bin/ai-org-server 형식이 아님)" 1
fi

if [ -e "$DISABLED_FILE" ]; then
  finish disabled "끄기 파일이 있음: $DISABLED_FILE"
fi

if ! RELEASE="$(latest_release)"; then
  finish failed "최신 릴리스를 조회하지 못함(네트워크 또는 GitHub API 제한)" 1
fi
IFS=$'\t' read -r LATEST_VERSION ASSET_URL ASSET_SIZE ASSET_SHA <<< "$RELEASE"
log "현재 $CURRENT_VERSION, 최신 $LATEST_VERSION ($ASSET_URL, ${ASSET_SIZE}바이트, sha256 ${ASSET_SHA:-없음})"

if ! version_newer "$LATEST_VERSION" "$CURRENT_VERSION"; then
  finish up_to_date "최신 버전을 쓰는 중"
fi

read -r BUSY BUSY_REASON <<< "$(busy_check)"
log "바쁨 판단: $BUSY — $BUSY_REASON"
if [ "$BUSY" = busy ]; then
  finish deferred_busy "$BUSY_REASON — 다음 확인 때 다시 시도"
fi

if [ "$DRY_RUN" = 1 ]; then
  finish updated "(dry-run) 여기서부터 내려받기·교체를 진행할 예정"
fi

# ---------- 내려받기·검증 ----------
APPIMAGE="$APPS_DIR/AI.Organization_${LATEST_VERSION}${ASSET_SUFFIX}"
NEW_DIR="$APPS_DIR/ai-organization-$LATEST_VERSION"
NEW_BIN="$NEW_DIR/usr/bin/ai-org-server"
mkdir -p "$APPS_DIR"

verify_file() {  # $1=파일
  [ "$(stat -c %s "$1")" = "$ASSET_SIZE" ] || return 1
  if [ -n "$ASSET_SHA" ]; then
    [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$ASSET_SHA" ] || return 1
  fi
}

if [ -f "$APPIMAGE" ] && verify_file "$APPIMAGE"; then
  log "이미 받은 파일을 재사용: $APPIMAGE"
else
  if [ -e "$APPIMAGE" ]; then
    finish failed "같은 이름의 파일이 있지만 크기·해시가 다름(덮어쓰지 않음): $APPIMAGE" 1
  fi
  TMP_DL="$(mktemp -p "$APPS_DIR" ".download-${LATEST_VERSION}.XXXXXX")"
  if ! curl -fSL --max-time 900 -o "$TMP_DL" "$ASSET_URL"; then
    finish failed "내려받기 실패: $ASSET_URL" 1
  fi
  if ! verify_file "$TMP_DL"; then
    finish failed "내려받은 파일의 크기·해시가 맞지 않음(임시 파일 $TMP_DL 남김)" 1
  fi
  mv "$TMP_DL" "$APPIMAGE"
  log "내려받기 완료: $APPIMAGE"
fi
chmod +x "$APPIMAGE"

# ---------- 풀기 ----------
if [ -x "$NEW_BIN" ]; then
  log "이미 풀어 둔 폴더를 재사용: $NEW_DIR"
else
  if [ -e "$NEW_DIR" ]; then
    finish failed "설치 폴더가 있지만 ai-org-server가 없음(덮어쓰지 않음): $NEW_DIR" 1
  fi
  EXTRACT_DIR="$(mktemp -d -p "$APPS_DIR" ".extract-${LATEST_VERSION}.XXXXXX")"
  if ! (cd "$EXTRACT_DIR" && "$APPIMAGE" --appimage-extract > /dev/null); then
    finish failed "AppImage 풀기 실패(임시 폴더 $EXTRACT_DIR 남김)" 1
  fi
  mv "$EXTRACT_DIR/squashfs-root" "$NEW_DIR"
  rmdir "$EXTRACT_DIR" 2>/dev/null || true
  [ -x "$NEW_BIN" ] || finish failed "풀었지만 $NEW_BIN 이 없음" 1
  log "풀기 완료: $NEW_DIR"
fi

# ---------- 스모크(임시 데이터 폴더·임시 포트·인증 끔) ----------
if curl -fsS --max-time 2 "http://127.0.0.1:$SMOKE_PORT$HEALTH_PATH" > /dev/null 2>&1; then
  finish failed "스모크 포트 $SMOKE_PORT를 이미 누군가 쓰는 중" 1
fi
SMOKE_HOME="$(mktemp -d -p "$UPDATE_DIR" "smoke-${LATEST_VERSION}.XXXXXX")"
AI_ORG_HOME="$SMOKE_HOME/data" AI_ORG_PORT="$SMOKE_PORT" AI_ORG_WEB_PORT="$SMOKE_PORT" \
  AI_ORG_AUTH=off AI_ORG_USAGE_POLL=0 \
  nohup "$NEW_BIN" > "$SMOKE_HOME/server.log" 2>&1 < /dev/null &

stop_smoke() {
  # 이 스모크가 띄운 프로세스만(새 바이너리이면서 AI_ORG_HOME이 스모크 폴더인 것) 끈다.
  local p
  for p in $(pgrep -f "$NEW_BIN" || true); do
    if tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -qx "AI_ORG_HOME=$SMOKE_HOME/data"; then
      kill -TERM "$p" 2>/dev/null || true
    fi
  done
}

SMOKE_VERSION=""
for _ in $(seq 1 30); do
  if health_ok "$SMOKE_PORT"; then
    SMOKE_VERSION="$(curl -fsS --max-time 4 "http://127.0.0.1:$SMOKE_PORT/api/v1/system/info" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin).get("version",""))' 2>/dev/null || true)"
    break
  fi
  sleep 2
done
stop_smoke
sleep 3
if [ "$SMOKE_VERSION" != "$LATEST_VERSION" ]; then
  finish failed "스모크 실패(버전 '${SMOKE_VERSION:-응답 없음}', 기대 $LATEST_VERSION, 로그 $SMOKE_HOME/server.log)" 1
fi
log "스모크 통과: 포트 $SMOKE_PORT, version $SMOKE_VERSION"

# ---------- DB 온라인 백업 ----------
DB="$DATA_DIR/ai-org.db"
DB_BACKUP=""
if [ -f "$DB" ]; then
  if ! DB_BACKUP="$(python3 - "$DB" "$DB.bak-$CURRENT_VERSION" <<'PY'
import os, sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
cand, n = dst, 2
while os.path.exists(cand):
    cand, n = f"{dst}-{n}", n + 1
s = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
d = sqlite3.connect(cand)
s.backup(d)
d.close()
s.close()
d = sqlite3.connect(f"file:{cand}?mode=ro", uri=True)
ok = d.execute("PRAGMA integrity_check").fetchone()[0]
d.close()
if ok != "ok":
    print(f"{cand} integrity_check={ok}")
    sys.exit(1)
print(cand)
PY
)"; then
    finish failed "DB 백업 실패: $DB_BACKUP" 1
  fi
  log "DB 백업: $DB_BACKUP ($(stat -c %s "$DB_BACKUP")바이트, integrity_check ok)"
else
  log "DB 파일이 없어 백업을 건너뜀: $DB"
fi

# ---------- 유닛 교체·재시작 ----------
UNIT_BACKUP="$UNIT_FILE.bak-$CURRENT_VERSION"
n=2
while [ -e "$UNIT_BACKUP" ] && ! cmp -s "$UNIT_BACKUP" "$UNIT_FILE"; do
  UNIT_BACKUP="$UNIT_FILE.bak-$CURRENT_VERSION-$n"
  n=$((n + 1))
done
[ -e "$UNIT_BACKUP" ] || cp "$UNIT_FILE" "$UNIT_BACKUP"
log "유닛 백업: $UNIT_BACKUP"

OLD_EXEC="$(grep '^ExecStart=' "$UNIT_FILE")"
sed -i "s#^\(ExecStart=.*/\)ai-organization-${CURRENT_VERSION//./\\.}/usr/bin/ai-org-server[[:space:]]*\$#\1ai-organization-${LATEST_VERSION}/usr/bin/ai-org-server#" "$UNIT_FILE"
NEW_EXEC="$(grep '^ExecStart=' "$UNIT_FILE")"
if [ "$OLD_EXEC" = "$NEW_EXEC" ]; then
  finish failed "ExecStart를 바꾸지 못함: $OLD_EXEC" 1
fi
log "ExecStart: $OLD_EXEC → $NEW_EXEC"
systemctl --user daemon-reload

wait_healthy() {  # 최대 HEALTH_WAIT초
  local waited=0
  while [ "$waited" -lt "$HEALTH_WAIT" ]; do
    sleep 5
    waited=$((waited + 5))
    if systemctl --user is-active --quiet "$UNIT" && health_ok "$LIVE_PORT"; then
      return 0
    fi
  done
  return 1
}

# 재시작 직전 바쁨 재확인(리뷰 I2): 처음 확인한 뒤 내려받기·풀기·스모크·백업에 몇 분이 걸려
# 그 사이 실행·승인 대기가 생겼을 수 있다. 바쁘면 유닛을 원래대로 돌리고 미룬다.
# 받아 둔 AppImage·풀어 둔 폴더는 다음 실행에서 재사용한다(이번 DB 백업 파일은 남는다).
read -r BUSY BUSY_REASON <<< "$(busy_check)"
log "재시작 직전 바쁨 판단: $BUSY — $BUSY_REASON"
if [ "$BUSY" = busy ]; then
  cp "$UNIT_BACKUP" "$UNIT_FILE"
  systemctl --user daemon-reload
  finish deferred_busy "$BUSY_REASON — 준비는 끝났고 재시작만 미룸(다음 확인 때 다시 시도)"
fi

log "재시작: $UNIT"
systemctl --user restart "$UNIT" || true
if wait_healthy; then
  PID="$(systemctl --user show "$UNIT" -p MainPID --value)"
  EXE="$(readlink -f "/proc/$PID/exe" 2>/dev/null || true)"
  if [ -n "$EXE" ] && [ "$EXE" = "$(realpath "$NEW_BIN")" ]; then
    finish updated "$CURRENT_VERSION → $LATEST_VERSION 시작 성공(MainPID $PID)"
  fi
  log "헬스는 통과했지만 실행 파일이 예상과 다름: '$EXE'"
fi

log "$LATEST_VERSION 시작 실패. 최근 로그:"
journalctl --user -u "$UNIT" -n 40 --no-pager >> "$LOG_FILE" 2>&1 || true

# 복구(리뷰 I1): 새 버전이 시작하며 DB 스키마를 바꿨을 수 있으므로 서버를 멈추고 DB도 백업으로 되돌린다.
# 지금 DB·-wal·-shm은 지우지 않고 .failed-<새 버전>-<시각>으로 이름을 바꿔 남긴다(백업 파일은 복사만).
systemctl --user stop "$UNIT" || true
DB_NOTE="DB는 그대로"
if [ -n "$DB_BACKUP" ] && [ -f "$DB_BACKUP" ]; then
  FAILED_TAG="failed-$LATEST_VERSION-$(date +%Y%m%d%H%M%S)"
  MOVED_OK=1
  for f in "$DB" "$DB-wal" "$DB-shm"; do
    if [ -e "$f" ] && ! mv "$f" "$f.$FAILED_TAG"; then
      MOVED_OK=0
    fi
  done
  # 이름 바꾸기가 하나라도 실패하면 덮어쓰지 않도록 복원을 건너뛴다(서버는 아래에서 그대로 다시 켠다).
  if [ "$MOVED_OK" = 1 ] && [ ! -e "$DB" ] && cp "$DB_BACKUP" "$DB" && python3 - "$DB" <<'PY'
import sqlite3, sys
d = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
sys.exit(0 if d.execute("PRAGMA integrity_check").fetchone()[0] == "ok" else 1)
PY
  then
    DB_NOTE="DB를 $(basename "$DB_BACKUP")로 되돌림(실패한 DB는 *.$FAILED_TAG로 보관)"
  else
    DB_NOTE="DB 복원 실패 — 실패한 DB는 *.$FAILED_TAG, 백업은 $(basename "$DB_BACKUP")"
  fi
  log "$DB_NOTE"
fi
cp "$UNIT_BACKUP" "$UNIT_FILE"
systemctl --user daemon-reload
systemctl --user start "$UNIT" || true
if wait_healthy; then
  finish failed_rolled_back "$LATEST_VERSION 시작 실패, $CURRENT_VERSION 으로 복구함. $DB_NOTE" 1
fi
journalctl --user -u "$UNIT" -n 40 --no-pager >> "$LOG_FILE" 2>&1 || true
finish failed "$LATEST_VERSION 시작 실패, $CURRENT_VERSION 복구도 실패 — 사람이 확인 필요. $DB_NOTE" 1
