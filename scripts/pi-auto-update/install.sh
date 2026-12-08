#!/usr/bin/env bash
# 서버 자동 업데이트(#140) 설치: 스크립트와 systemd 사용자 유닛을 복사하고 타이머를 켠다.
#   스크립트 → ~/.local/share/ai-org/ai-org-auto-update.sh
#   유닛     → ~/.config/systemd/user/ai-org-auto-update.{service,timer}
# 이미 있는 파일은 내용이 같으면 그대로 두고, 다르면 .bak-<시각>으로 남긴 뒤 바꾼다(지우지 않는다).
#
# 끄기(일시): touch ~/.ai-org/update/disabled   (다시 켜기: 그 파일을 지운다)
# 제거:       systemctl --user disable --now ai-org-auto-update.timer
#             그 뒤 위 세 파일을 직접 지우고 systemctl --user daemon-reload
# 바로 한 번 실행: systemctl --user start ai-org-auto-update.service
# 확인:       ~/.local/share/ai-org/ai-org-auto-update.sh --dry-run
#             cat ~/.ai-org/update/status.json; tail ~/.ai-org/update/update.log
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="$HOME/.local/share/ai-org"
UNIT_DIR="$HOME/.config/systemd/user"
STAMP="$(date +%Y%m%d%H%M%S)"

install_file() {  # $1=원본 $2=대상 $3=권한
  if [ -e "$2" ]; then
    if cmp -s "$1" "$2"; then
      echo "그대로: $2"
      return
    fi
    cp -p "$2" "$2.bak-$STAMP"
    echo "기존 파일 보관: $2.bak-$STAMP"
  fi
  install -m "$3" "$1" "$2"
  echo "설치: $2"
}

for cmd in curl python3 flock systemctl sha256sum; do
  command -v "$cmd" > /dev/null || { echo "필요한 명령이 없습니다: $cmd" >&2; exit 1; }
done

mkdir -p "$BIN_DIR" "$UNIT_DIR"
install_file "$SRC/ai-org-auto-update.sh" "$BIN_DIR/ai-org-auto-update.sh" 755
install_file "$SRC/ai-org-auto-update.service" "$UNIT_DIR/ai-org-auto-update.service" 644
install_file "$SRC/ai-org-auto-update.timer" "$UNIT_DIR/ai-org-auto-update.timer" 644

systemctl --user daemon-reload
systemctl --user enable --now ai-org-auto-update.timer
systemctl --user list-timers --all | grep ai-org-auto-update || true

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
  echo "주의: 로그아웃 상태에서도 타이머가 돌려면 'sudo loginctl enable-linger $USER'가 필요합니다." >&2
fi
echo "완료. 첫 확인 전 점검: $BIN_DIR/ai-org-auto-update.sh --dry-run"
