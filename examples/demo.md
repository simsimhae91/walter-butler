# mock 데모 실행 기록

네트워크도 실제 `claude`/`codex` 호출도 없이, **mock 수행원 + mock 집사**로 돌린 실제 출력이다.
아래 블록은 손으로 쓴 것이 아니라 실행 결과를 그대로 붙인 것이다(경로만 `<demo-repo>`, `~`로 줄였다).
실제 `claude`로 돌린 기록은 [real-run.md](real-run.md)에 있다.

읽기 전에 알아 둘 것 세 가지:

- **mock 집사는 판단하지 않는다.** `test/fixtures/scenarios/*.json`에 적힌 고정 응답을 순서대로 낸다. 요청문을 바꿔도 같은 브리프가 나온다. 여기서 확인하는 것은 집사의 지능이 아니라 엔진(상태 머신·질문 카드·반려·복구·프로파일)이다.
- **mock 수행원은 스크립트를 재생한다.** `test/fixtures/scripts/m1.json`, `m2.json`이 파일을 쓰고 커밋한다. 데모에서 만들어지는 `todo.mjs`는 실제로 동작하는 코드다(2절 끝에서 직접 실행했다).
- 이 기록은 임시 폴더의 git 저장소(`<demo-repo>`)에서 만들었다. 아래처럼 `./examples/demo-repo`에서 해도 같다:

```bash
npm install && npm run build
mkdir -p examples/demo-repo && git -C examples/demo-repo init -q -b main
git -C examples/demo-repo commit -q --allow-empty -m init
alias walter="node $PWD/dist/src/cli.js"
```

## 0. 준비: init과 doctor

`walter init`은 설치된 CLI의 `--help`를 읽어, 실제로 있는 플래그만 `.walter/config.json`에 적는다.

```
$ walter init --repo <demo-repo>
만듦  <demo-repo>/.walter/config.json
만듦  <demo-repo>/.walter/owner-profile.md
설정  수행원 claude: --permission-mode auto (Claude Code의 자동 승인 모드: 테스트 실행·커밋까지 스스로 하고, 위험한 동작은 Claude Code가 막습니다)
설정  수행원 claude: --include-partial-messages (긴 출력을 쓰는 동안에도 살아 있는지 봅니다. 없으면 쓰는 중인 수행원이 정체로 보일 수 있습니다)
설정  수행원 sz: --permission-mode auto (Claude Code의 자동 승인 모드: 테스트 실행·커밋까지 스스로 하고, 위험한 동작은 Claude Code가 막습니다)
설정  수행원 sz: --include-partial-messages (긴 출력을 쓰는 동안에도 살아 있는지 봅니다. 없으면 쓰는 중인 수행원이 정체로 보일 수 있습니다)
설정  수행원 codex: --json --sandbox workspace-write --skip-git-repo-check (작업 폴더 안 쓰기 허용, git 저장소가 아니어도 실행)
설정  집사 두뇌 claude: --tools "" --strict-mcp-config --disable-slash-commands --setting-sources project,local --no-session-persistence (도구·MCP·스킬·개인 설정 없이 읽고 판단만, 세션 기록도 남기지 않음)
      바꾸려면 <demo-repo>/.walter/config.json의 extraArgs를 고치세요.
.git/info/exclude에 .walter/를 추가했습니다(추적 파일은 건드리지 않음).
git 저장소입니다. walter run은 walter/<goalId> 브랜치를 만들고 .walter/worktrees/<goalId>에서 작업합니다(원래 작업 트리는 그대로 둡니다).
프로파일: <demo-repo>/.walter/owner-profile.md (직접 고쳐도 됩니다)
$ echo $?
0
```

```
$ walter doctor --repo <demo-repo>
항목           상태    버전                   경로·비고
node           OK      v24.22.2               ~/.nvm/versions/node/v24.22.2/bin/node
git            OK      2.52.0
수행원 sz      (없음)  -                      꺼져 있음 — /sz 플러그인이 설치돼 있다면 `walter run --worker sz`로 지목하거나 .walter/config.json의 adapters.sz.enabled를 true로
수행원 claude  OK      2.1.332 (Claude Code)  ~/.local/bin/claude · extraArgs: --permission-mode auto --include-partial-messages
수행원 codex   OK      codex-cli 0.171.0      ~/.local/bin/codex · extraArgs: --json --sandbox workspace-write --skip-git-repo-check
수행원 mock    OK      내장                   픽스처 스크립트 재생(테스트·데모용)
집사 두뇌      claude  (기본 모델)            <demo-repo>/.walter/config.json · extraArgs: --tools "" --strict-mcp-config --disable-slash-commands --setting-sources project,local --no-session-persistence
$ echo $?
0
```

