import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import type { MockStep } from '../src/adapters/mock.js';
import { main } from '../src/cli.js';
import { UsageError } from '../src/orchestrator.js';
import type { GateReport, WorkerOrder } from '../src/types.js';
import { filesChangedSince, headCommit, repoSnapshot } from '../src/util/diff.js';
import { START, fixturesRoot, fx, gitRepo, harness, rm, sh, tmpDir } from './helpers/tmp.js';

const HAPPY = () => ({
  intent: [fx('brief')],
  strategy: [fx('plan')],
  redteam: [fx('redteam-pre-pass'), fx('redteam-post-pass'), fx('redteam-post-pass')],
  gate: [fx('gate-pass-m1'), fx('gate-pass-m2')],
  retro: [fx('retro')],
});

test('e2e 정상 완주: 질문 없음 → 마일스톤 2개 → 게이트 2회 통과 → 회고 → DONE', async () => {
  const h = harness(HAPPY());
  try {
    const mainHead = sh(h.repo, 'git', ['rev-parse', 'main']);
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.phase, 'DONE');
    assert.equal(state.completed.length, 2);

    // REPORT.md에 두 마일스톤의 증거가 있다
    const report = fs.readFileSync(state.reportPath, 'utf8');
    assert.match(report, /— DONE/);
    assert.match(report, /m1\.d1: 변경 파일 src\/store\.mjs/);
    assert.match(report, /c1: 실행 로그 `1\. \[ \] 우유`/);
    assert.match(report, /runs\/r\d{4}-m1-work\/result\.json/);
    assert.match(report, /runs\/r\d{4}-m2-work\/result\.json/);
    assert.match(report, /## 회고/);
    // "남은 것"은 이 목표에서 못 끝낸 일만. 다음 판의 집사에게 남기는 메모는 회고에 둔다
    assert.match(report, /## 남은 것\n- 없음\n/);
    assert.match(report, /## 회고\n- 교훈: [^\n]*\n- 다음 판 메모: 완료 조건에는/);
    // 끝났으면 주인이 할 일은 하나: 작업 브랜치를 받을지. 그 명령까지 적혀 있다
    assert.match(report, new RegExp(`## 주인이 정할 것\\n- 작업 브랜치를 받을지: \`git -C .* merge ${state.branch}\``));

    // events.jsonl에 startWorker 2회, retro 호출 1회
    const effects = h.events(state).flatMap((line) => line.effects ?? []);
    assert.equal(effects.filter((e) => e.kind === 'startWorker').length, 2);
    assert.equal(h.runner.callsFor('retro').length, 1);
    assert.equal(h.adapter.starts.length, 2);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.attempt, o.reason]), [['m1', 1, 'work'], ['m2', 1, 'work']]);
    assert.deepEqual(h.events(state).map((line) => line.seq), h.events(state).map((_, i) => i + 1));

    // 작업은 walter/<goalId> 브랜치의 worktree에서만. 원래 브랜치와 작업 폴더 밖은 그대로다
    assert.equal(state.branch, `walter/${state.goalId}`);
    assert.equal(sh(h.repo, 'git', ['rev-parse', 'main']), mainHead);
    assert.equal(sh(h.repo, 'git', ['rev-list', '--count', `main..${state.branch}`]), '2');
    assert.equal(sh(h.repo, 'git', ['status', '--porcelain']), '');
    assert.deepEqual(fs.readdirSync(h.root), ['repo'], '작업 폴더 밖에 파일을 만들지 않는다');
    assert.ok(fs.existsSync(path.join(state.workdir, 'todo.mjs')));
    assert.ok(!fs.existsSync(path.join(h.repo, 'todo.mjs')));

    // 수행원 지시서에 브리프의 금지 사항과 작업 규칙이 옮겨져 있다
    const order = h.adapter.starts[0]?.prompt ?? '';
    assert.match(order, /## 다음은 하지 말 것\n- 웹 화면/);
    assert.match(order, /reset --hard, clean -fd, push --force, 브랜치 삭제 금지/);
    assert.ok(fs.existsSync(path.join(h.goalDir(state), 'runs', h.adapter.starts[0]?.runId ?? '', 'order.md')));

    // 진행 출력은 한 줄씩, 집사 번호가 붙는다
    assert.ok(h.out.some((line) => line.startsWith('[1 intent]') && line.includes('완료 기준 2개')));
    assert.ok(h.out.some((line) => line.startsWith('[6 gate]') && line.includes('PASS')));
    assert.ok(h.out.some((line) => line.startsWith('[done]')));
  } finally {
    h.cleanup();
  }
});

