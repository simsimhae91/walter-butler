# 실제 실행 기록: 실제 `claude` 집사 + 실제 `claude` 수행원

2026-11-29, Claude Code 2.1.332. 집사 7명 중 6명(1·2·4·5·6·7번)과 수행원이 실제 모델로 돌았다. 3번(관제)은 수행원이 관제 주기(4관찰 ≈ 1분)보다 빨리 끝나 부를 일이 없었다.
아래는 실행 결과를 그대로 붙인 것이다(경로만 `<repo>`로 줄였다). 걸린 시간은 208초.

설정은 `walter init`이 만든 기본값에서 두 가지만 바꿨다: 사용량을 아끼려고 집사와 수행원 모델을 `sonnet`으로(`butler.model`, `adapters.claude.model`), 헛도는 것을 일찍 끊으려고 상한을 낮게(`limits`: 반려 1회, 시도 2회, 재계획 1회).

```
$ walter run 'hello.mjs를 만들어줘. `node hello.mjs 월터`를 실행하면 `안녕하세요, 월터 님`을 출력한다. node --test로 도는 테스트도 하나 넣어줘.' --worker claude --max-hours 0.5
[init]       goal g-20261129-2027-291c · worktree .walter/worktrees/g-20261129-2027-291c · branch walter/g-20261129-2027-291c
[1 intent]   완료 기준 4개, 가정 4개, 질문 0개
[2 strategy] m1 claude / m2 claude
[4 redteam]  pre PASS
[m1]         착수 · 수행원 claude · 시도 1 · r0004-m1-work
[m1]         RUNNING 00:00 · commits 0 · files 1
[m1]         RUNNING 00:00 · commits 1 · files 1
[4 redteam]  post WARN (f1: m1.d3 완료 조건(node:test, node:assert, node:child_process 외 import 금지)을 문자 그대로는 어겼다. 수행원이 node:url도 import했다.)
[5 arbiter]  PROCEED_WITH_CHANGES (근거: m1은 의도한 상태다. 커밋 50dc5d2가 있고 hello.mjs 없이 node --test가 fail한다…) (출력 1회 복구)
[6 gate]     REJECT · m1.d3: 허용 목록(node:test, node:assert, node:child_process) 밖의 `node:url` import가 남아 있음 외 1건
[m1]         재작업 · 수행원 claude · 시도 2 · r0011-m1-rework
[m1]         RUNNING 00:00 · commits 0 · files 0
[m1]         RUNNING 00:00 · commits 1 · files 1
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 m1.d3 확인
[m2]         착수 · 수행원 claude · 시도 1 · r0017-m2-work
[m2]         RUNNING 00:00 · commits 0 · files 0
[m2]         RUNNING 00:00 · commits 1 · files 1
[4 redteam]  post PASS
[6 gate]     PASS · m2.d1 m2.d2 m2.d3 m2.d4 c1 c2 c3 c4 확인
[7 retro]    프로파일 0줄 추가 · 교훈 3개
[done]       00:03 · <repo>/.walter/goals/g-20261129-2027-291c/REPORT.md
$ echo $?
0
```

(이 실행 뒤에 같은 요청을 한 번 더 돌린 기록이 아래 "두 번째 실행"에 있다.)

눈여겨볼 곳:

- **레드팀이 실제로 걸었다.** m1 뒤에 "완료 조건은 `node:test`·`node:assert`·`node:child_process`만 허용인데 `node:url`도 import했다"고 근거와 함께 WARN을 냈다.
- **문지기가 실제로 반려했다.** 5번 집사는 "조건 문구의 오류"라며 진행을 권했지만, 문지기는 조건 위반과 증거 부족을 들어 REJECT를 냈고 수행원이 재작업으로 고쳤다(`test: node:url 제거…` 커밋).
- **통과는 증거가 있을 때만.** 문지기의 PASS는 엔진 검증기가 변경 파일·커밋 해시·로그 문구 인용을 대조한 뒤에야 받아들여졌다.

작업 브랜치에 커밋 3개가 쌓였고 `main`은 그대로다:

```
$ git -C <repo> log --oneline --all --graph
* 5d31b4e feat: hello.mjs 인사 출력 추가
* c254ed5 test: node:url 제거, 상대 경로로 hello.mjs 실행
* 50dc5d2 test: hello.mjs 출력 검증 테스트 추가
* 9fa1fd7 init
```

수행원이 만든 것을 worktree에서 직접 실행해 봤다:

```
$ cd <repo>/.walter/worktrees/g-20261129-2027-291c && node hello.mjs 월터 && node --test
안녕하세요, 월터 님
ℹ tests 1
ℹ pass 1
ℹ fail 0
```

`REPORT.md` 본문(집사들이 쓴 그대로). 이 기록을 남긴 뒤 리포트 두 곳이 바뀌었다: 끝난 목표의 "주인이 정할 것"에는 작업 브랜치를 받는 `git merge` 명령이 항상 들어가고, "다음 판 메모"는 "남은 것"이 아니라 "회고"에 실린다. 아래는 그때 출력 그대로다.

```markdown
# hello.mjs를 만들어 `node hello.mjs 월터` 실행 시 `안녕하세요, 월터 님`을 출력하게 하고, node --test로 도는 테스트를 하나 추가한다. — DONE

## 무엇이 되었나
- hello.mjs가 만들어졌고 작업 브랜치 walter/g-20261129-2027-291c에 커밋됐습니다(최종 커밋 5d31b4e).
- 확인 1: `node hello.mjs 월터`가 `안녕하세요, 월터 님`을 출력하고 `exit=0`으로 끝났습니다.
- 확인 2: `node --test`는 tests 1, pass 1, fail 0이었습니다. 문구를 임시로 바꾸면 fail 1이 났고 원복하면 pass로 돌아왔습니다.
- 확인 3: `git status --short`는 출력이 없고, `git log main..HEAD`에 커밋 3개가 있습니다.
- 수행원이 원복 편집에 실패해 변이된 파일이 한 번 커밋됐습니다. push 전에 amend로 고쳤고, 최종 커밋 내용은 올바른 문구입니다.
- 남은 것: 없습니다.
- 주인이 정할 것: main 병합과 push 여부입니다. 수행원은 하지 않았습니다.
- m1 실패하는 테스트 먼저 추가 (claude, 시도 2) — 게이트 통과
- m2 hello.mjs 구현과 테스트 통과, 변이 확인 (claude, 시도 1) — 게이트 통과

## 어떻게 확인했나
- m1.d1: 변경 파일 `hello.test.mjs`(저장소 루트). 로그: `c254ed5 test: node:url 제거, 상대 경로로 hello.mjs 실행`, `50dc5d2 test: hello.mjs 출력 검증 테스트 추가`. 최신 커밋이 `git log --oneline`에 보인다. (runs/r0011-m1-rework/result.json)
- m1.d2: hello.mjs 없이 실행한 `node --test` 로그: `ℹ tests 1`, `ℹ pass 0`, `ℹ fail 1`, `✖ hello.mjs 월터 → 안녕하세요, 월터 님 (82.828292ms)`, `1 !== 0`. 마지막 `ls` 결과에도 hello.mjs 없음(`hello.test.mjs`, `README.md`). (runs/r0011-m1-rework/result.json)
- m1.d3: `grep -n import hello.test.mjs` 출력: `1:import test from 'node:test';`, `2:import assert from 'node:assert/strict';`, `3:import { spawnSync } from 'node:child_process';`. 이전 반려 사유였던 `node:url` import는 사라졌다. 종료 코드·stdout 단언(`assert.equal(result.status, 0);`, `assert.equal(result.stdout, '안녕하세요, 월터 님\n');`)은 유지되어 테스트 약화 없음. (runs/r0011-m1-rework/result.json)
- m2.d1: 실행 로그 `node hello.mjs 월터; echo "exit=$?"` 결과 `안녕하세요, 월터 님` / `exit=0` (runs/r0017-m2-work/result.json)
- m2.d2: `node --test` 결과 `ℹ tests 1` / `ℹ pass 1` / `ℹ fail 0` (`✔ hello.mjs 월터 → 안녕하세요, 월터 님`) (runs/r0017-m2-work/result.json)
- m2.d3: 문구를 `console.log(`안녕,${name} 님`);`로 바꾼 상태에서 `ℹ tests 1` `ℹ pass 0` `ℹ fail 1`. 원복 후 `ℹ tests 1` `ℹ pass 1` `ℹ fail 0` (runs/r0017-m2-work/result.json)
- m2.d4: amend 후 `--status` 아래 출력 없음. `git log main..HEAD --oneline`: `5d31b4e feat: hello.mjs 인사 출력 추가`, `c254ed5 test: node:url 제거, 상대 경로로 hello.mjs 실행`, `50dc5d2 test: hello.mjs 출력 검증 테스트 추가` (3개) (runs/r0017-m2-work/result.json)
- c1: `안녕하세요, 월터 님` 한 줄 출력, `exit=0`. 파일 내용 `console.log(`안녕하세요, ${name} 님`);`, 이름은 `process.argv[2]`로 받음 (runs/r0017-m2-work/result.json)
- c2: `hello.test.mjs`가 `spawnSync(process.execPath, ['hello.mjs', '월터'])`로 실행해 stdout을 검증. `ℹ tests 1` `ℹ pass 1` `ℹ fail 0` (runs/r0017-m2-work/result.json)
- c3: 테스트의 `assert.equal(result.stdout, '안녕하세요, 월터 님\n');`. 문구 변이 시 `ℹ fail 1`, 원복 시 `ℹ fail 0`. 변경 파일은 `hello.mjs` 1개뿐이라 테스트는 이번 실행에서 수정되지 않음 (runs/r0017-m2-work/result.json)
- c4: 커밋 `5d31b4e`가 브랜치에 있음. `git show HEAD:hello.mjs`가 `console.log(`안녕하세요, ${name} 님`);`를 보여줌. `git status --short` 출력 없음 (runs/r0017-m2-work/result.json)

## 집사가 내린 결정
- 레드팀: post WARN — f1 m1.d3 완료 조건(node:test, node:assert, node:child_process 외 import 금지)을 문자 그대로는 어겼다. 수행원이 node:url도 import했다.; f2 표준출력 문자열 비교(c3의 핵심)가 실제로 실행된 적이 없다. 현재 fail은 종료 코드 단언에서 먼저 났다. (seq 9)
- 중재: post WARN → PROCEED_WITH_CHANGES (근거: m1은 의도한 상태다. 커밋 50dc5d2가 있고 hello.mjs 없이 node --test가 fail한다(c2, c4 방향). m1.d3의 node:url 불일치는 브리프 제약(Node 내장 모듈만)을 어기지 않는다. 지시서가 fileURLToPath를 요구했으므로 조건 문구의 오류다. 둘 다 내장 모듈이라 재작업보다 조건 보정이 작고 싼 쪽이다. c3(문구가 바뀌면 테스트 실패)은 m2의 변이 확인에서만 증명되므로 그 단계를 생략하지 않는다.) (seq 10)
- 반려: m1 — m1.d3: 허용 목록(node:test, node:assert, node:child_process) 밖의 `node:url` import가 남아 있음; hello.test.mjs 본문 증거 없음. import 줄과 stdout 비교 줄은 수행원 서술로만 확인됨 (seq 11)

## 결과물 위치
- 브랜치 `walter/g-20261129-2027-291c` · 커밋 3개
- 작업 폴더 `<repo>/.walter/worktrees/g-20261129-2027-291c`
- 확인: `git -C <repo> log --oneline walter/g-20261129-2027-291c -n 3`

## 남은 것
- 다음 판 메모: 1번 집사: 제약이 '내장 모듈만'일 때 완료 조건에 모듈을 열거하려면 node:url, node:path 등 지시서가 쓸 내장 모듈을 함께 넣거나 '내장 모듈만'으로 쓴다.
- 다음 판 메모: 2번 집사: c3 변이 확인(인사 문구를 임시로 바꿔 node --test fail 확인 후 원복)을 별도 단계로 두고 생략하지 않는다.
- 다음 판 메모: 2번 집사: 증거는 hello.test.mjs 본문처럼 파일 내용으로 남기게 한다.

## 주인이 정할 것
- 없음

## 회고
- 교훈: 완료 조건의 허용 목록은 지시서가 요구하는 API(fileURLToPath → node:url)와 맞춰서 쓴다. 안 맞추면 반려가 난다.
- 교훈: c3(문구가 바뀌면 테스트 실패)는 변이 확인을 실제로 돌려야 증명된다. 종료 코드 단언이 먼저 fail하면 문자열 비교는 검증되지 않은 것이다.
- 교훈: 파일 내용을 근거로 삼는 반려는 수행원 서술이 아니라 파일 본문(import 줄, 비교 줄)으로 확인해야 한다.
```