sz는 `/sz` 플러그인이 깔렸는지 확인할 방법이 없어 기본으로 꺼져 있다.

## 1. dry-run: 누가 무엇을 냈는지

수행원을 띄우지 않고, 브랜치도 만들지 않는다. 1·2·4·5번 집사까지만 돈다.

```
$ walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --dry-run --repo <demo-repo>
[init]       goal g-20261129-2033-6178 · dry-run: 브랜치·worktree를 만들지 않음
[1 intent]   완료 기준 2개, 가정 2개, 질문 0개
[2 strategy] m1 mock / m2 mock
[4 redteam]  pre WARN (f1: c2는 테스트가 0개여도 통과로 보일 수 있다)
[5 arbiter]  PROCEED_WITH_CHANGES (근거: c2: 테스트 0개로도 통과하는 구멍을 막아야 한다. 계획을 다시 짤 만큼은 아니다.)
[dry-run]    브리프 — 할 일을 추가·목록·완료 처리하는 Node CLI(todo.mjs)를 만든다.
[dry-run]      c1 `node todo.mjs add 우유` 뒤 `node todo.mjs list`에 '우유'가 나온다. (확인: node todo.mjs add 우유 && node todo.mjs list)
[dry-run]      c2 `node --test`가 실패 없이 끝나고 테스트가 2개 이상이다. (확인: node --test)
[dry-run]      가정: 저장 형식은 JSON 파일 하나로 충분하다
[dry-run]      가정: 명령은 add / list / done 세 개면 된다
[dry-run]    계획
[dry-run]      m1 저장소 계층과 테스트 → mock (상한 60분) · 완료 조건 2개
[dry-run]      m2 CLI 진입점과 사용법 → mock (상한 60분) · 완료 조건 2개
[dry-run]      중재로 덧붙은 지시: node --test 출력에 tests 2 이상, fail 0이 찍혀야 완료로 본다
[dry-run]      중재로 덧붙은 지시: 검증 명령의 출력을 최종 보고에 그대로 남긴다
[dry-run]    착수 전 검증 — 레드팀 WARN → 중재 PROCEED_WITH_CHANGES
[dry-run]    부르지 않은 집사: 3 monitor · 6 gate · 7 retro (수행원이 돌아야 일합니다)
[dry-run]    여기서 멈춥니다. 수행원을 띄우지 않았습니다. 다음에 할 일이었던 것: m1 "저장소 계층과 테스트" → mock
[dry-run]    자세히: <demo-repo>/.walter/goals/g-20261129-2033-6178/brief.md · <demo-repo>/.walter/goals/g-20261129-2033-6178/plan.md
$ echo $?
0
```

## 2. 정상 완주: 마일스톤 2개

관제(3번 집사) 장면이 보이도록 `.walter/config.json`에 `"limits": {"pollIntervalMs": 300}`을 넣고, mock 수행원이 단계마다 0.4초씩 쉬게 했다.

```
$ WALTER_MOCK_DELAY_MS=400 walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --repo <demo-repo>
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
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2215-d5ae/REPORT.md
$ echo $?
0
```

`REPORT.md` 본문:

```markdown
# 할 일을 추가·목록·완료 처리하는 Node CLI(todo.mjs)를 만든다. — DONE

## 무엇이 되었나
- 할 일 CLI(todo.mjs)가 add / list / done으로 동작합니다.
- 확인: add 뒤 list에 '우유' 출력, node --test 2개 통과.
- 남은 것: 없음.
- 주인이 정할 것: 작업 브랜치를 원래 브랜치에 병합할지.
- m1 저장소 계층과 테스트 (mock, 시도 1) — 게이트 통과
- m2 CLI 진입점과 사용법 (mock, 시도 1) — 게이트 통과

## 어떻게 확인했나
- m1.d1: 변경 파일 src/store.mjs에 add·list·done export (runs/r0005-m1-work/result.json)
- m1.d2: test/store.test.mjs 추가, 실행 로그 `tests 2, pass 2, fail 0` (runs/r0005-m1-work/result.json)
- m2.d1: 변경 파일 todo.mjs에 add·list·done 분기 (runs/r0022-m2-work/result.json)
- m2.d2: README.md에 사용법 세 줄 (runs/r0022-m2-work/result.json)
- c1: 실행 로그 `1. [ ] 우유` (node todo.mjs add 우유 && node todo.mjs list) (runs/r0022-m2-work/result.json)
- c2: 실행 로그 `tests 2, pass 2, fail 0` (runs/r0022-m2-work/result.json)

## 집사가 내린 결정
- 레드팀: pre WARN — f1 c2는 테스트가 0개여도 통과로 보일 수 있다 (seq 4)
- 중재: pre WARN → PROCEED_WITH_CHANGES (근거: c2: 테스트 0개로도 통과하는 구멍을 막아야 한다. 계획을 다시 짤 만큼은 아니다.) (seq 5)

## 결과물 위치
- 브랜치 `walter/g-20261129-2215-d5ae` · 커밋 2개
- 작업 폴더 `<demo-repo>/.walter/worktrees/g-20261129-2215-d5ae`
- 확인: `git -C <demo-repo> log --oneline walter/g-20261129-2215-d5ae -n 2`

## 남은 것
- 없음

## 주인이 정할 것
- 작업 브랜치를 받을지: `git -C <demo-repo> merge walter/g-20261129-2215-d5ae` (받지 않으려면 그대로 둡니다. walter는 병합·push를 하지 않습니다)

## 회고
- 교훈: 검증 명령의 출력을 보고에 남기게 하니 문지기가 한 번에 판정했다
- 다음 판 메모: 완료 조건에는 '통과'가 아니라 찍혀야 할 출력 문구를 적는다
```

```
$ walter status --repo <demo-repo>
목표  g-20261129-2215-d5ae · 할 일을 추가·목록·완료 처리하는 Node CLI(todo.mjs)를 만든다.
단계  DONE · m2 "CLI 진입점과 사용법" (2/2) · 수행원 mock · 시도 1
진행  완료한 마일스톤 2개 / 2개
상한  지시 0/3 · 중단 0/2 · 반려 0/3 · 시도 1/4 · 재계획 0/2 · 시간 00:00/04:00
작업  브랜치 walter/g-20261129-2215-d5ae · <demo-repo>/.walter/worktrees/g-20261129-2215-d5ae
최근 이벤트
  #39 13:15:19 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 3 · 새 로그 1줄
  #41 13:15:19 WORKER_FINISHED
  #42 13:15:20 BUTLER_REPORTED redteam(post)
  #43 13:15:20 BUTLER_REPORTED gate(milestone)
  #44 13:15:20 BUTLER_REPORTED retro(retro)
열린 질문
  (없음)
$ echo $?
0
```

`status --json`은 `GoalState`를 그대로 낸다(앞 14줄):

```json
{
  "goalId": "g-20261129-2215-d5ae",
  "seq": 44,
  "phase": "DONE",
  "request": "간단한 할 일 앱 CLI를 만들어줘",
  "repoPath": "<demo-repo>",
  "workdir": "<demo-repo>/.walter/worktrees/g-20261129-2215-d5ae",
  "branch": "walter/g-20261129-2215-d5ae",
  "limits": {
    "pollIntervalMs": 300,
    "stallPolls": 6,
    "monitorEveryPolls": 4,
    "maxSteersPerMilestone": 3,
    "maxAbortsPerMilestone": 2,
```

작업은 `walter/<goalId>` 브랜치에만 쌓였고 `main`은 그대로다:

```
$ git -C <demo-repo> log --oneline --all --graph
* 5b0fce4 feat: todo cli (work 1)
* c469d8b feat: todo store with tests
* c0e26b0 init
```

수행원이 만든 것을 worktree에서 직접 실행해 봤다:

```
$ cd <demo-repo>/.walter/worktrees/<goalId> && node todo.mjs add 우유 && node todo.mjs list && node --test
추가: 1. 우유
1. [ ] 우유
ℹ tests 2
ℹ pass 2
ℹ fail 0
```

## 3. 피드백 → 프로파일

```
$ walter retro --feedback "이건 빼줘: 콘솔 로그" --repo <demo-repo>
[7 retro]    피드백 접수: 이건 빼줘: 콘솔 로그
[7 retro]    프로파일 1줄 추가 (콘솔 로그를 남기지 않는다.) · 교훈 1개
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2215-d5ae/REPORT.md
$ echo $?
0
```

같은 피드백을 한 번 더 넣어도 줄은 늘지 않는다:

```
$ walter retro --feedback "이건 빼줘: 콘솔 로그" --repo <demo-repo>
[7 retro]    피드백 접수: 이건 빼줘: 콘솔 로그
[7 retro]    프로파일 0줄 추가 · 이미 있는 1줄은 건너뜀 · 교훈 1개
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2215-d5ae/REPORT.md
$ echo $?
0
```

`.walter/owner-profile.md`:

```markdown
# 주인 프로파일

<!-- walter가 아래 네 절에만 줄을 추가한다. 주인은 자유롭게 고쳐도 되고, walter는 기존 줄을 지우지 않는다. -->

## 취향
- 결과 보고는 결론부터, 근거는 그다음.

## 금지
- 콘솔 로그를 남기지 않는다.

## 일하는 방식
- 짧은 지시를 준다. 긴 설명보다 바로 실행 가능한 지시서를 원한다.

## 실패 교훈
- (없음)
```

다음 목표부터 1·2번 집사의 프롬프트에 이 프로파일 전문이 들어간다.

## 4. 게이트 반려 1회 → 재작업 → 통과

문지기가 m2를 한 번 반려하고(`c1 증거 없음`), 같은 마일스톤이 `재작업`으로 다시 나간 뒤 통과한다.

```
$ WALTER_MOCK_SCENARIO=gate-reject walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --repo <demo-repo>
[init]       goal g-20261129-2033-9243 · worktree .walter/worktrees/g-20261129-2033-9243 · branch walter/g-20261129-2033-9243
[1 intent]   완료 기준 2개, 가정 2개, 질문 0개
[2 strategy] m1 mock / m2 mock
[4 redteam]  pre PASS
[m1]         착수 · 수행원 mock · 시도 1 · r0004-m1-work
[m1]         RUNNING 00:00 · commits 1 · files 2
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 확인
[m2]         착수 · 수행원 mock · 시도 1 · r0008-m2-work
[m2]         RUNNING 00:00 · commits 1 · files 3
[4 redteam]  post PASS
[6 gate]     REJECT · c1 증거 없음: add 뒤 list 출력이 로그에 없다
[m2]         재작업 · 수행원 mock · 시도 2 · r0012-m2-rework
[m2]         RUNNING 00:00 · commits 1 · files 3
[4 redteam]  post PASS
[6 gate]     PASS · m2.d1 m2.d2 c1 c2 확인
[7 retro]    프로파일 0줄 추가 · 교훈 1개
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2033-9243/REPORT.md
$ echo $?
0
```

재작업 지시서(`runs/r0012-m2-rework/order.md`)에는 반려 사유와 재작업 지시가 그대로 들어간다.

## 5. 중간 kill → resume

수행원이 m1을 하는 도중에 `walter` 프로세스를 `kill -9`로 죽였다.

```
$ WALTER_MOCK_DELAY_MS=1200 walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --repo <demo-repo> &
[init]       goal g-20261129-2215-8c6c · worktree .walter/worktrees/g-20261129-2215-8c6c · branch walter/g-20261129-2215-8c6c
[1 intent]   완료 기준 2개, 가정 2개, 질문 0개
[2 strategy] m1 mock / m2 mock
[4 redteam]  pre WARN (f1: c2는 테스트가 0개여도 통과로 보일 수 있다)
[5 arbiter]  PROCEED_WITH_CHANGES (근거: c2: 테스트 0개로도 통과하는 구멍을 막아야 한다. 계획을 다시 짤 만큼은 아니다.)
[m1]         착수 · 수행원 mock · 시도 1 · r0005-m1-work
[m1]         RUNNING 00:00 · commits 0 · files 0
[m1]         RUNNING 00:00 · commits 0 · files 1
[m1]         RUNNING 00:00 · commits 0 · files 2
(3.5초 뒤) kill -9 28639
```

죽은 뒤의 상태는 파일에 남아 있다:

```
$ walter status --repo <demo-repo>
목표  g-20261129-2215-8c6c · 할 일을 추가·목록·완료 처리하는 Node CLI(todo.mjs)를 만든다.
단계  RUNNING · m1 "저장소 계층과 테스트" (1/2) · 수행원 mock · 시도 1
진행  완료한 마일스톤 0개 / 2개
상한  지시 0/3 · 중단 0/2 · 반려 0/3 · 시도 1/4 · 재계획 0/2 · 시간 00:00/04:00
작업  브랜치 walter/g-20261129-2215-8c6c · <demo-repo>/.walter/worktrees/g-20261129-2215-8c6c
최근 이벤트
  #15 13:15:23 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 1 · 새 로그 0줄
  #17 13:15:23 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 1 · 새 로그 0줄
  #19 13:15:24 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 1 · 새 로그 0줄
  #21 13:15:24 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 2 · 새 로그 1줄
  #23 13:15:24 WORKER_PROGRESS · 새 커밋 0 · 변경 파일 2 · 새 로그 0줄
열린 질문
  (없음)
$ echo $?
0
```

