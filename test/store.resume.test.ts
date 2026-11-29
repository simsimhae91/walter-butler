import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { intent } from '../src/butlers/index.js';
import { main } from '../src/cli.js';
import { cleanupStaleWorkers } from '../src/orchestrator.js';
import { reduce } from '../src/orchestrator/reducer.js';
import { renderStatus } from '../src/report.js';
import { CorruptError, Store } from '../src/store.js';
import type { GoalState, WalterEvent } from '../src/types.js';
import { LockedError } from '../src/util/fsx.js';
import { isAlive } from '../src/util/proc.js';
import { at, created, ctxFor, finished, fx, harness, progress, reported, rm, tmpDir } from './helpers/tmp.js';

/** 이벤트를 차례로 리듀서에 넣어 저장소에 적는다. 각 seq 시점의 상태를 돌려준다. */
function write(store: Store, events: Array<WalterEvent | ((state: GoalState) => WalterEvent)>, from: GoalState | null = null): GoalState[] {
  const states: GoalState[] = [];
  let state = from;
  for (const next of events) {
    const event = typeof next === 'function' ? next(state as GoalState) : next;
    const result = reduce(state, event);
    store.append(event, result.state, result.effects);
    state = result.state;
    states.push(state);
  }
  return states;
}

const goalEvent = (repo: string): WalterEvent => ({ ...created({ pollIntervalMs: 1000 }), repoPath: repo, workdir: repo } as WalterEvent);

/** GATE까지 가는 이벤트 10개. */
const TEN = (repo: string): Array<WalterEvent | ((state: GoalState) => WalterEvent)> => [
  goalEvent(repo),
  reported('intent', 'brief', fx('brief')),
  reported('strategy', 'plan', fx('plan')),
  reported('redteam', 'pre', fx('redteam-pre-pass')),
  (s) => progress(s, { commits: 1, files: 1, seconds: 10 }),
  (s) => progress(s, { lines: 3, seconds: 11 }),
  (s) => progress(s, { seconds: 12 }),
  { type: 'TICK', at: at(13) },
  (s) => finished(s, 14),
  reported('redteam', 'post', fx('redteam-post-pass'), 15),
];

const GOAL = 'g-20261129-1700-test';

test('복구: 스냅샷을 5번째 시점으로 되돌려도, 그 뒤 이벤트만 재생해 같은 상태가 된다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root));
    assert.equal(states.length, 10);
    assert.equal(states[9]?.phase, 'GATE');
    fs.writeFileSync(store.goalFile(GOAL, 'goal.json'), JSON.stringify(states[4]));

    const recovered = new Store(root).recover(GOAL, at(100));
    assert.deepEqual(recovered.state, states[9]);
    assert.deepEqual(recovered.effects, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.goalFile(GOAL, 'goal.json'), 'utf8')), states[9], '스냅샷도 최신으로 맞춘다');
    assert.deepEqual(JSON.parse(fs.readFileSync(store.activePath, 'utf8')), { goalId: GOAL, phase: 'GATE', seq: 10, updatedAt: at(15) });

    // 스냅샷이 아예 없어도 로그만으로 복원한다
    fs.rmSync(store.goalFile(GOAL, 'goal.json'));
    assert.deepEqual(new Store(root).recover(GOAL, at(100)).state, states[9]);
    assert.equal(new Store(root).activeGoalId(), GOAL);
  } finally {
    rm(root);
  }
});