## 두 번째 실행: 같은 요청, 세 가지 지적을 고친 뒤

다음 날 새벽, 같은 요청을 다시 돌렸다(설정도 같다: 집사·수행원 `sonnet`, 낮은 상한). 그 사이에 바뀐 것은 셋이다: 한 번에 끝낼 일은 마일스톤 1개로 둘 수 있고, 문지기는 수행원이 쓴 글이 아니라 실제로 실행된 명령이 낸 출력만 증거로 세고, 수행원은 생성 중 신호(`--include-partial-messages`)를 내며 돈다. 걸린 시간은 71초.

```
$ walter run 'hello.mjs를 만들어줘. `node hello.mjs 월터`를 실행하면 `안녕하세요, 월터 님`을 출력한다. node --test로 도는 테스트도 하나 넣어줘.' --worker claude --max-hours 0.5
[init]       goal g-20261130-0145-ab05 · worktree .walter/worktrees/g-20261130-0145-ab05 · branch walter/g-20261130-0145-ab05
[1 intent]   완료 기준 5개, 가정 3개, 질문 0개
[2 strategy] m1 claude
[4 redteam]  pre PASS
[m1]         착수 · 수행원 claude · 시도 1 · r0004-m1-work
[m1]         RUNNING 00:00 · commits 0 · files 0
[m1]         RUNNING 00:00 · commits 1 · files 2
[4 redteam]  post PASS
[6 gate]     PASS · m1.d1 m1.d2 m1.d3 m1.d4 c1 c2 c3 c4 c5 확인
[7 retro]    프로파일 0줄 추가 · 교훈 1개
[done]       00:01 · <repo>/.walter/goals/g-20261130-0145-ab05/REPORT.md
$ echo $?
0
```

