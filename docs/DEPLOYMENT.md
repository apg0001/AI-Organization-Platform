# 실행·배포

## 현재: 로컬 개발 실행

README의 설치 후 `./scripts/dev.sh`. 백엔드 `127.0.0.1:8000`, 웹 `127.0.0.1:3000`.

## 로컬 운영 실행(빌드본)

```bash
npm run build                                  # apps/web/dist
apps/server/.venv/bin/ai-org-server &          # API
npx --workspace @ai-org/web vite preview       # 127.0.0.1:3000에서 dist 제공 + /api 프록시
```

### 단일 프로세스(백엔드가 화면도 제공)

```bash
npm run build
AI_ORG_WEB_DIST=apps/web/dist apps/server/.venv/bin/ai-org-server   # http://127.0.0.1:8000
```

`AI_ORG_WEB_DIST`가 있으면 백엔드가 웹 빌드를 `/`에서 제공한다(화면 주소는 index.html로 대체, `/api`는 대체하지 않음).
데스크톱 번들은 번들 안의 `web/`을 자동으로 쓴다.

## 데이터

`~/.ai-org/`(ai-org.db, uploads/, workspaces/, designer/, runtime/activity.json, update/). 백업은 서버를 멈춘 뒤 폴더를 복사한다.

## 자동 업데이트(서버 설치·라즈베리 파이, #140)

