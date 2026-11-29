# 월터 집사 (walter-butler)

한 줄 요청과 저장소 경로를 주면, 7명의 집사가 브리프를 못 박고 → 수행원(`sz`/`claude`/`codex`)에게 맡기고 → 중간에 궤도를 고치고 → 증거가 있을 때만 통과시킨 뒤 요약만 올린다.
UI는 없다. `walter` CLI 하나이고, 모든 상태는 `.walter/` 아래 파일로 읽을 수 있다.
주인의 판단이 필요한 갈림길에서만 질문 카드를 남기고 종료 코드 3으로 멈춘다.

- 로컬 전용. 외부로 메시지를 보내거나 배포·결제하지 않는다. 요청에 그런 일이 들어 있으면 브리프에 "주인 확인 없이 실행 금지"로 적고, 실행은 주인이 한다.
- 런타임 의존성 0개(Node 내장 모듈만). devDependency는 `typescript`, `@types/node` 둘.
- 실제 `claude` 집사 + 실제 `claude` 수행원으로 작은 목표를 끝까지 돌려 확인했다([examples/real-run.md](examples/real-run.md): 세 줄짜리 요청이 한 번에 통과하면 71초·집사 6회·수행원 1회, 문지기가 한 번 반려하면 3분쯤). `codex`·`sz`는 아직 실제로 돌려 보지 않았다 — [검증 범위와 한계](#검증-범위와-한계).

## 설치

```bash
npm install
npm run build          # dist/src/cli.js
npm test               # 오프라인 테스트 전부(네트워크·실제 CLI 호출 없음)
alias walter="node $PWD/dist/src/cli.js"    # 또는 npm link
```

Node 22 이상, git 필요. `claude`, `codex`는 없어도 테스트와 mock 데모는 돈다.

## 5분 안에 돌려 보기 (오프라인)

```bash
mkdir -p examples/demo-repo && git -C examples/demo-repo init -q -b main
git -C examples/demo-repo commit -q --allow-empty -m init

walter init   --repo ./examples/demo-repo
walter doctor --repo ./examples/demo-repo
walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --dry-run --repo ./examples/demo-repo
walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --repo ./examples/demo-repo
walter status --repo ./examples/demo-repo
```

`--worker mock`만 주면 집사 두뇌도 mock이 된다. mock 집사는 `test/fixtures/scenarios/`의 고정 응답을 재생할 뿐 판단하지 않는다(요청문을 바꿔도 같은 브리프가 나온다). 엔진이 도는 것을 보는 용도다. 전체 기록은 [examples/demo.md](examples/demo.md).

실제 실행 로그(`WALTER_MOCK_DELAY_MS=400`, 관찰 주기 0.3초):

```
[init]       goal g-20261129-2215-d5ae · worktree .walter/worktrees/g-20261129-2215-d5ae · branch walter/g-20261129-2215-d5ae
[1 intent]   완료 기준 2개, 가정 2개, 질문 0개
[2 strategy] m1 mock / m2 mock
[4 redteam]  pre WARN (f1: c2는 테스트가 0개여도 통과로 보일 수 있다)
[5 arbiter]  PROCEED_WITH_CHANGES (근거: c2: 테스트 0개로도 통과하는 구멍을 막아야 한다. 계획을 다시 짤 만큼은 아니다.)
[m1]         착수 · 수행원 mock · 시도 1 · r0005-m1-work
[m1]         RUNNING 00:00 · commits 0 · files 0
[m1]         RUNNING 00:00 · commits 0 · files 1
[m1]         RUNNING 00:00 · commits 0 · files 2
[m1]         RUNNING 00:00 · commits 1 · files 2
[3 monitor]  KEEP (커밋과 로그가 이어지고 있고 브리프 범위 안이다)
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 확인
[m2]         착수 · 수행원 mock · 시도 1 · r0022-m2-work
[m2]         RUNNING 00:00 · commits 0 · files 0
[m2]         RUNNING 00:00 · commits 0 · files 1
[m2]         RUNNING 00:00 · commits 0 · files 2
[m2]         RUNNING 00:00 · commits 0 · files 3
[3 monitor]  KEEP (커밋과 로그가 이어지고 있고 브리프 범위 안이다)
[m2]         RUNNING 00:00 · commits 1 · files 3
[4 redteam]  post PASS
[6 gate]     PASS · m2.d1 m2.d2 c1 c2 확인
[7 retro]    프로파일 0줄 추가 · 교훈 1개
[done]       00:00 · <repo>/.walter/goals/g-20261129-2215-d5ae/REPORT.md
```

## 실제 수행원으로 쓰기

```bash
cd <작업할 저장소>
walter init            # 설치된 CLI의 --help를 읽어 .walter/config.json 기본값을 정한다
walter doctor          # 무엇이 잡혔는지 확인
walter run "<요청문>"   # 기본 후보: sz, claude, codex 중 쓸 수 있는 것
```

먼저 알아 둘 것:

- **작업 트리가 깨끗해야 시작한다.** 커밋 안 된 변경이 있으면 거부하고 `--allow-dirty`를 요구한다(커밋 안 된 변경은 작업 브랜치에 포함되지 않는다).
- **작업은 `walter/<goalId>` 브랜치의 worktree(`.walter/worktrees/<goalId>`)에서만 한다.** 원래 브랜치와 작업 트리는 건드리지 않는다. 결과를 받을지는 주인이 `git merge`로 정한다. walter는 `reset --hard`, `clean`, `push --force`, 브랜치 삭제를 하지 않는다.
- **수행원 권한은 `.walter/config.json`의 `extraArgs`가 정한다.** `walter init`이 이 PC에서 확인한 플래그로 채운 기본값은 아래와 같다. 마음에 들지 않으면 고쳐 쓴다.

  | 대상 | 기본 `extraArgs` (`--help`에 있을 때만) | 뜻 |
  |---|---|---|
  | 수행원 `claude`, `sz` | `--permission-mode auto --include-partial-messages` | 자동 승인 모드: 테스트 실행·커밋까지 스스로 하고, 위험한 동작은 Claude Code가 막는다. 생성 중 조각 받기: 긴 출력을 쓰는 동안에도 살아 있는지 본다(내용은 로그에 싣지 않는다) |
  | 수행원 `codex` | `--json --sandbox workspace-write --skip-git-repo-check` | 작업 폴더 안 쓰기 허용 |
  | 집사 두뇌 `claude` | `--tools "" --strict-mcp-config --disable-slash-commands --setting-sources project,local --no-session-persistence` + `--system-prompt` | 도구·MCP·스킬·개인 설정 없이 읽고 판단만. 세션 기록도 남기지 않는다 |
  | 집사 두뇌 `codex` | `--sandbox read-only --skip-git-repo-check --ephemeral` | 읽고 판단만 |

  수행원 권한을 `--permission-mode acceptEdits`로 낮추면 파일 수정만 되고 셸 명령은 승인 대기에 걸린다. 실제로 돌려 보니 그 상태로는 수행원이 테스트 실행도 커밋도 못 했다. 수행원이 권한에 막혀 아무것도 남기지 못하면, walter는 레드팀·재계획을 돌리지 않고 바로 질문 카드로 알린다.

  `--include-partial-messages`는 빼지 않는 편이 좋다. 실측으로 수행원이 600줄짜리 파일 하나를 쓰는 동안 스트림이 149초 동안 한 줄도 내지 않았고, 정체 기준은 90초다. 이 플래그가 없으면 쓰는 중인 수행원이 정체로 보인다. 예전에 만든 `.walter/config.json`에는 없으니 `adapters.claude.extraArgs`(`sz`도)에 더해 준다.
- **집사 호출은 가볍게, 수행원은 주인 환경 그대로.** 집사는 판단만 하므로 주인의 플러그인·MCP·스킬을 끌고 오지 않는다(실측: 호출당 맥락 약 12만 토큰 → 642토큰). 수행원은 주인의 Claude Code 환경 전체로 돈다.
- **Claude Code 세션 안에서 실행해도 된다.** walter가 띄우는 CLI는 부모 세션의 변수(`CLAUDE_CODE_SESSION_ID` 등)를 물려받지 않는 새 세션이다.

- **`sz`는 기본으로 꺼져 있다.** `/sz` 플러그인이 깔렸는지 CLI로 확인할 방법이 없어서다. `walter run --worker sz`로 지목하면 켜지고(설정에 남는다), 저장소에 `.sz/`가 있으면 켠 것으로 본다.
- 집사 두뇌는 기본 `claude -p`다. `--backend codex`는 그 목표에만 codex를 쓴다. 이때 설정에 적힌 집사 플래그·모델(claude용)은 넘기지 않고 codex `--help`에서 확인한 값을 쓴다. 계속 codex를 쓰려면 `.walter/config.json`의 `butler.backend`와 `butler.extraArgs`를 함께 바꾼다(위 표의 codex 줄).
- **첨부(`--attach`)** 의 상대 경로는 명령을 친 폴더 기준이다. 읽을 수 없으면 집사를 부르기 전에 코드 2로 끝난다. 본문(8KB까지)은 1번 집사에게 인라인하고, 수행원에게는 지시서에 절대 경로로 알려 준다(`.env`는 어느 쪽에도 넣지 않는다).

## 7인 집사

| # | 집사 | 하는 일 | 내는 것 | 코드로 강제하는 것 |
|---|---|---|---|---|
| 1 | 의도·기준 파악관 `intent` | 요청과 프로파일을 읽어 브리프 1장으로 못 박는다. 정말 모호한 것만 묻는다 | `TaskBrief` (완료 기준 ≤5, 질문 ≤3) | 질문 한도를 넘기면 묻지 않고 가정으로 적은 뒤 진행 |
| 2 | 전략·위임 지휘관 `strategy` | 누구에게, 어떤 마일스톤으로, 어떤 지시서로 맡길지. 한 번에 끝낼 일은 쪼개지 않는다 | `DelegationPlan` (마일스톤 1~5) | 설치 안 된 수행원 배정은 계약 위반 |
| 3 | 중간 관제·궤도 수정관 `monitor` | 수행원이 도는 동안 로그·커밋·경과 시간을 본다. 커밋이 없다는 것만으로는 멈추지 않고, 돌고 있는 긴 명령은 기다린다 | `KEEP` / `STEER` / `ABORT` / `ESCALATE` | 이미 한 지시의 반복, 근거 없는 ABORT 거부. 지시 3회·중단 2회를 넘기면 주인에게 |
| 4 | 직언·레드팀 검증관 `redteam` | 착수 전과 마감 직전에 반론 | `PASS` / `WARN` / `BLOCK`, 지적 ≤5 | 지적마다 근거 필수 |
| 5 | 총괄 중재자 `arbiter` | 집사끼리 부딪히면 브리프 기준으로 하나를 정한다. 예산 담당이 아니다 | `PROCEED` / `PROCEED_WITH_CHANGES` / `REVISE_PLAN` / `ORDER_FIX` / `ASK_OWNER` / `STOP` | BLOCK을 변경 없이 넘길 수 없다. 같은 충돌 2회면 주인에게 |
| 6 | 문지기·품질 게이트 `gate` | 완료 조건을 기준별로 확인 | `PASS` / `REJECT` + 기준별 증거 | **증거가 walter의 기록(변경 파일·커밋·실제로 실행된 명령이 낸 출력)을 인용하지 않으면 PASS를 REJECT로 내린다. 수행원이 쓴 글은 증거로 세지 않는다** |
| 7 | 기억·회고 기록관 `retro` | 주인 피드백과 삽질 로그로 프로파일을 갱신 | 프로파일 추가 줄, 교훈 | 네 절에 추가만. 중복은 거르고 주인이 쓴 줄은 건드리지 않는다 |

집사는 읽고 판단만 한다. 필요한 맥락(브리프, 계획, 로그 꼬리, diff 요약, 주인 답변 이력, 프로파일)은 엔진이 프롬프트에 인라인하고, 파일을 쓰는 것은 엔진과 수행원뿐이다. 모든 집사 출력은 JSON 계약 하나이고, 스키마가 깨지면 복구를 1회 요청한 뒤 그래도 깨지면 멈춘다(기본값으로 때우지 않는다).

## 흐름

```
INTAKE(1) → PLAN(2) → PRE_REDTEAM(4) ─PASS────────────────→ RUNNING(수행원 + 3)
                           └─WARN/BLOCK→ ARBITRATE_PRE(5) ──┘      │ 끝남
                                                                   ▼
        다음 마일스톤 ←─PASS─ GATE(6) ←──PASS── POST_REDTEAM(4)
              │                 │ REJECT → 같은 마일스톤 재작업      └─WARN/BLOCK→ ARBITRATE_POST(5)
              ▼ 마지막
           RETRO(7) → DONE          어느 단계든: 주인 판단이 필요하면 AWAITING_OWNER(코드 3), 못 가면 BLOCKED(코드 4)
```

상태 머신은 순수 함수 `reduce(state, event)` 하나다(`src/orchestrator/reducer.ts`). 시계·파일·난수를 건드리지 않아 같은 이벤트를 다시 넣으면 같은 상태가 나온다. 한 번에 한 마일스톤, 한 명의 수행원만 돈다.

## 명령

| 명령 | 하는 일 | 종료 코드 |
|---|---|---|
| `walter init [--repo path]` | `.walter/`와 `owner-profile.md` 골격, 설정 기본값(이미 있으면 건드리지 않는다. 기본값을 다시 받으려면 `config.json`을 지우고 실행) | 0 |
| `walter run <요청문> [--repo path] [--worker sz,claude,codex,mock] [--backend claude\|codex\|mock] [--dry-run] [--max-hours N] [--allow-dirty] [--attach 파일]...` | 새 목표를 만들어 끝까지 돈다. `--dry-run`은 계획과 착수 전 검증까지만 | 0 / 3 / 4 / 2 |
| `walter resume [goalId]` | 멈춘 목표를 이어 간다(질문 답변 뒤, 중단 뒤, 프로세스가 죽은 뒤) | 0 / 3 / 4 / 2 |
| `walter status [goalId] [--json]` | 단계, 마일스톤, 상한 사용량, 최근 이벤트 5건(시간 박동 `TICK` 제외), 열린 질문. `--json`은 `GoalState` 그대로 | 0 |
| `walter steer <문구> [--goal id] [--abort]` | 도는 수행원에게 지시를 넣는다(다음 관찰에 반영). 이후 마일스톤의 지시서와 집사 판단에도 남는다. `--abort`는 멈추고 중단 확인을 받는다 | 0 |
| `walter approve <questionId> [--choose N] [--note "..."] [--resume]` | 질문 카드에 답한다. `--resume`을 붙이면 바로 이어서 실행 | 0 / 3 / 4 |
| `walter retro [goalId] [--feedback "좋다/별로/이건 빼줘"]` | 끝난 목표에 피드백을 붙여 프로파일을 갱신. 피드백 없이 부르면 지난 회고를 보여 준다 | 0 |
| `walter doctor` | node·git·수행원·집사 두뇌 점검 표. 없는 것이 있어도 실패하지 않는다 | 0 |

모든 명령은 `--repo path`를 받는다(기본: 현재 폴더).

종료 코드: `0` 완료 · `3` 주인 결정 대기(질문 카드 있음) · `4` 중단·차단(보고서 있음) · `2` 사용법·IO·복구 오류.

## 주인에게 묻는 방식

실행 중에 표준입력을 기다리지 않는다. 질문 카드 파일을 남기고 코드 3으로 끝난다.

```
[init]       goal g-20261129-2033-622d · worktree .walter/worktrees/g-20261129-2033-622d · branch walter/g-20261129-2033-622d
[1 intent]   완료 기준 2개, 가정 2개, 질문 0개
[2 strategy] m1 mock / m2 mock
[4 redteam]  pre BLOCK (f1: c1을 검증할 실행 단계가 계획 어디에도 없다)
[5 arbiter]  ASK_OWNER (근거: c1 검증 누락은 고치면 되지만, done 명령을 넣을지는 범위에 대한 주인의 판단이다.)
── 주인님 결정이 필요합니다 (q-64217dc7) ────────────────────────────────
무엇: 계획을 레드팀 지적대로 줄일까요?
왜:   이 결정 없이는 1번 마일스톤의 범위를 정할 수 없습니다.
근거: redteam f1 (브리프 c1을 검증할 단계가 없음) / redteam f2 (done은 요청에 없는 가정)
선택지
  1) 레드팀안 반영 — done 명령을 빼고 c1 검증을 넣습니다. 검증 가능해지고, 완료 처리 기능은 다음 판으로 미룹니다.
  2) 원안 유지 — 기능은 다 들어가지만 c1은 '확인 불가'로 남을 수 있습니다.
  3) 중단 — 지금까지의 산출물만 남기고 멈춥니다.
다음: walter approve q-64217dc7 --choose 1
$ echo $?
3
$ walter approve <questionId> --choose 1 --note "성능 측정은 빼고"
답을 기록했습니다. 이어서 실행하려면: walter resume
$ walter resume
```

질문은 두 종류다.

- **집사가 만든 질문**(1번의 브리프 질문, 5번의 `ASK_OWNER`): 답과 메모를 들고 그 집사를 다시 부른다. `--note`만으로도 답할 수 있다.
- **엔진이 만든 질문**(상한 도달, 위험 신호, 권한에 막힌 수행원, 잘린 로그): 선택지마다 갈 곳이 정해져 있어 `--choose`가 필요하다. "한 번 더"는 그 한 번의 실행이다. 또 상한에 걸리면 또 묻는다.

주인이 한 말은 한 번이면 된다. 답과 메모(`--note`), `walter steer`로 넣은 지시는 이후 모든 집사 호출에 "주인 답변 이력"으로 들어가고, 메모와 지시는 그 뒤의 수행원 지시서에도 "주인이 직접 한 말"로 실린다(마일스톤이 바뀌어도 남는다).

상한: 관제 주기 4관찰(관찰 간격 15초), 정체 6관찰, 지시 3회, 중단 2회, 게이트 반려 3회, 시도 4회(마일스톤당), 재계획 2회, 전체 4시간. `.walter/config.json`의 `limits`로 바꾼다. 주인을 기다린 시간은 4시간에서 뺀다. 집사 호출 하나의 제한 시간은 `butler.timeoutMs`(기본 300초).

## `.walter/`

```
.walter/
├── config.json              # butler{backend,model,extraArgs,timeoutMs}, adapters{claude,codex,sz}, limits
├── ACTIVE_GOAL_STATE        # 지금 목표를 가리키는 포인터
├── owner-profile.md         # 취향 / 금지 / 일하는 방식 / 실패 교훈 (직접 고쳐도 된다)
├── goals/<goalId>/
│   ├── events.jsonl         # append-only 이벤트(한 줄 = seq, at, event, effects)
│   ├── goal.json            # 최신 상태 스냅샷
│   ├── brief.md  plan.md    # 사람이 읽는 사본
│   ├── questions/q-*.json   # 질문 카드(chosen, note가 채워진다)
│   ├── owner-inbox.jsonl    # walter steer 입력
│   ├── runs/<runId>/        # order.md, stdout.jsonl, stderr.log, transcript.log, tool-output.log, result.json
│   ├── REPORT.md            # 주인용 리포트
│   └── retro.md
└── worktrees/<goalId>/      # 작업 트리
```

`.walter/`는 `.git/info/exclude`로 무시한다(저장소의 `.gitignore`는 고치지 않는다). 프롬프트에 인라인하는 로그·파일은 토큰·키 패턴을 `***`로 가리고, `.env`는 넣지 않는다.

복구: `resume`은 스냅샷을 읽고 그 뒤 이벤트만 재생한다. 이벤트 로그 마지막 줄이 잘려 있으면 그 줄을 `events.recovered.jsonl`로 옮겨 보존하고, 수행원이 돌던 중이었다면 추측으로 잇지 않고 주인에게 묻는다. 스냅샷이 로그보다 앞서 있으면 아무것도 바꾸지 않고 코드 2로 끝낸다.

## 소스 구조

```
src/types.ts                 전체 타입, 상한 기본값
src/orchestrator/reducer.ts  순수 상태 머신 ← 핵심
src/orchestrator/effects.ts  효과 실행(집사 호출, 수행원, 보고서, 프로파일)
src/orchestrator/engine.ts   이벤트 루프
src/orchestrator.ts          start / resume / answer / steer / feedback 조립
src/butlers/*.ts             집사 7명: 프롬프트 + 계약 검증 + 코드 강제 규칙
src/runners/{cli,mock}.ts    집사 두뇌(claude -p / codex exec / 스크립트 큐)
src/adapters/*.ts            수행원 4개. cliworker.ts가 자식 프로세스를 다룬다
src/store.ts  src/report.ts  .walter/ 읽기·쓰기 / 주인이 읽는 글
src/cli.ts                   walter 명령
```

구현 중 내린 판단은 [DECISIONS.md](DECISIONS.md)에 이유·비용과 함께 적었다. 코드 주석과 그 문서의 `§번호`는 이 MVP를 만들 때 쓴 구현 지시서(저장소에는 없다)의 절 번호다.

## 환경변수

| 변수 | 뜻 |
|---|---|
| `WALTER_CLAUDE_BIN` / `WALTER_CODEX_BIN` / `WALTER_SZ_BIN` | 수행원 실행 파일 바꾸기(기본 `claude` / `codex` / `claude`) |
| `WALTER_MOCK_SCENARIO` | mock 집사 시나리오 이름 또는 경로(기본 `demo`; `gate-reject`, `ask-owner`) |
| `WALTER_MOCK_SCRIPT` | mock 수행원 스크립트 경로(기본 `test/fixtures/scripts/<마일스톤>.json`) |
| `WALTER_MOCK_DELAY_MS` | mock 수행원이 단계마다 쉬는 시간(데모용) |

## 검증 범위와 한계

- `npm test`: 오프라인 테스트 전부 통과. 수행원 어댑터는 가짜 CLI(`test/fixtures/bin/fake-*.mjs`)로 argv·NDJSON 파싱·`--resume` 재시작·SIGTERM→SIGKILL을 확인했다.
- **실제로 돌려 본 것**: `claude`(Claude Code 2.1.332)를 집사 두뇌와 수행원으로 써서 작은 목표를 `DONE`까지 여러 번([examples/real-run.md](examples/real-run.md)). 레드팀 지적 → 문지기 반려 → 재작업 → 통과가 실제 모델로 일어났다. 권한에 막힌 수행원을 두고 5번 집사가 주인에게 묻는 장면도 실제로 나왔다.
- **실제 모델에 따로 물어 본 것**: 3번 집사(커밋 없이 12분 도는 구간, 실행 중인 명령, 오래된 침묵, 끝나지 않는 명령)와 6번 집사(검증을 실제로 돌린 실행, 말로만 통과했다는 실행, 보고에 출력을 지어 적은 실행)에게 만든 기록을 주고 판정을 받았다. 숫자는 [DECISIONS.md](DECISIONS.md)에 있다.
- **실제로 돌려 보지 않은 것**: `codex`·`sz` 수행원, `codex` 집사 두뇌(가짜 CLI 테스트와 `--help` 확인만), 실제 실행 도중의 관제 판정(STEER·ABORT·ESCALATE), 마일스톤 하나가 수십 분 걸리는 큰 목표. `codex`가 긴 출력을 쓰거나 긴 명령을 돌리는 동안 무엇을 내는지도 확인하지 못했다(조용하면 관제가 한 번은 기다린다). 처음 쓸 때는 작은 요청으로 `--dry-run`부터 해 보기를 권한다.
- 엔진은 완료 기준의 검증 명령을 직접 실행하지 않는다(집사가 쓴 명령을 셸에서 돌리지 않기 위해서다). 문지기는 walter가 기록한 것(변경 파일·커밋·`tool-output.log`에 모은 도구 출력)으로 판정한다. 인용한 문구가 도구 출력에는 없고 수행원이 쓴 글(완료 보고 포함)에만 있으면, 바뀐 파일 이름을 곁들여도 통과시키지 않는다. 남는 구멍은 셋이다: 수행원이 명령 자체를 꾸미면(`echo`로 출력 흉내) 문자열 대조로는 못 잡고, 따옴표 인용 없이 바뀐 파일이나 커밋만 든 증거(어디에도 없는 인용에 파일 이름을 붙인 것 포함)는 통과하며, 인용한 기록이 그 기준에 맞는 증거인지는 4·6번 집사의 판단이다.
- 작업 크기에 따라 집사를 건너뛰는 기능은 없다. 가장 작은 목표도 집사 6회(의도 → 전략 → 착수 전 레드팀 → 마감 레드팀 → 문지기 → 회고)와 수행원 1회를 쓴다. 3번 집사는 수행원이 1분 넘게 돌 때만, 5번 집사는 레드팀이 지적했을 때만 부른다. 검수를 줄이는 손잡이는 일부러 두지 않았다(이유는 [DECISIONS.md](DECISIONS.md)).
- 수행원은 한 번에 하나만 돈다. 계획의 `parallelGroup`은 자리만 있다.
- 죽은 엔진이 남긴 수행원 프로세스는 `resume` 때 `ps`로 이 목표의 것인지 확인한 뒤에만 끝낸다. 확인하지 못하면 건드리지 않고 알린다.
- git 저장소 "최상위"가 아닌 폴더에서는 브랜치 없이 제자리에서 작업하고 커밋을 만들지 않는다.