| | 첫 실행 | 이번 실행 |
|---|---|---|
| 걸린 시간 | 208초 | 71초 |
| 마일스톤 | 2개 | 1개 |
| 수행원 세션 | 3회(재작업 1회 포함) | 1회 |
| 집사 호출 | 12회 | 6회 |

어디에 시간이 들었나(`events.jsonl`의 시각): 의도 9초 → 전략 9초 → 착수 전 레드팀 3초 → 수행원 23초 → 마감 레드팀 7초 → 문지기 15초 → 회고 4초.

- **2번 집사가 쪼개지 않았다.** 세 줄짜리 일이라 마일스톤 1개로 계획했고, 문지기는 그 마일스톤의 조건 4개와 브리프 기준 5개를 한 번에 봤다.
- **문지기의 증거는 전부 도구가 낸 출력에서 나왔다.** 리포트의 "어떻게 확인했나"는 `[result]` 줄의 문구(`안녕하세요, 월터 님`, `exit=0`, `ℹ pass 2`, `ℹ fail 0`, 문구를 바꿨을 때의 `ℹ fail 2`)를 인용했고, 엔진 검증기가 그 인용을 `tool-output.log`(도구가 낸 출력만 모은 것)와 대조해 받아들였다. 엔진이 강제로 반려한 것은 없다.
- **생성 중 신호가 들어왔다.** 수행원이 돈 23초 동안 원문 스트림에 조각 319줄이 왔고, 수행원 로그에는 `[writing]` 4줄로만 남았다.

```
$ git -C <repo> log --oneline --all
81d4672 hello.mjs와 테스트 추가
4c67e63 init
$ cd <repo>/.walter/worktrees/g-20261130-0145-ab05 && node hello.mjs 월터 && node --test
안녕하세요, 월터 님
ℹ tests 2
ℹ pass 2
ℹ fail 0
```