test('복구: 마지막 줄이 잘렸으면 그 줄만 보존해 옮기고, RUNNING이었다면 추측하지 않고 주인에게 묻는다', () => {
  for (const snapshotAhead of [false, true]) {
    const root = tmpDir();
    try {
      const store = new Store(root);
      store.init();
      const states = write(store, TEN(root).slice(0, 7)); // seq 7까지: RUNNING
      const file = store.goalFile(GOAL, 'events.jsonl');
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      const half = (lines[6] ?? '').slice(0, 40);
      fs.writeFileSync(file, `${lines.slice(0, 6).join('\n')}\n${half}`);
      // 평소의 죽음(스냅샷은 seq 6)과, 스냅샷만 앞선 경우(seq 7) 둘 다 본다
      fs.writeFileSync(store.goalFile(GOAL, 'goal.json'), JSON.stringify(states[snapshotAhead ? 6 : 5]));

      const recovered = new Store(root).recover(GOAL, at(100));
      assert.equal(recovered.state.phase, 'AWAITING_OWNER');
      assert.equal(recovered.state.seq, 7);
      assert.equal(recovered.state.pendingQuestion?.kind, 'recovery');
      assert.match(recovered.state.pendingQuestion?.question ?? '', /이벤트 로그가 잘려 있어 m1의 마지막 상태를 확신할 수 없습니다/);
      assert.deepEqual(recovered.state.pendingQuestion?.options.map((o) => o.action), ['retry', 'stop']);
      assert.deepEqual(recovered.effects.map((e) => e.kind), ['askOwner']);

      // 원문은 사라지지 않는다
      assert.equal(fs.readFileSync(store.goalFile(GOAL, 'events.recovered.jsonl'), 'utf8'), `${half}\n`);
      const after = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(after.map((line) => line.seq), [1, 2, 3, 4, 5, 6, 7]);
      assert.equal(after[6].event.type, 'LOG_TRUNCATED');
      assert.ok(recovered.notes.some((note) => note.includes('events.recovered.jsonl')));
      // 다시 복구해도 같은 상태(두 번 묻지 않는다)
      assert.deepEqual(new Store(root).recover(GOAL, at(200)).state, recovered.state);
    } finally {
      rm(root);
    }
  }
});

test('복구: RUNNING이 아닌 단계에서 잘렸으면 묻지 않고 마지막으로 확실한 상태에서 이어 간다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root).slice(0, 3)); // seq 3: PRE_REDTEAM
    fs.appendFileSync(store.goalFile(GOAL, 'events.jsonl'), '{"seq":4,"at":"2026-11-29T08:00:01.000Z","event":{"type":"BUTLER_REP');
    const recovered = new Store(root).recover(GOAL, at(100));
    assert.deepEqual(recovered.state, states[2]);
    assert.deepEqual(recovered.effects, []);
    assert.ok(fs.existsSync(store.goalFile(GOAL, 'events.recovered.jsonl')));
  } finally {
    rm(root);
  }
});

test('복구: 스냅샷이 로그보다 앞서 있거나 중간 줄이 깨졌으면 CORRUPT — 상태를 바꾸지 않고 코드 2', async () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root));
    const file = store.goalFile(GOAL, 'events.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    fs.writeFileSync(file, `${lines.slice(0, 6).join('\n')}\n`); // 로그는 seq 6까지, 스냅샷은 seq 10
    const before = fs.readFileSync(store.goalFile(GOAL, 'goal.json'), 'utf8');
    assert.throws(() => new Store(root).recover(GOAL, at(100)), (err: unknown) => err instanceof CorruptError && /goal\.json seq 10 > events\.jsonl 최대 seq 6/.test(err.message));
    assert.equal(fs.readFileSync(store.goalFile(GOAL, 'goal.json'), 'utf8'), before);

    const err: string[] = [];
    const io = { out: () => undefined, err: (line: string) => err.push(line), env: {}, cwd: root };
    assert.equal(await main(['resume'], io), 2);
    assert.match(err.join('\n'), /CORRUPT.*goal\.json.*events\.jsonl/);
    assert.ok(err.join('\n').includes(store.goalDir(GOAL)), '어느 폴더의 파일이 어긋났는지 알려 준다');
    assert.ok(!fs.existsSync(store.goalFile(GOAL, '.lock')), '실패해도 잠금은 푼다');

    fs.writeFileSync(file, `${lines.slice(0, 3).join('\n')}\n깨진 줄\n${lines.slice(4).join('\n')}\n`);
    assert.throws(() => new Store(root).recover(GOAL, at(100)), /4번째 줄을 읽을 수 없습니다/);
    assert.equal(states.length, 10);
  } finally {
    rm(root);
  }
});

