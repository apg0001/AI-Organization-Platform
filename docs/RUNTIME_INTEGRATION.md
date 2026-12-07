# Claude Code 런타임 연동

구현: `apps/server/src/ai_org/runtime/claude_code.py`(실행), `runtime/base.py`(계약), `runtime/activity.py`(도구 분류),
`services/runs.py`(실행 관리), `services/policy.py`(권한).

## 1. 연결 방식

공식 **Claude Agent SDK(Python, `claude-agent-sdk`)** 의 `ClaudeSDKClient`로 Claude Code CLI를 서브프로세스로 실행한다(ADR-004).
- `cli_path`를 사용자가 설치한 `claude`(PATH)로 지정 → SDK에 포함된 CLI 대신 사용자의 버전·로그인을 쓴다.
- 대안 비교: `claude -p --output-format stream-json`을 직접 다루면 의존성은 줄지만 권한 콜백(`can_use_tool`)·훅·중단을
  직접 구현해야 한다. Agent Teams는 실험 기능이고 `-p`/SDK에서 팀원이 생성되지 않아 쓰지 않는다(공식 문서 agent-teams).

검증 환경: Claude Code 2.1.326, claude-agent-sdk 0.2.189(번들 CLI 2.1.332), Raspberry Pi aarch64, 2026-11-25.

## 2. 인증

- 이 앱은 Claude 자격증명을 읽거나 저장하지 않는다. CLI에 로그인된 자격(`~/.claude/.credentials.json` 등)을 CLI가 직접 쓴다.
- 공식 문서의 인증 우선순위상 `ANTHROPIC_API_KEY`가 있으면 `-p`/SDK 실행은 구독 로그인보다 API 키를 쓴다 → `/system/info`가 경고한다.
- `--bare` 모드는 OAuth를 읽지 않으므로 쓰지 않는다.
- 이용 약관: Anthropic은 승인 없이 제3자 제품이 claude.ai 로그인을 제공하는 것을 허용하지 않는다(Agent SDK 개요).
  이 앱은 사용자 본인 컴퓨터에서 본인 CLI를 실행하는 로컬 도구다. 배포·공유 형태가 바뀌면 이 조건을 다시 검토한다(**검토 중**).

## 3. 실행 옵션(에이전트 한 턴)