test('모든 집사 호출에 주인 프로파일과 브리프가 인라인된다(집사는 파일을 읽지 않는다)', async () => {
  const h = harness(HAPPY());
  try {
    const done = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.match(h.runner.callsFor('intent')[0]?.userMessage ?? '', /결과 보고는 결론부터, 근거는 그다음\./);
    assert.match(h.runner.callsFor('intent')[0]?.userMessage ?? '', /mock: 설치됨/);
    assert.match(h.runner.callsFor('arbiter')[0]?.userMessage ?? h.runner.callsFor('strategy')[0]?.userMessage ?? '', /## 쓸 수 있는 수행원/);
    assert.match(h.runner.callsFor('strategy')[0]?.userMessage ?? '', /c1: `node todo\.mjs add 우유`/);
    // 집사는 walter의 작업 방식과 저장소에 무엇이 있는지를 안다(모르면 "커밋하지 말 것" 같은 지시를 지어낸다)
    for (const role of ['intent', 'strategy', 'redteam', 'gate'] as const) {
      const message = h.runner.callsFor(role)[0]?.userMessage ?? '';
      assert.match(message, /## 작업 방식\n- 작업은 격리된 git worktree에서 한다/, `${role}: 작업 방식`);
      assert.match(message, /수행원은 변경을 이 작업 브랜치에 커밋으로 남긴다/, `${role}: 커밋 규칙`);
      // 원래 브랜치·작업 트리를 지키는 것은 walter의 일이다: 기준으로 쓰면 수행원이 작업 폴더 밖을 확인해야 한다
      assert.match(message, /원래 브랜치와 원래 작업 트리를 건드리지 않는 것은 walter가 보장한다\. 완료 기준·완료 조건으로 쓰지 않는다/, `${role}: walter가 보장하는 것`);
    }
    const intentMessage = h.runner.callsFor('intent')[0]?.userMessage ?? '';
    assert.match(intentMessage, /## 저장소 파일 \(1개\)\nREADME\.md/);
    assert.match(intentMessage, new RegExp(`실행 환경: ${process.platform}, node ${process.version}`));
    assert.match(h.runner.callsFor('strategy')[0]?.userMessage ?? '', /## 저장소 파일 \(1개\)\nREADME\.md/);
    const gateCall = h.runner.callsFor('gate')[1]?.userMessage ?? '';
    assert.match(gateCall, /m2\.d1: todo\.mjs가 add·list·done 명령을 받는다/);
    assert.match(gateCall, /c2: /);
    assert.match(gateCall, /검증: node --test → tests 2, pass 2, fail 0/);
    assert.match(gateCall, /변경 파일 \(3개\)/);
    // 문지기에게 수행원이 쓴 글과 walter가 기록한 도구 출력은 따로 간다
    assert.match(gateCall, /수행원 완료 보고 \(수행원이 쓴 글이다\. 주장이지 증거가 아니다\):\n검증: node --test →/);
    const checks = gateCall.slice(gateCall.indexOf('검증·테스트로 보이는 도구 출력'), gateCall.indexOf('실행 로그 꼬리'));
    assert.match(checks, /\[result\] tests 2, pass 2, fail 0/);
    assert.ok(!checks.includes('검증: node --test →'), '수행원이 쓴 "검증: …" 문장은 도구 출력 절에 들어가지 않는다');
    // 실행 폴더에는 도구가 낸 출력만 따로 남는다(문지기 검증기가 인용을 여기에 대조한다)
    const toolOutput = fs.readFileSync(path.join(h.goalDir(done.state), 'runs', h.adapter.starts[1]?.runId ?? '', 'tool-output.log'), 'utf8');
    assert.equal(toolOutput, '[result] 추가: 1. 우유\n1. [ ] 우유\n[result] tests 2, pass 2, fail 0\n');
    assert.ok(!toolOutput.includes('m2 시작') && !toolOutput.includes('검증:') && !toolOutput.includes('[tool]'), '수행원이 쓴 글도, 수행원이 넣은 명령 문구도 들어가지 않는다');
    // 수행원에게도 알린다: 보고에 적는 것이 아니라 실행한 기록이 증거다
    assert.match(h.adapter.starts[0]?.prompt ?? '', /문지기는 네가 쓴 글이 아니라 실제로 실행된 명령과 그 출력을 근거로 판정한다/);
    // 문지기는 파일을 열어 볼 수 없다: 파일 내용으로 확인할 조건은 그 부분을 출력해 두라고 미리 알린다(안 그러면 반려 → 재작업 한 번이 든다)
    assert.match(h.adapter.starts[0]?.prompt ?? '', /파일의 내용으로 확인할 완료 조건은 그 부분을 `cat`·`grep`으로 출력해 로그에 남긴다/);
  } finally {
    h.cleanup();
  }
});

test('작은 일은 마일스톤 1개로 끝난다: 수행원 1회, 집사 6회, 문지기는 마일스톤 조건과 브리프 기준을 한 번에 본다', async () => {
  const plan = fx<{ milestones: Array<Record<string, unknown>> }>('plan');
  const single = { ...plan, milestones: [{ ...plan.milestones[1], id: 'm1', title: '할 일 CLI와 사용법' }] };
  const pass = fx<GateReport>('gate-pass-m2');
  const gatePass = { ...pass, milestoneId: 'm1', checked: pass.checked.map((c) => ({ ...c, criterionId: c.criterionId.replace('m2.', 'm1.') })) };
  const script = JSON.parse(fs.readFileSync(path.join(fixturesRoot(), 'scripts', 'm2.json'), 'utf8')) as MockStep[];
  const h = harness({
    intent: [fx('brief')], strategy: [single], redteam: [fx('redteam-pre-pass'), fx('redteam-post-pass')], gate: [gatePass], retro: [fx('retro')],
  }, { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.phase, 'DONE');
    assert.equal(state.completed.length, 1);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work']]);
    assert.equal(h.runner.calls.length, 6, '의도 → 전략 → 착수 전 레드팀 → (수행원) → 마감 레드팀 → 문지기 → 회고');
    // 처음이자 마지막 마일스톤이다: 마일스톤 조건과 브리프의 완료 기준을 함께 확인한다
    const gateCall = h.runner.callsFor('gate')[0]?.userMessage ?? '';
    for (const id of ['m1.d1', 'm1.d2', 'c1', 'c2']) assert.ok(gateCall.includes(`- ${id}: `), `문지기 기준에 ${id}가 있다`);
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /m1 할 일 CLI와 사용법 \(mock, 시도 1\) — 게이트 통과/);
  } finally {
    h.cleanup();
  }
});

test('실행 로그: 연달아 온 진행 표식은 쌓지 않는다(같은 표식은 한 줄, 도구 실행 중 신호는 마지막 것만)', async () => {
  const script = (order: WorkerOrder): MockStep[] => (order.milestoneId === 'm1'
    ? [
      { emit: '[writing]' }, { emit: '[writing]' }, { emit: '[writing]' },
      { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
      { emit: '[running] Bash 30초째' }, { emit: '[running] Bash 60초째' }, { emit: '[running] Bash 90초째' },
      { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ]
    : [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } }, { commit: 'feat: cli' },
      { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ]);
  const h = harness(HAPPY(), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    const transcript = fs.readFileSync(path.join(h.goalDir(state), 'runs', h.adapter.starts[0]?.runId ?? '', 'transcript.log'), 'utf8').split('\n');
    assert.equal(transcript.filter((line) => line === '[writing]').length, 1);
    assert.deepEqual(transcript.filter((line) => line.startsWith('[running]')), ['[running] Bash 90초째']);
  } finally {
    h.cleanup();
  }
});

test('walter의 git 관찰은 인덱스를 고쳐 쓰지 않는다(수행원의 git add·commit과 index.lock을 다투지 않는다)', () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    // 내용은 그대로 두고 파일 시각만 바꾼다: 선택 잠금을 잡는 git status는 이때 인덱스의 stat 정보를 고쳐 쓴다
    const later = new Date(Date.now() + 120000);
    fs.utimesSync(path.join(repo, 'README.md'), later, later);
    const index = path.join(repo, '.git', 'index');
    const old = new Date(Date.now() - 3600000);
    fs.utimesSync(index, old, old);
    assert.equal(repoSnapshot(repo).dirty, false);
    assert.equal(filesChangedSince(repo, headCommit(repo)).length, 0);
    assert.equal(Math.round(fs.statSync(index).mtimeMs), Math.round(old.getTime()), '관찰만 했는데 인덱스가 다시 쓰였다');
  } finally {
    rm(root);
  }
});

test('git 저장소가 아니면 제자리에서 작업하고 커밋 없이도 완주한다', async () => {
  const h = harness(HAPPY(), { git: false });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.branch, null);
    assert.equal(state.workdir, h.repo);
    assert.ok(fs.existsSync(path.join(h.repo, 'todo.mjs')));
    assert.deepEqual(state.completed.map((c) => c.commits.length), [0, 0]);
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /git 브랜치 없음/);
    assert.match(h.runner.callsFor('strategy')[0]?.userMessage ?? '', /## 작업 방식\n- git 저장소가 아니다: 수행원은 이 폴더에 파일을 직접 쓰고 커밋은 만들지 않는다/);
  } finally {
    h.cleanup();
  }
});