systemd 사용자 유닛(`ai-org.service`)으로 풀어 둔 AppImage 서버를 돌리는 헤드리스 설치에서, 새 릴리스를 매일 확인해 자동으로 올린다.
스크립트: `scripts/pi-auto-update/`(설명은 그 폴더 README). 데스크톱 앱의 자동 업데이트는 별도다(#141 예정, 미구현).

- **설치**: `scripts/pi-auto-update/install.sh` — 스크립트를 `~/.local/share/ai-org/`에, 유닛을 `~/.config/systemd/user/ai-org-auto-update.{service,timer}`에 복사하고
  타이머를 켠다. 이미 있는 파일이 다르면 `.bak-<시각>`으로 남긴다. 필요 명령: curl·python3·flock·systemctl·sha256sum.
- **끄기**: `~/.ai-org/update/disabled` 파일을 만든다(결과 `disabled`, 다시 켜려면 그 파일을 지운다).
- **제거**: `systemctl --user disable --now ai-org-auto-update.timer` 뒤 세 파일을 직접 지우고 `systemctl --user daemon-reload`.
- **언제**: 매일 04:00(최대 15분 무작위 지연). 꺼져 있어 놓친 실행은 켜진 뒤 한 번 돈다. 바로 한 번: `systemctl --user start ai-org-auto-update.service`,
  미리 보기: `~/.local/share/ai-org/ai-org-auto-update.sh --dry-run`.
- **바쁘면 미룬다**(`deferred_busy`): 서버가 쓰는 바쁨 신호(`runtime/activity.json`)에 실행 중인 실행·승인 대기가 있으면 미룬다. 서버가 켜져 있는데
  신호 파일이 없거나 5분 넘게 오래됐거나 그 pid가 없으면 판단 근거가 없어 미룬다. 서버가 꺼져 있으면 진행한다.
  예외: 신호 파일을 쓰지 않는 옛 서버(0.9.0 이하)에서 처음 넘어갈 때만 `AI_ORG_UPDATE_ALLOW_NO_ACTIVITY=1`(파일이 아예 없을 때만 진행).
- **단계**: 최신 릴리스 조회(공개 GitHub API) → 바쁨 확인 → AppImage 내려받기·크기·sha256 확인 → 풀기 → 임시 포트(8771) 스모크(헬스·버전)
  → DB 온라인 백업(`ai-org.db.bak-<이전 버전>`, integrity_check) → 유닛 백업·`ExecStart` 교체 → **재시작 직전 바쁨 재확인**(바쁘면 유닛을 되돌리고 미룸)
  → 재시작 → 헬스 확인(최대 90초) → 실패 시 서버를 멈추고 DB를 백업으로 되돌리고(실패한 DB는 `.failed-<버전>-<시각>`으로 보관) 이전 유닛으로 복구(`failed_rolled_back`).
- **사전 릴리스 포함**이 기본(`AI_ORG_UPDATE_PRERELEASE=1`): 지금까지의 릴리스가 모두 사전 릴리스라 빼면 업데이트가 돌지 않는다. 정식 릴리스를 내기 시작하면 0을 권장.
- **상태 확인**: 웹 '화면 설정 → 시스템 정보'(마지막 확인 시각·현재·최신 버전·결과·로그 파일 이름), API `GET /api/v1/system/update`,
  서버 컴퓨터에서 `~/.ai-org/update/status.json`·`~/.ai-org/update/update.log`(1MB를 넘으면 `update.log.1`로 하나만 보관).
- 오래된 설치본(`~/Applications/ai-organization-<버전>`)·AppImage·DB 백업·유닛 백업은 **자동으로 지우지 않는다**(사람이 정리).
스키마 변경 시 마이그레이션 정책은 DATABASE.md.

## 데스크톱 앱

구조·결정: [ADR-009](decisions/ADR-009-desktop-tauri.md). 코드: `apps/desktop`(Tauri 2), `apps/desktop/sidecar/server.py`(백엔드 진입점).

### 설치 파일(GitHub Release)

| OS | 파일 |
|---|---|
| Linux x64 / arm64 | `.deb`, `.AppImage` |
| macOS(Apple Silicon) | `.dmg` |
| Windows x64 | `-setup.exe`(NSIS) |

- **먼저 Claude Code CLI를 설치하고 로그인**한다(`claude` 실행). 앱은 CLI를 포함하지 않는다.
- 서명하지 않은 빌드다. macOS는 처음 열 때 경고가 뜨면 `xattr -dr com.apple.quarantine "/Applications/AI Organization.app"` 후 다시 연다.
  Windows는 SmartScreen에서 `추가 정보 → 실행`. Linux AppImage는 `chmod +x` 후 실행(FUSE 필요, 없으면 `--appimage-extract-and-run`).
- 데이터는 브라우저 실행과 같은 `~/.ai-org`를 쓴다(두 방식을 동시에 실행하지 않는다 — 앱은 한 번만 실행되게 막혀 있다).

### 동작

- 시작하면 내장 백엔드를 루프백 임의 포트로 띄우고, 준비되면 창에 화면을 연다(첫 실행 시 몇 초).
- 창을 닫으면 트레이로 숨고 작업은 계속된다. 종료는 트레이 메뉴 `종료`.
- 트레이 메뉴: 실행 중인 에이전트 수, 승인 대기 수, 사용량(켜져 있을 때), 열기, 종료. 3초마다 갱신.
- 네이티브 알림: 승인 요청, 작업 완료·실패(사용자 대화의 응답, 위임 하위 실행 제외), 사용량 임계치.
- Linux 트레이는 AppIndicator(StatusNotifier) 지원이 필요하다. GNOME은 'AppIndicator' 확장을 켠다.

### 검증 상태(2026-11-25)

- CI: Linux x64·arm64, macOS(Apple Silicon), Windows x64 빌드 성공. 모든 OS에서 백엔드 스모크(시작 2~3초, 웹·요약 API, 앱 종료 시 정상 종료),
  Linux 가상 화면에서 앱 실행 스모크(앱 → 내장 백엔드 응답 → 앱 종료 시 백엔드도 종료).
- Raspberry Pi(aarch64)에서 CI가 만든 AppImage를 가상 화면으로 실행해 창에 첫 화면(계정 만들기)이 뜨는 것을 확인.
- 세션 D-Bus가 없는 가상 화면에서는 앱 시작 후 백엔드 응답까지 약 33초 걸렸다(사이드카 단독은 2~3초 — GTK 초기화의 D-Bus 대기로 보임).
  일반 데스크톱 환경의 시작 시간과 macOS·Windows의 실제 창·트레이·알림은 아직 눈으로 확인하지 않았다.

### 직접 빌드

```bash
npm ci && npm run build
python3 -m pip install ./apps/server "pyinstaller>=6.11"
scripts/build-sidecar.sh                          # apps/desktop/src-tauri/binaries/ai-org-server-<target>
cd apps/desktop && npx @tauri-apps/cli@2.12.6 build
```

Rust(rustup)와 OS별 Tauri 의존성이 필요하다(Linux: `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev`).
CI(`.github/workflows/desktop.yml`)가 OS별로 빌드하고, 백엔드 스모크(`scripts/smoke_sidecar.py`)와 Linux 가상 화면 실행
스모크(`scripts/smoke_desktop.py`)를 돌린다. 태그 `v*`를 올리면 같은 이름의 GitHub Release에 설치 파일을 올린다.

### 브라우저 알림(데스크톱 앱 없이)

왼쪽 아래 `화면 설정 → 브라우저 알림 켜기` → 권한 허용. 탭이 보이지 않을 때만 승인 요청·작업 완료/실패·사용량 경고를 알린다.

## 앱으로 설치(PWA)

운영 빌드 화면(단일 프로세스 모드, 데스크톱 설치 파일의 헤드리스 서버)은 PWA로 설치할 수 있다. Chrome·Edge 주소창의 설치 버튼, 휴대폰은 '홈 화면에 추가'.

- **HTTPS 또는 `localhost`에서만** 설치·서비스 워커가 동작한다(브라우저 규칙). 다른 컴퓨터에서는 SSH 터널(`ssh -N -L 8770:127.0.0.1:8770 …` 후 `http://localhost:8770`)로 열면 설치된다. LAN IP로 직접 여는 방식은 서버가 막고(루프백 전용), 막지 않더라도 HTTP라 설치되지 않는다.
- 서비스 워커는 해시된 정적 파일만 캐시하고 화면 HTML은 네트워크 우선이다. `/api`·WebSocket은 캐시하지 않는다. 서버에 닿지 않으면 마지막 화면만 뜨고 데이터는 보이지 않는다.
- 데스크톱 앱 창과 개발 서버(`npm run dev`)에서는 등록하지 않는다.
- 검증(2026-11-25): 운영 빌드를 백엔드로 제공해 Chrome에서 서비스 워커 등록·제어, 캐시에 `/api` 0건, 오프라인 새로고침 시 마지막 화면, 설치 가능성 검사에서 매니페스트·아이콘 오류 없음(시크릿 창 제외 사유만)을 확인했다. 휴대폰 실제 설치는 아직 확인하지 않았다.

## 라이선스

배포물에는 LICENSE(Apache-2.0), NOTICE, THIRD_PARTY_NOTICES.md를 함께 넣는다(Apache-2.0 §4, MIT 고지 유지).

## 하지 않는 것

원격 서버 배포, 외부 노출(리버스 프록시 포함). 루프백 바인딩만 지원한다.