test('잠금: 살아 있는 pid가 쥐고 있으면 두 번째 실행은 코드 2, 죽은 pid의 잠금은 회수한다', async () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    write(store, TEN(root).slice(0, 2));
    const lock = store.goalFile(GOAL, '.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: at(0) }));
    assert.throws(() => store.lock(GOAL, at(1)), LockedError);
    const err: string[] = [];
    const io = { out: () => undefined, err: (line: string) => err.push(line), env: {}, cwd: root };
    assert.equal(await main(['resume'], io), 2);
    assert.match(err.join('\n'), new RegExp(`이미 실행 중입니다 \\(pid ${process.pid}`));
    assert.ok(fs.existsSync(lock), '남의 잠금은 지우지 않는다');

    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: at(0) }));
    const release = store.lock(GOAL, at(2));
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
    release();
    assert.ok(!fs.existsSync(lock));
  } finally {
    rm(root);
  }
});

test('append는 seq가 이어지지 않으면 쓰지 않는다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root).slice(0, 2));
    const stale = states[0] as GoalState;
    assert.throws(() => new Store(root).append({ type: 'TICK', at: at(9) }, { ...stale, seq: 5 }), CorruptError);
    assert.equal(fs.readFileSync(store.goalFile(GOAL, 'events.jsonl'), 'utf8').trim().split('\n').length, 2);
  } finally {
    rm(root);
  }
});

test('status의 최근 이벤트: 박동(TICK)은 빼고, 수행원 관찰에는 숫자를 붙인다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root).slice(0, 8));
    const text = renderStatus(states[7] as GoalState, store.readEvents(GOAL).lines, new Date(at(13)));
    const recent = text.slice(text.indexOf('최근 이벤트'), text.indexOf('열린 질문')).trim().split('\n');
    assert.equal(recent.length, 6, '제목 + 5건');
    assert.ok(!recent.some((line) => line.includes('TICK')), '수행원이 도는 동안 최근 5건이 박동으로 채워지면 읽을 것이 없다');
    assert.match(recent[3] ?? '', /#5 \d\d:\d\d:\d\d WORKER_PROGRESS · 새 커밋 1 · 변경 파일 1 · 새 로그 0줄/);
    assert.match(recent[4] ?? '', /#6 \d\d:\d\d:\d\d WORKER_PROGRESS · 새 커밋 0 · 변경 파일 1 · 새 로그 3줄/);
  } finally {
    rm(root);
  }
});

const AFTER_CRASH = () => ({
  redteam: [fx('redteam-post-pass'), fx('redteam-post-pass')],
  gate: [fx('gate-pass-m1'), fx('gate-pass-m2')],
  retro: [fx('retro')],
});

test('엔진이 RUNNING 중에 죽은 목표: resume이 같은 마일스톤을 다시 맡겨 완주하고, 그 사이 넣어 둔 주인 지시도 전달한다', async () => {
  const h = harness(AFTER_CRASH(), { git: false });
  try {
    const states = write(h.orch.store, TEN(h.repo).slice(0, 6));
    const crashed = states[5] as GoalState;
    assert.equal(crashed.phase, 'RUNNING');
    h.orch.store.init();

    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line), env: {}, cwd: h.repo };
    assert.equal(await main(['steer', 'README부터 써라'], io), 0);
    assert.match(out.join('\n'), /지시를 넣었습니다\. 다음 관찰\(1초 이내\)에 반영됩니다\./);
    assert.equal(await main(['status'], io), 0);
    assert.match(out.join('\n'), /단계  RUNNING · m1 "저장소 계층과 테스트" \(1\/2\) · 수행원 mock · 시도 1/);
    out.length = 0;
    assert.equal(await main(['status', '--json'], io), 0);
    assert.deepEqual(JSON.parse(out.join('\n')), crashed, 'status --json은 GoalState 그대로다');

    const { code, state } = await h.orch.resume();
    assert.equal(code, 0);
    assert.equal(state.phase, 'DONE');
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'retry'], ['m2', 'work']]);
    assert.deepEqual(h.adapter.handles[0]?.steers, ['README부터 써라']);
    assert.match(h.adapter.starts[1]?.prompt ?? '', /## 주인이 직접 한 말[^\n]*\n- 실행 중 지시\(m1\): README부터 써라/, '주인의 지시는 다음 마일스톤의 수행원에게도 간다');
    assert.deepEqual([state.inboxCursor, state.steers], [1, 0], '주인 지시는 집사의 지시 상한을 쓰지 않는다');
    assert.deepEqual(h.events(state).map((line) => line.seq), h.events(state).map((_, i) => i + 1));
    assert.ok(h.out.some((line) => line.startsWith('[resume]') && line.includes('RUNNING에서 이어 갑니다')));
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /주인 지시: README부터 써라/);
  } finally {
    h.cleanup();
  }
});