test('작업 트리가 더러우면 시작을 거부하고 --allow-dirty를 요구한다', async () => {
  const h = harness(HAPPY());
  try {
    fs.writeFileSync(path.join(h.repo, 'wip.txt'), '작업 중\n');
    await assert.rejects(() => h.orch.start('요청', START), /--allow-dirty/);
    assert.equal(h.runner.calls.length, 0);
    const { code } = await h.orch.start('요청', { ...START, allowDirty: true });
    assert.equal(code, 0);
    assert.equal(fs.readFileSync(path.join(h.repo, 'wip.txt'), 'utf8'), '작업 중\n');
  } finally {
    h.cleanup();
  }
});

test('--attach와 --max-hours: 첨부는 가려서 1번 집사에게만 인라인하고(.env는 빼고), 시간 상한은 주인이 준 값으로', async () => {
  const h = harness({ intent: [fx('brief')], strategy: [fx('plan')], redteam: [fx('redteam-pre-pass')] });
  try {
    fs.writeFileSync(path.join(h.repo, 'notes.md'), '할 일 앱 메모\nAPI_KEY=abcd1234efgh5678\n');
    fs.writeFileSync(path.join(h.repo, '.env'), 'DB_PASSWORD=hunter2hunter2\n');
    const { state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, dryRun: true, allowDirty: true, maxHours: 1.5, attach: ['notes.md', '.env'] });
    assert.equal(state.limits.maxWallClockMs, 5400000);
    const notes = path.join(h.repo, 'notes.md');
    assert.deepEqual(state.attachments, [notes, path.join(h.repo, '.env')], '어디서 실행해도 같은 파일을 가리키게 절대 경로로 남긴다');
    const intent = h.runner.callsFor('intent')[0]?.userMessage ?? '';
    assert.ok(intent.includes(`### ${notes}\n할 일 앱 메모\nAPI_KEY=***`));
    assert.ok(intent.includes(`### ${path.join(h.repo, '.env')}\n[비밀값 포함으로 제외]`));
    assert.ok(!h.runner.calls.some((c) => c.userMessage.includes('abcd1234efgh5678') || c.userMessage.includes('hunter2')), '비밀값은 어떤 집사 프롬프트에도 들어가지 않는다');
    assert.ok(!(h.runner.callsFor('strategy')[0]?.userMessage ?? '').includes('할 일 앱 메모'));
  } finally {
    h.cleanup();
  }
});