### 여기까지 오면서 돌린 실행

고치는 동안 같은 요청을 네 번 돌렸다. 위 기록은 네 번째(최종 코드)이고, 가운데 두 번에서 드러난 것을 고친 뒤다.

| | 그때의 코드 | 결과 | 드러난 것 → 고친 것 |
|---|---|---|---|
| 1 | 첫 수정 | 68초, 한 번에 통과 | — |
| 2 | 독립 리뷰 반영 뒤 | 191초, 문지기 반려 1회 뒤 통과 | 수행원이 편집 도구로 만든 테스트 파일은 내용이 출력에 남지 않아, 문지기가 "파일 내용을 확인할 수 없다"고 반려했다 → 지시서에 "파일의 내용으로 확인할 조건은 그 부분을 출력해 남긴다"를 넣었다 |
| 3 | 그 뒤 | 118초에 주인 질문(반려 2회), 고친 뒤 이어서 51초 만에 통과 | 1번 집사가 "원래 main과 원래 작업 트리는 바뀌지 않는다"를 기준으로 적어 수행원이 작업 폴더 밖을 확인해야 했고, 재작업이 그 한 가지만 확인하자 마지막 실행의 기록만 보던 문지기가 이미 확인한 7개를 "출력 없음"으로 뒤집었다 → walter가 보장하는 것은 기준으로 쓰지 않게 하고, 코드가 바뀌지 않은 재작업에서는 앞선 실행의 출력을 그대로 인정한다 |
| 4 | 최종 | 71초, 한 번에 통과 | — |

한 번에 통과하면 70초 안팎, 문지기가 한 번 반려하면 3분쯤이다. 같은 요청인데도 1번 집사가 적는 기준과 수행원이 일하는 방식이 실행마다 달라 결과가 갈린다. 최종 코드로 돌린 것은 네 번째 한 번뿐이다.

이보다 큰 일에서 2번 집사가 마일스톤을 어떻게 나누는지, 문지기가 헛반려를 내지 않는지는 더 돌려 봐야 안다(문지기와 관제는 만든 기록으로 실제 모델에 따로 물어 확인했다 — [DECISIONS.md](../DECISIONS.md)의 "세 가지 지적을 검토하고 고친 것").

## 이 실행에 이르기까지 고친 것

처음 실제로 돌렸을 때는 여기까지 오지 못했다. 그때 드러나 고친 것은 [DECISIONS.md](../DECISIONS.md)의 "실제 CLI로 돌려 보고 고친 것"에 적었다. 요약하면:

- 집사 호출 한 번에 주인의 Claude Code 환경 전체(약 12만 토큰)가 딸려 왔다 → 도구·MCP·스킬·개인 설정 없이 부른다(642토큰).
- walter를 Claude Code 세션 안에서 실행하면 자식 CLI가 부모 세션의 훅에 묶여 호출마다 2초~210초로 들쭉날쭉했다 → 부모 세션 변수를 물려주지 않는다(2~3초).
- 2번 집사가 "커밋하지 말 것"을 지시했다 → 집사에게 walter의 작업 방식(작업 브랜치에 커밋, 병합은 주인)을 알려 준다.
- `acceptEdits` 권한으로는 수행원이 테스트 실행도 커밋도 못 했다 → 기본값을 `--permission-mode auto`로. 권한에 막힌 실행은 엔진이 바로 알아채 주인에게 묻는다.

## 아직 실제로 돌려 보지 않은 것

- `codex`, `sz` 수행원과 `codex` 집사 두뇌(가짜 CLI 테스트와 `--help` 확인만 했다).
- 실제 실행 도중의 3번 집사(관제) 판단: 어느 실행에서도 수행원이 1분 안에 끝나 부를 일이 없었다. 판단 자체는 만든 관찰(커밋 없이 12분 도는 구간, 실행 중인 명령, 오래된 침묵, 끝나지 않는 명령)을 실제 모델에 물어 확인했다.
- 한 마일스톤이 수십 분씩 걸리는 큰 목표.