test('로그가 잘린 채 죽은 목표: resume은 질문 카드를 남기고 코드 3, 주인이 고르면 다시 실행해 완주한다', async () => {
  const h = harness(AFTER_CRASH(), { git: false });
  try {
    h.orch.store.init();
    write(h.orch.store, TEN(h.repo).slice(0, 6));
    fs.appendFileSync(h.orch.store.goalFile(GOAL, 'events.jsonl'), '{"seq":7,"at":"2026-11-29T08:00:12.000Z","event":{"type":"WORKER_PRO');
    const asked = await h.orch.resume();
    assert.equal(asked.code, 3);
    assert.equal(asked.state.pendingQuestion?.kind, 'recovery');
    assert.ok(fs.existsSync(h.orch.store.questionPath(GOAL, asked.state.pendingQuestion?.id ?? '')));
    assert.equal(h.out.filter((line) => line.includes('주인님 결정이 필요합니다')).length, 1);
    assert.equal(h.adapter.starts.length, 0);
    const done = await h.orch.answer(asked.state.pendingQuestion?.id ?? '', '1', null, { resume: true });
    assert.equal(done.code, 0);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'retry'], ['m2', 'work']]);
  } finally {
    h.cleanup();
  }
});

test('walter steer --abort: 수행원을 멈추고 중단 확인을 받는다', async () => {
  const h = harness(AFTER_CRASH(), { git: false });
  try {
    h.orch.store.init();
    write(h.orch.store, TEN(h.repo).slice(0, 6));
    const io = { out: () => undefined, err: () => undefined, env: {}, cwd: h.repo };
    assert.equal(await main(['steer', '--abort', '방향이 틀렸다'], io), 0);
    assert.equal(await main(['steer'], io), 2);
    const asked = await h.orch.resume();
    assert.equal(asked.code, 3);
    assert.match(asked.state.pendingQuestion?.question ?? '', /중단 요청을 받아 m1 수행원을 멈췄습니다/);
    assert.deepEqual(asked.state.pendingQuestion?.evidence, ['주인 입력: 방향이 틀렸다']);
    const stopped = await h.orch.answer(asked.state.pendingQuestion?.id ?? '', null, null); // 기본 선택지(중단)
    assert.equal(stopped.code, 4);
    assert.equal(stopped.state.phase, 'BLOCKED');
    assert.match(fs.readFileSync(stopped.state.reportPath, 'utf8'), /— BLOCKED[\s\S]*주인 중단 요청: 방향이 틀렸다/);
  } finally {
    h.cleanup();
  }
});