test('--attach: 읽을 수 없는 첨부는 집사를 부르기 전에 거부하고, 읽은 첨부는 수행원 지시서에 경로로 실린다', async () => {
  const h = harness(HAPPY());
  try {
    fs.writeFileSync(path.join(h.repo, 'notes.md'), '할 일 앱 메모\n');
    fs.writeFileSync(path.join(h.repo, '.env'), 'DB_PASSWORD=hunter2hunter2\n');
    // 주인이 준 자료 없이 몇 시간짜리 일을 시작하지 않는다: 경로 오타는 5초면 고친다
    await assert.rejects(
      () => h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, allowDirty: true, attach: ['notes.md', 'missing.txt'] }),
      (err: unknown) => err instanceof UsageError && err.message.includes(`첨부 파일을 읽을 수 없습니다: ${path.join(h.repo, 'missing.txt')}`),
    );
    assert.equal(h.runner.calls.length, 0);
    assert.ok(!fs.existsSync(path.join(h.repo, '.walter', 'goals')), '목표도 만들지 않는다');

    const { code } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, allowDirty: true, attach: ['notes.md', '.env'] });
    assert.equal(code, 0);
    // 수행원은 worktree에서 돈다(커밋 안 된 notes.md는 거기 없다). 원문을 읽을 수 있게 절대 경로를 준다. .env는 가리키지 않는다
    for (const order of h.adapter.starts) {
      assert.ok(order.prompt.includes(`첨부(주인이 요청과 함께 준 원문): ${path.join(h.repo, 'notes.md')}`), order.prompt.slice(-400));
      assert.ok(!order.prompt.includes(path.join(h.repo, '.env')));
      assert.deepEqual(order.extraContextPaths, [path.join(h.repo, 'notes.md')]);
    }
  } finally {
    h.cleanup();
  }
});

