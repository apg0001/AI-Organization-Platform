# 서버 설치 자동 업데이트(#140)

헤드리스 서버 설치(라즈베리 파이 등: `~/Applications/ai-organization-<버전>/`에 풀어 둔 AppImage를
systemd 사용자 유닛 `ai-org.service`가 실행)를 새 릴리스가 나오면 자동으로 올린다.

| 파일 | 역할 |
|---|---|
| `ai-org-auto-update.sh` | 확인·업데이트 1회 실행(`--dry-run`이면 조회·비교·바쁨 판단만, 쓰기 없음) |
| `ai-org-auto-update.service` | 위 스크립트를 실행하는 oneshot 유닛(ai-org.service와 별개라 재시작에도 끊기지 않음) |
| `ai-org-auto-update.timer` | 매일 04:00(+최대 15분) 실행, 놓친 실행은 다음 부팅 뒤 |
| `install.sh` | 위 파일을 `~/.local/share/ai-org/`·`~/.config/systemd/user/`에 설치하고 타이머를 켠다 |

## 한 번의 실행 순서

1. 끄기 파일(`~/.ai-org/update/disabled`)이 있으면 `disabled`로 끝.
2. 공개 GitHub API(인증 없음)로 최근 릴리스 5개 조회, 사전 릴리스 포함, 이 컴퓨터 아키텍처의 AppImage가 있는 가장 높은 버전.
3. 현재 버전(유닛 ExecStart 경로의 `ai-organization-<버전>`)보다 높지 않으면 `up_to_date`.
4. 바쁨 판단(아래) → 바쁘면 `deferred_busy`.
5. 내려받기(임시 이름 → 크기·sha256 확인 → 최종 이름), `--appimage-extract`로 `ai-organization-<버전>`에 풀기. 이미 있으면 재사용, 내용이 다르면 덮어쓰지 않고 실패.
6. 스모크: 임시 데이터 폴더·포트 8771·인증 끔으로 띄워 health ok·version 일치 확인 후 그 프로세스만 종료.
7. DB 온라인 백업 `ai-org.db.bak-<이전 버전>`(있으면 `-2`…), `integrity_check`.
8. 유닛 백업 `.bak-<이전 버전>` → ExecStart의 버전 경로만 교체 → daemon-reload.
9. **재시작 직전 바쁨 재확인**: 준비하는 몇 분 사이 실행·승인 대기가 생겼으면 유닛을 되돌리고 `deferred_busy`(받아 둔 파일·폴더는 다음에 재사용).
10. restart → 90초 헬스 확인(실행 파일 실제 경로까지).
11. 실패하면 서버 stop → **DB를 7의 백업으로 되돌림**(지금 DB·`-wal`·`-shm`은 지우지 않고 `.failed-<새 버전>-<시각>`로 이름 바꿔 보관) → 유닛 복원 → start → 헬스 → `failed_rolled_back`(복구도 실패하면 `failed`). 메시지에 DB 복원 여부를 적는다. 새 버전이 돌던 짧은 사이의 DB 변경은 `.failed-…` 파일에만 남는다.

## 사전 릴리스

기본값은 사전 릴리스 포함(`AI_ORG_UPDATE_PRERELEASE=1`)이다. 지금까지(0.1.0~0.9.0) 모든 릴리스가 사전 릴리스라
0이면 자동 업데이트가 한 번도 돌지 않는다. 정식 릴리스를 내기 시작하면 유닛에 `Environment=AI_ORG_UPDATE_PRERELEASE=0`을 권장한다.

결과는 `~/.ai-org/update/status.json`(서버가 시스템 정보 화면에 보인다), 로그는 `~/.ai-org/update/update.log`(1MB 넘으면 `.1`로 회전).

## 바쁨 판단

서버는 `~/.ai-org/runtime/activity.json`에 `{pid, version, running_runs, pending_approvals, updated_at}`을 30초마다·상태 변화 때 쓴다.

- `ai-org.service`가 꺼져 있음 → 진행(끊길 작업이 없다).
- 파일의 pid가 살아 있고 `updated_at`이 5분 이내 → 실행 중 또는 승인 대기가 1건이라도 있으면 미룸, 없으면 진행.
- 서버는 켜져 있는데 파일이 없음·깨짐·5분 넘음·pid 없음 → 판단 근거 부족 → **미룸**.
  - 바쁨 신호를 쓰지 않는 옛 서버(0.9.0 이하)에서 처음 넘어갈 때만 `AI_ORG_UPDATE_ALLOW_NO_ACTIVITY=1`로 직접 한 번 실행한다(작업이 없는지 사람이 확인한 뒤).

## 하지 않는 것

- 오래된 설치본(`~/Applications/ai-organization-*`, AppImage)·DB 백업·유닛 백업·스모크 폴더(`~/.ai-org/update/smoke-*`)는 지우지 않는다. 디스크가 차면 사람이 정리한다.
- 데스크톱 앱 자동 업데이트는 #141.