| 옵션 | 값 | 이유 |
|---|---|---|
| `cwd` | 대화에 연결된 프로젝트, 없으면 `~/.ai-org/workspaces/<org>/<agent>` | 에이전트별 작업 폴더 분리 |
| `system_prompt` | `{"type":"preset","preset":"claude_code","append": 조직·역할 지침}` | Claude Code 기본 동작 유지 + 역할 부여 |
| `setting_sources` | `["project"]` | 사용자 전역 allow 규칙이 앱 승인을 건너뛰지 않게 |
| `disallowed_tools` | 권한에서 끈 도구 묶음(Bash 등) | deny 규칙은 모든 모드에서 우선 |
| `permission_mode` | default · acceptEdits · plan · auto (bypassPermissions·dontAsk 금지) | auto의 실제 Claude Code 동작은 미검증(§5) |
| `model` | 결정 순서(#106, `services/model_defaults.effective_model`): 에이전트 `model` → 조직 `policy.default_model` → 시스템 기본(`app_settings["models"]`) → 셋 다 없으면 `--model`을 넘기지 않음 = Claude Code 기본(서버 프로세스 환경의 `ANTHROPIC_MODEL`이 `~/.claude/settings.json`의 `model`보다 우선 — Claude Code의 규칙). 형식에 맞지 않는 저장값은 없는 것으로 본다 | 실행을 시작할 때 읽으므로 **다음 실행부터 적용**(실행 중인 작업은 그대로). `fable` 별칭은 담당자가 번들 CLI의 별칭 목록에서 확인했다고 보고(문서 작성 때 직접 확인하지 않음). **미검증**: `fable`·`opus`·`sonnet`·`haiku` 별칭을 실제 Claude Code가 받는지, 지정하지 않을 때 실제로 쓰이는 모델, `resume`으로 이어지는 세션에서 모델만 바꿔도 되는지(가짜 런타임은 모델을 무시) |
| `add_dirs` | 첨부 파일 폴더 | Read 도구로 첨부를 읽게 |
| `skills` | 에이전트에게 허용된 Skill 이름 | SDK의 Skills 제한 옵션 |
| `mcp_servers`, `strict_mcp_config=True` | 에이전트에게 허용된 MCP 서버의 원본 설정만 | 허용하지 않은 서버(사용자·프로젝트 설정)는 붙지 않음 |
| `plugins` | 허용된 플러그인 설치 경로(`{"type":"local"}`) | |
| `mcp_servers["org"]` | 위임 권한이 있을 때 인프로세스 MCP 서버(`delegate_task`, `request_review`) | 런타임 계약의 `OrgTool`을 SDK `create_sdk_mcp_server`로 노출. `MCP_TOOL_TIMEOUT`을 늘려 하위 작업을 기다림 |
| `resume` | 같은 대화·에이전트·작업 폴더의 이전 세션 ID | 대화 맥락 유지 |
| `include_partial_messages` | True | 텍스트 스트리밍 |
| `max_turns` | `AI_ORG_MAX_TURNS`(30) | 폭주 방지 |
| `hooks.PreToolUse` | 정책 훅(타임아웃 = 승인 대기 + 30초) | 아래 §5 |

설계 담당자 실행은 다르다: `tools=[]`, `setting_sources=[]`, `system_prompt`=설계 지침만, `output_format`=JSON 스키마.

## 4. 이벤트 정규화

| SDK 메시지 | RuntimeEvent |
|---|---|
| `SystemMessage(init)` | `session.started{session_id, model, tools, skills}` |
| `StreamEvent(content_block_delta/text_delta)`(하위 에이전트 제외) | `message.delta{text}` |
| `AssistantMessage` TextBlock / ToolUseBlock | `message{text}` / `tool.started{id, tool, input, subagent}` |
| `UserMessage` ToolResultBlock | `tool.completed` / `tool.failed{id}` |
| `ResultMessage` | `turn.completed{session_id, is_error, subtype, cost_usd, duration_ms, num_turns, structured_output, result, interrupted}` |
| 예외 | `error{message}` |

도구 입력 원문은 저장하지 않는다. `activity.target_of`가 경로·명령·검색어를 120자로 줄여 활동 패널에 쓴다.
비용(`total_cost_usd`)은 SDK가 계산한 추정치다.

### 서브 에이전트(#108)

- Claude Code 자체 서브 에이전트(`Agent`·`Task` 도구)는 위임 묶음(`delegate`)이라, `can_delegate`가 있는 에이전트만 호출할 수 있다(없으면 정책이 거부, `require_approval`에 `delegate`가 있으면 승인).
- 이 앱은 시작·끝만 알린다: `Agent`·`Task` 도구 시작 → `subagent.started`, 그 도구의 결과 → `subagent.finished`([API.md](API.md)). 서브 에이전트 안의 도구는
  `run.activity`에 `parent_tool_use_id`로 이어 붙는다. 서브 에이전트가 쓴 글(텍스트·스트리밍)은 저장·표시하지 않는다(부모 응답만 메시지가 된다).
- 조직 내부 위임(`delegate_task`·`request_review`·`run_plan`, `mcp__org__*`)과 다르다: 그쪽은 조직의 다른 에이전트를 같은 대화에서 별도 실행으로 띄우고
  메시지·작업(Task)으로 남기며, 서브 에이전트는 부모 실행 안에서 Claude Code가 띄우는 임시 작업자라 DB 기록이 없다.
- 가짜 런타임 표식 `[서브:종류:설명]`: Agent 도구 시작(권한 확인 포함) → 0.3초 뒤 서브 에이전트의 Read 도구(`parent_tool_use_id` 포함) → Agent 도구 끝.

## 5. 권한과 승인

1. 모든 도구 호출은 먼저 **PreToolUse 훅**에서 `policy.decide`로 판정된다(출처 `hook`): 꺼진 묶음 → 거부, 경로를 확정할 수 없는 셸 명령 → 사용자 승인,
   폴더 밖 시크릿 → 파일 도구 거부·셸 승인, 허용 범위 밖 경로 → 파일 도구는 거부(Glob `pattern`·Grep `glob` 포함)·셸은 사용자 승인
   (auto 모드만 예외: 시크릿이 아닌 폴더 밖 파일 읽기는 명시적 허용, 읽기 전용 셸 명령은 단순 통과 — #133. 시크릿은 기본 차단 방식으로
   점으로 시작하는 경로 조각·`/proc`·`/sys`·`/dev`·키·토큰 이름 등을 막는다, [SECURITY.md](SECURITY.md) §2.1), 허용 리스트 일치 → 허용
   (단 auto의 폴더 밖 읽기 셸 명령은 규칙에 맞아도 단순 통과), (auto가 아니면) `require_approval` 묶음 → 사용자 승인 대기, 그 외 → 통과.
   판단 순서와 허용 리스트는 [SECURITY.md](SECURITY.md) §3.
2. 훅은 거부하거나 통과시킬 뿐 `allow`를 반환하지 않는다(Claude Code 확인을 건너뛰어 권한을 넓히지 않음).
3. 그 뒤 Claude Code가 자체 규칙으로 확인을 요청하면 `can_use_tool`이 불린다.
   - default·acceptEdits·plan: 훅을 통과한 호출이면 다시 묻지 않고 허용한다.
   - auto: 훅에서 **명시적으로 허용된** 호출(사용자 승인·허용 규칙 일치·폴더 밖 파일 읽기, `PermissionDecision.explicit`)만 그렇게 허용한다.
     정책이 단순 통과시킨 호출이면 출처 `runtime`으로 정책에 다시 물어 사용자 승인 요청을 만든다.

권한 콜백은 `(도구, 입력, 출처)`를 받는다. 출처(`PermissionSource`)는 `hook`(PreToolUse) 또는 `runtime`(`can_use_tool`)이고,
승인 요청의 `source` 필드로 화면까지 전달된다. 권한은 호출마다 DB에서 다시 읽고, 권한 모드만 실행을 시작할 때의 값을 쓴다.

**auto 모드 미검증**: 위 3의 auto 동작은 가짜 런타임과 SDK 콜백을 직접 부르는 자동 테스트로만 확인했다. 실제 Claude Code에서
훅이 auto 분류기보다 먼저 불리는지, 분류기가 막을 때 `can_use_tool`로 되묻는지, auto를 지원하는 CLI 버전은 확인하지 않았다.

**가짜 런타임 표식**(`AI_ORG_RUNTIME=fake`, `runtime/fake.py`): `[셸:명령]`은 그 Bash 명령을 출처 `hook`으로 정책에 묻는다.
`[되묻기:명령]`은 같은 요청 뒤에, auto 모드이고 정책이 단순 통과시킨 호출이면 출처 `runtime`으로 한 번 더 묻는다(다른 모드에서는 다시 묻지 않는다).
한 메시지에 여러 개 쓸 수 있고 적힌 순서대로 처리하며, 명령에 `]`는 쓸 수 없다. 명령을 실제로 실행하지는 않는다.

**왜 훅인가(실측)**: `can_use_tool`만 쓰면 Claude Code가 묻지 않고 허용하는 읽기 전용 명령(`echo` 등)이 승인 없이 실행됐다.
**구조화 출력 주의(실측)**: Claude Code는 구조화 출력을 내부 도구 `StructuredOutput` 호출로 전달한다. 설계 담당자의 '모든 도구 거부'
정책이 이것까지 막아 결과를 받지 못했다 → 그 도구만 허용한다.

승인 대기는 `asyncio.Future`로 실행을 멈추고(`AI_ORG_APPROVAL_TIMEOUT`, 기본 900초), 사용자가 `POST /approvals/{id}/decision`으로
결정한다. 시간이 지나거나 실행이 끝나면 거부·만료 처리한다. 장기 대기용 `defer`/resume 방식은 Phase 5에서 검토한다.

## 6. 세션

- 한 턴 = 한 프로세스. 끝나면 `disconnect`. 다음 턴은 `AgentThread`(대화×에이전트)의 세션 ID로 `resume`.
- 작업 폴더가 바뀌면 resume하지 않는다(Claude Code는 세션을 작업 폴더 기준으로 찾는다).
- resume 시 MCP·도구·설정 플래그는 복원되지 않으므로 매 턴 다시 전달한다(공식 문서 sessions).
- 같은 세션을 두 프로세스가 동시에 이어 쓰지 않도록 같은 대화의 같은 에이전트 동시 실행을 막는다.
- 세션 기록은 Claude Code가 보관한다(기본 30일, `cleanupPeriodDays`).

## 7. 오류·재시도·중지

- SDK 예외·CLI 미설치·작업 폴더 없음 → `error` 이벤트 → 메시지 `error` 상태(자동 재시도 없음, 사용자가 '다시 생성').
- API 재시도는 Claude Code가 자체 수행한다(`system/api_retry`).
- 중지: `client.interrupt()` → 메시지 `interrupted`, 대기 승인 거부.
- 서버 재시작: `recover()`가 진행 중 상태를 `interrupted`/`expired`로 정리.

## 8. 동시성·자원

- 동시 실행 수 `AI_ORG_MAX_RUNS`(기본 2). 초과분은 `pending`으로 기다린다.
- 라즈베리 파이 실측: 단순 응답 약 5초, 설계 담당 턴 1~2분(구조화 출력 + 큰 명세).

## 9. 런타임 확장

`AgentRuntime` 프로토콜(`detect()`, `start(request, on_permission) → RunHandle`)을 구현하고 `main.create_app`의
`runtime_for`에 등록한다. 조직의 `Agent.runtime` 필드가 선택 키다(현재 `claude-code`만 허용). 다른 CLI도 '권한 콜백·중단·세션 ID'를
제공할 수 있어야 같은 정책을 지킬 수 있다.