`resume`은 스냅샷과 이벤트 로그로 상태를 되살리고, 같은 마일스톤을 `재시도`로 다시 맡겨 끝까지 간다:

```
$ walter resume --repo <demo-repo>
[resume]     goal g-20261129-2215-8c6c · RUNNING에서 이어 갑니다
[m1]         재시도 · 수행원 mock · 시도 1 · r0025-m1-retry
[m1]         RUNNING 00:00 · commits 1 · files 2
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 확인
[m2]         착수 · 수행원 mock · 시도 1 · r0029-m2-work
[m2]         RUNNING 00:00 · commits 1 · files 3
[4 redteam]  post PASS
[6 gate]     PASS · m2.d1 m2.d2 c1 c2 확인
[7 retro]    프로파일 0줄 추가 · 교훈 1개
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2215-8c6c/REPORT.md
$ echo $?
0
```

## 6. 질문 카드 → approve → resume

착수 전 레드팀이 BLOCK을 내고, 5번 집사가 "범위는 주인의 판단"이라며 질문을 올린다. 종료 코드 3.

```
$ WALTER_MOCK_SCENARIO=ask-owner walter run "간단한 할 일 앱 CLI를 만들어줘" --worker mock --repo <demo-repo>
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
```

```
$ walter approve <questionId> --choose 1 --note "성능 측정은 빼고" --repo <demo-repo>
답을 기록했습니다. 이어서 실행하려면: walter resume
$ echo $?
0
```

질문 카드 파일(`questions/<questionId>.json`)에 답이 남는다:

```json
{
  "id": "q-64217dc7",
  "kind": "arbiter",
  "question": "계획을 레드팀 지적대로 줄일까요?",
  "why": "이 결정 없이는 1번 마일스톤의 범위를 정할 수 없습니다.",
  "options": [
    {
      "id": "1",
      "label": "레드팀안 반영",
      "consequence": "done 명령을 빼고 c1 검증을 넣습니다. 검증 가능해지고, 완료 처리 기능은 다음 판으로 미룹니다."
    },
    {
      "id": "2",
      "label": "원안 유지",
      "consequence": "기능은 다 들어가지만 c1은 '확인 불가'로 남을 수 있습니다."
    },
    {
      "id": "3",
      "label": "중단",
      "consequence": "지금까지의 산출물만 남기고 멈춥니다."
    }
  ],
  "defaultOptionId": null,
  "evidence": [
    "redteam f1 (브리프 c1을 검증할 단계가 없음)",
    "redteam f2 (done은 요청에 없는 가정)"
  ],
  "chosen": "1",
  "note": "성능 측정은 빼고"
}
```

```
$ walter resume --repo <demo-repo>
[resume]     goal g-20261129-2033-622d · ARBITRATE_PRE에서 이어 갑니다
[5 arbiter]  PROCEED_WITH_CHANGES (근거: c2: 테스트 0개로도 통과하는 구멍을 막아야 한다. 계획을 다시 짤 만큼은 아니다.)
[m1]         착수 · 수행원 mock · 시도 1 · r0008-m1-work
[m1]         RUNNING 00:00 · commits 1 · files 2
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 확인
[m2]         착수 · 수행원 mock · 시도 1 · r0012-m2-work
[m2]         RUNNING 00:00 · commits 1 · files 3
[4 redteam]  post PASS
[6 gate]     PASS · m2.d1 m2.d2 c1 c2 확인
[7 retro]    프로파일 0줄 추가 · 교훈 1개
[done]       00:00 · <demo-repo>/.walter/goals/g-20261129-2033-622d/REPORT.md
$ echo $?
0
```

5번 집사가 주인의 답을 받아 `PROCEED_WITH_CHANGES`를 냈고, 같은 질문은 다시 만들어지지 않았다.

## 여기서 보지 못한 것

- STEER / ABORT / ESCALATE 장면은 가상 시계가 필요해 테스트(`test/monitor-steer-abort.test.ts`)에만 있다.
- 실제 CLI로 돌린 기록은 [real-run.md](real-run.md)를 본다.