test('남은 수행원 정리: 명령줄에 이 목표 id가 보일 때만 끝내고, 확인 못 하면 건드리지 않는다', async () => {
  const root = tmpDir();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', GOAL], { detached: true, stdio: 'ignore' });
  child.unref();
  const exited = new Promise((resolve) => child.once('exit', resolve)); // 종료를 놓치지 않게 미리 건다
  try {
    const store = new Store(root);
    store.init();
    const runDir = store.runDir(GOAL, 'r0004-m1-work');
    fs.mkdirSync(runDir, { recursive: true });
    const pidFile = path.join(runDir, 'worker.pid');
    fs.writeFileSync(pidFile, `${child.pid}\n`);
    const out: string[] = [];

    assert.deepEqual(await cleanupStaleWorkers(store, GOAL, (line) => out.push(line), () => null), []);
    assert.equal(isAlive(child.pid as number), true);
    assert.match(out.join('\n'), /확인하지 못해 건드리지 않았습니다/);
    assert.deepEqual(await cleanupStaleWorkers(store, GOAL, (line) => out.push(line), () => 'vim notes.txt'), [], 'pid가 다른 프로세스에 재사용된 경우');
    assert.equal(isAlive(child.pid as number), true);

    const killed = await cleanupStaleWorkers(store, GOAL, (line) => out.push(line), () => `node -e ... ${GOAL}`);
    assert.deepEqual(killed, [child.pid]);
    assert.ok(!fs.existsSync(pidFile));
    await exited;
    assert.equal(isAlive(child.pid as number), false);

    fs.writeFileSync(pidFile, `${2 ** 22 + 4321}\n`);
    assert.deepEqual(await cleanupStaleWorkers(store, GOAL, (line) => out.push(line)), []);
    assert.ok(!fs.existsSync(pidFile), '죽은 pid 파일은 치운다');
  } finally {
    try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* 이미 끝남 */ }
    rm(root);
  }
});

test('잘린 꼬리 뒤의 approve: 먼저 복구한 다음 덧붙인다(반쪽 줄에 새 이벤트를 이어 붙이지 않는다)', async () => {
  const h = harness({}, { git: false });
  try {
    h.orch.store.init();
    const brief = intent.validate(fx('brief-question'), ctxFor(reduce(null, goalEvent(h.repo)).state, 'brief'));
    const states = write(h.orch.store, [goalEvent(h.repo), reported('intent', 'brief', brief)]);
    const asked = states[1] as GoalState;
    assert.equal(asked.phase, 'AWAITING_OWNER');
    const file = h.orch.store.goalFile(GOAL, 'events.jsonl');
    const half = '{"seq":3,"at":"2026-11-29T08:10:00.000Z","event":{"type":"OWNER_ANSW';
    fs.appendFileSync(file, half); // 답을 적다가 죽었다
    if (asked.pendingQuestion) h.orch.store.writeQuestion(GOAL, asked.pendingQuestion); // 엔진이 남겼을 질문 카드

    const answered = await h.orch.answer(asked.pendingQuestion?.id ?? '', '1', null);
    assert.equal(answered.state.phase, 'INTAKE');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.seq), [1, 2, 3]);
    assert.equal(lines[2].event.type, 'OWNER_ANSWERED');
    assert.equal(fs.readFileSync(h.orch.store.goalFile(GOAL, 'events.recovered.jsonl'), 'utf8'), `${half}\n`);
    assert.doesNotThrow(() => new Store(h.repo).recover(GOAL, at(500)));
  } finally {
    h.cleanup();
  }
});

test('append는 마지막 줄이 줄바꿈으로 끝나지 않은 로그에는 쓰지 않는다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const states = write(store, TEN(root).slice(0, 2));
    const file = store.goalFile(GOAL, 'events.jsonl');
    fs.appendFileSync(file, '{"seq":3,"at"');
    const before = fs.readFileSync(file, 'utf8');
    const next = reduce(states[1] as GoalState, reported('strategy', 'plan', fx('plan')));
    assert.throws(() => new Store(root).append(reported('strategy', 'plan', fx('plan')), next.state, next.effects), /잘려 있습니다/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    rm(root);
  }
});

test('잠금은 원자적으로 잡는다: 이미 있는 잠금 파일을 덮어쓰며 둘이 함께 들어가지 않는다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    write(store, TEN(root).slice(0, 2));
    const release = store.lock(GOAL, at(1));
    assert.throws(() => new Store(root).lock(GOAL, at(2)), LockedError);
    assert.throws(() => store.lock(GOAL, at(3)), LockedError);
    release();
    const again = new Store(root).lock(GOAL, at(4));
    again();
    assert.ok(!fs.existsSync(store.goalFile(GOAL, '.lock')));
  } finally {
    rm(root);
  }
});
