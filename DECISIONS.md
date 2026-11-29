# DECISIONS

구현 중 지시서가 답하지 않은 곳에서 내린 판단. 한 줄씩, 왜 그랬는지와 틀렸을 때 드는 비용까지.

## M0
- 작업 브랜치 `feat/mvp`에서 커밋한다(main에는 초기 커밋만 있음) — 기본 브랜치에 바로 커밋하지 않는다는 도구 규칙을 따랐다 — 주인이 `git merge --ff-only feat/mvp` 한 줄을 더 쳐야 한다.
- `test/index.ts`가 모든 테스트 파일을 import한다 — Node 22+에서 `node --test dist/test`는 디렉터리를 파일처럼 실행하려다 실패하는데, `dist/test/index.js`가 있으면 그대로 돈다. `package.json`은 지시서 그대로 뒀다 — 테스트가 한 프로세스에서 돌아 파일 간 격리가 약하다(필요하면 `node --test "dist/test/*.test.js"`).
- `runId`·`questionId`는 랜덤이 아니라 리듀서가 `(goalId, seq)`에서 결정론적으로 만든다(`r0012-m1-work`, `q-<hash8>`) — 리듀서 순수성과 이벤트 재생 일치를 위해서다. `goalId`만 시각+랜덤 4자 — id만 보고 실행 시각을 알 수는 없다(이벤트의 `at`을 본다).
- `src/types.ts`에 필드를 추가만 했다(`OwnerOption.action`, `GoalState`의 `completed`·`lastResult`·`questionQueue` 등, 이벤트 `WORKER_ERROR`·`LOG_TRUNCATED`, `Limits.errorRepeatThreshold`·`maxBriefQuestions`) — 기존 이름은 하나도 바꾸지 않았다.
- `.walter/`는 `.git/info/exclude`로 무시한다 — 저장소의 추적 파일(`.gitignore`)을 walter가 고치지 않기 위해서다 — 다른 사람과 저장소를 공유하면 각자 `walter init`이 필요하다.
- `--repo`가 git 저장소 "최상위"가 아니면(상위 저장소 안의 하위 폴더 포함) git 없이 제자리에서 작업한다 — 엉뚱한 상위 저장소에 커밋하지 않기 위해서다 — 하위 폴더 단위 작업에서는 브랜치 격리가 없다.
- `util/inline.ts`(맥락 인라인·비밀값 가리기)를 지시서 디렉터리 표에 추가했다 — 집사 7명이 같은 규칙(§9.4)을 쓰는 한 곳이 필요했다.