test('CLI: --attach의 상대 경로는 --repo가 아니라 명령을 친 폴더 기준이다', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    fs.writeFileSync(path.join(root, 'spec.md'), '# 스펙\n');
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(`ERR ${line}`), env: { PATH: process.env.PATH ?? '', WALTER_MOCK_SCENARIO: 'demo' }, cwd: root };
    assert.equal(await main(['run', '요청', '--worker', 'mock', '--dry-run', '--repo', 'repo', '--attach', 'spec.md'], io), 0, out.join('\n'));
    const goals = fs.readdirSync(path.join(repo, '.walter', 'goals'));
    const state = JSON.parse(fs.readFileSync(path.join(repo, '.walter', 'goals', goals[0] ?? '', 'goal.json'), 'utf8'));
    assert.deepEqual(state.attachments, [path.join(root, 'spec.md')]);
    out.length = 0;
    assert.equal(await main(['run', '요청', '--worker', 'mock', '--dry-run', '--repo', 'repo', '--attach', 'nope.md'], io), 2);
    assert.match(out.join('\n'), /ERR 사용법 오류: 첨부 파일을 읽을 수 없습니다: .*nope\.md/);
  } finally {
    rm(root);
  }
});

test('--dry-run: 브리프·계획·레드팀·중재까지만 돌고 수행원도 브랜치도 만들지 않는다', async () => {
  const h = harness({ intent: [fx('brief')], strategy: [fx('plan')], redteam: [fx('redteam-pre-warn')], arbiter: [fx('arbiter-proceed-with-changes')] });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, dryRun: true });
    assert.equal(code, 0);
    assert.equal(h.adapter.starts.length, 0);
    assert.equal(state.dryRun, true);
    assert.equal(state.branch, null);
    assert.equal(sh(h.repo, 'git', ['branch', '--list']).trim(), '* main');
    assert.ok(!fs.existsSync(path.join(h.repo, '.walter', 'worktrees')));
    assert.ok(!fs.existsSync(state.reportPath));
    assert.deepEqual(h.runner.calls.map((c) => c.role), ['intent', 'strategy', 'redteam', 'arbiter']);
    const printed = h.out.join('\n');
    assert.match(printed, /\[dry-run\]\s+브리프 — 할 일을 추가·목록·완료 처리하는 Node CLI/);
    assert.match(printed, /\[dry-run\]\s+  m1 저장소 계층과 테스트 → mock/);
    assert.match(printed, /\[dry-run\]\s+착수 전 검증 — 레드팀 WARN → 중재 PROCEED_WITH_CHANGES/);
    assert.match(printed, /부르지 않은 집사: 3 monitor · 6 gate · 7 retro/);
    assert.ok(fs.existsSync(path.join(h.goalDir(state), 'brief.md')) && fs.existsSync(path.join(h.goalDir(state), 'plan.md')));
  } finally {
    h.cleanup();
  }
});

test('CLI: walter run --worker mock 한 번으로 DONE까지 가고 REPORT.md가 생긴다', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(`ERR ${line}`), env: { PATH: process.env.PATH ?? '', WALTER_MOCK_SCENARIO: 'demo' }, cwd: repo };
    const code = await main(['run', '간단한 할 일 앱 CLI를 만들어줘', '--worker', 'mock'], io);
    assert.equal(code, 0, out.join('\n'));
    const goals = fs.readdirSync(path.join(repo, '.walter', 'goals'));
    assert.equal(goals.length, 1);
    const report = fs.readFileSync(path.join(repo, '.walter', 'goals', goals[0] ?? '', 'REPORT.md'), 'utf8');
    assert.match(report, /— DONE/);
    assert.match(report, /중재: pre WARN → PROCEED_WITH_CHANGES/);
    assert.ok(out.some((line) => line.startsWith('[5 arbiter]')));
    assert.equal(await main(['run'], io), 2, '요청문이 없으면 사용법 오류');
    assert.equal(await main(['run', '요청', '--worker', 'gpt'], io), 2);
  } finally {
    rm(root);
  }
});
