import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { ClaudeAdapter, detectConfig, resolveAdapter } from '../src/adapters/index.js';
import { parseClaudeLine } from '../src/adapters/claude.js';
import type { CliWorkerHandle } from '../src/adapters/cliworker.js';
import { consult, intent } from '../src/butlers/index.js';
import { main } from '../src/cli.js';
import { CliButlerRunner, unwrapClaudeJson } from '../src/runners/cli.js';
import { ButlerTransportError } from '../src/runners/types.js';
import { DEFAULT_CONFIG } from '../src/store.js';
import { isAlive } from '../src/util/proc.js';
import { RealClock } from '../src/util/time.js';
import { argvLog, created, ctxFor, fakeBin, feed, fixturesRoot, gitRepo, orderFor, rm, sh, tmpDir, until } from './helpers/tmp.js';

function setup(childEnv: Record<string, string> = {}, extraArgs: string[] = []) {
  const root = tmpDir();
  const repo = gitRepo(root);
  const runDir = path.join(root, 'runs', 'r0001-m1-work');
  const log = path.join(root, 'argv.log');
  const adapter = new ClaudeAdapter({
    config: { bin: fakeBin('fake-claude.mjs'), extraArgs },
    env: { PATH: process.env.PATH ?? '' },
    childEnv: { WALTER_ARGV_LOG: log, ...childEnv },
    progressMs: 40, graceMs: 300,
  });
  return { root, repo, runDir, log, adapter };
}

test('claude 어댑터: probe는 버전을 읽고, 실행 파일이 없으면 available=false(ENOENT)', async () => {
  const s = setup();
  try {
    assert.deepEqual(await s.adapter.probe(), { available: true, version: '9.9.9 (fake-claude)', detail: fakeBin('fake-claude.mjs') });
    const missing = await new ClaudeAdapter({ config: { bin: path.join(s.root, 'no-such-claude') }, env: { PATH: '' } }).probe();
    assert.equal(missing.available, false);
    assert.match(missing.detail, /ENOENT/);
    // WALTER_CLAUDE_BIN이 config.bin보다 앞선다
    const byEnv = resolveAdapter('claude', { config: DEFAULT_CONFIG, env: { PATH: process.env.PATH ?? '', WALTER_CLAUDE_BIN: fakeBin('fake-claude.mjs') }, clock: new RealClock(), repoPath: s.repo });
    assert.equal((await byEnv.probe()).version, '9.9.9 (fake-claude)');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: stream-json을 이벤트로 옮기고 세션·최종 보고·커밋·변경 파일을 모은다', async () => {
  const s = setup({ FAKE_COMMIT: '1' }, ['--permission-mode', 'acceptEdits']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    const result = await handle.waitDone();
    const events = handle.events(0);
    const order = events.filter((e) => e.kind !== 'progress').map((e) => e.kind);
    assert.deepEqual(order, ['init', 'text', 'tool', 'text', 'text', 'text', 'exit']);
    assert.deepEqual(events.find((e) => e.kind === 'init'), { kind: 'init', at: events[0]?.at, sessionId: 'sess-fake-001' });
    assert.equal(handle.sessionId, 'sess-fake-001');
    assert.deepEqual(events.find((e) => e.kind === 'tool' && e.name === 'Write'), { kind: 'tool', at: events.find((e) => e.kind === 'tool')?.at, name: 'Write', summary: 'a.txt' });
    assert.ok(events.some((e) => e.kind === 'text' && e.text === '[result] tests 2, pass 2, fail 0'));
    assert.ok(events.some((e) => e.kind === 'text' && e.text.includes('"mystery"')), '모르는 줄은 버리지 않고 text로 남긴다');

    assert.equal(result.exitCode, 0);
    assert.equal(result.aborted, false);
    assert.equal(result.finalMessage, '완료: 파일 2개를 만들었습니다');
    assert.equal(result.commits.length, 1);
    assert.equal(result.commits[0], sh(s.repo, 'git', ['rev-parse', 'HEAD']));
    assert.deepEqual(result.filesTouched, ['a.txt', 'b.txt']);
    const last = events.filter((e) => e.kind === 'progress').at(-1);
    assert.deepEqual([last?.kind === 'progress' && last.commits, last?.kind === 'progress' && last.filesTouched], [1, 2]);

    // 로그와 결과는 runs/<runId>/에 남는다
    assert.ok(fs.readFileSync(path.join(s.runDir, 'stdout.jsonl'), 'utf8').includes('"session_id":"sess-fake-001"'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.runDir, 'result.json'), 'utf8')).finalMessage, result.finalMessage);
    assert.ok(!fs.existsSync(path.join(s.runDir, 'worker.pid')));
    assert.deepEqual(argvLog(s.log)[0], ['-p', 'a.txt와 b.txt를 만들어라', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: steer는 프로세스를 끝내고 --resume <sessionId> + 지시문으로 다시 띄운다', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null && handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    const firstPid = handle.pid as number;
    await handle.steer('A 대신 B');
    assert.notEqual(handle.pid, firstPid);
    assert.equal(isAlive(firstPid), false);
    const result = await handle.waitDone();
    const calls = argvLog(s.log);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['-p', 'A 대신 B', '--output-format', 'stream-json', '--verbose', '--resume', 'sess-fake-001']);
    assert.equal(result.finalMessage, '완료(이어서): A 대신 B');
    assert.equal(result.aborted, false);
    assert.deepEqual(result.filesTouched, ['a.txt', 'a2.txt', 'b.txt', 'b2.txt']);
    // 이미 끝난 뒤의 지시는 다시 띄우지 않는다
    await handle.steer('늦은 지시');
    assert.equal(argvLog(s.log).length, 2);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: stop은 SIGTERM을 보내고 3초 안에 끝나며 aborted=true', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null);
    const pid = handle.pid as number;
    assert.equal(isAlive(pid), true);
    const started = Date.now();
    await handle.stop('abort');
    const result = await handle.waitDone();
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(handle.signals, ['SIGTERM']);
    assert.equal(result.aborted, true);
    assert.equal(result.signal, 'SIGTERM');
    assert.throws(() => process.kill(pid, 0), '프로세스가 남지 않는다');
    assert.equal(sh(s.repo, 'git', ['log', '--oneline']).split('\n').length, 1, '중단은 프로세스 종료까지만: git은 건드리지 않는다');
    assert.ok(fs.existsSync(path.join(s.repo, 'a.txt')), '수행원이 만든 파일도 지우지 않는다');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: SIGTERM을 무시하면 유예 뒤 SIGKILL까지 가고 프로세스가 남지 않는다', async () => {
  const s = setup({ FAKE_IGNORE_TERM: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    const pid = handle.pid as number;
    await handle.stop('owner');
    const result = await handle.waitDone();
    assert.deepEqual(handle.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.aborted, true);
    assert.throws(() => process.kill(pid, 0));
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: steer로 다시 띄운 프로세스도 stop이 끝내고, steer와 stop이 겹치면 다시 띄우지 않는다', async () => {
  const s = setup({ FAKE_HANG: 'always' });
  try {
    // ① steer가 끝난 직후 stop: 새로 뜬 프로세스까지 남지 않는다
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null);
    const firstPid = handle.pid as number;
    await handle.steer('A 대신 B');
    const secondPid = handle.pid as number;
    assert.notEqual(secondPid, firstPid);
    await until(() => argvLog(s.log).length === 2); // 다시 뜬 프로세스가 실제로 돌기 시작한 뒤
    await handle.stop('abort');
    const result = await handle.waitDone();
    assert.equal(result.aborted, true);
    assert.deepEqual(handle.signals, ['SIGTERM', 'SIGTERM']);
    assert.throws(() => process.kill(firstPid, 0));
    assert.throws(() => process.kill(secondPid, 0));
    assert.equal(argvLog(s.log).length, 2);

    // ② steer와 stop이 동시에: 중단이 이긴다(다시 띄우지 않는다)
    const other = await s.adapter.start(orderFor(s.repo, `${s.runDir}-b`)) as CliWorkerHandle;
    await until(() => other.sessionId !== null);
    const pid = other.pid as number;
    await Promise.all([other.steer('늦은 지시'), other.stop('owner')]);
    assert.equal((await other.waitDone()).aborted, true);
    assert.equal(other.pid, pid, '새 프로세스가 뜨지 않았다');
    assert.throws(() => process.kill(pid, 0));
    assert.equal(argvLog(s.log).length, 3);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 비정상 종료는 실패로 숨기지 않고 exitCode로 남긴다', async () => {
  const s = setup({ FAKE_EXIT: '3' });
  try {
    const result = await (await s.adapter.start(orderFor(s.repo, s.runDir))).waitDone();
    assert.equal(result.exitCode, 3);
    assert.equal(result.aborted, false);
  } finally {
    rm(s.root);
  }
});

test('stream-json 파서: result의 is_error는 error 이벤트, 깨진 줄은 text', () => {
  const failed = parseClaudeLine(JSON.stringify({ type: 'result', is_error: true, result: '권한이 없어 중단' }), 't');
  assert.deepEqual(failed.events, [{ kind: 'error', at: 't', message: '권한이 없어 중단' }]);
  assert.equal(failed.finalMessage, '권한이 없어 중단');
  assert.deepEqual(parseClaudeLine('{"type":"assist', 't').events, [{ kind: 'text', at: 't', text: '{"type":"assist' }]);
  const toolError = parseClaudeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'ENOENT' }] }] } }), 't');
  assert.deepEqual(toolError.events, [{ kind: 'error', at: 't', message: 'ENOENT' }]);
});

test('CLI 집사 러너: claude -p --output-format json의 result를 꺼내 계약 검증까지 통과한다', async () => {
  const root = tmpDir();
  try {
    const reply = path.join(fixturesRoot(), 'butlers', 'brief.json');
    const log = path.join(root, 'argv.log');
    const runner = new CliButlerRunner({
      backend: 'claude', bin: fakeBin('fake-claude.mjs'), model: 'some-model', extraArgs: ['--tools', ''], cwd: root,
      env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_REPLY_FILE: reply, WALTER_ARGV_LOG: log },
    });
    const state = feed([created()]).state;
    const { report } = await consult(runner, intent, ctxFor(state, 'brief'));
    assert.equal(report.doneCriteria.length, 2);
    const argv = argvLog(log)[0] ?? [];
    assert.deepEqual(argv.slice(2), ['--output-format', 'json', '--model', 'some-model', '--tools', '']);
    assert.ok(argv[1]?.startsWith('너는 월터 집사단의 1번 집사'), '시스템 프롬프트를 앞에 붙여 하나의 프롬프트로 보낸다');
    assert.ok(argv[1]?.includes('## 주인 요청 원문'));
    assert.deepEqual(unwrapClaudeJson('[{"type":"system"},{"type":"result","result":"{}"}]'), { text: '{}', isError: false });
    assert.deepEqual(unwrapClaudeJson('그냥 글'), { text: '그냥 글', isError: false });
  } finally {
    rm(root);
  }
});

test('CLI 집사 러너: 비정상 종료·타임아웃·실행 파일 없음은 ButlerTransportError', async () => {
  const root = tmpDir();
  try {
    const base = { backend: 'claude' as const, bin: fakeBin('fake-claude.mjs'), model: null, extraArgs: [], cwd: root };
    const req = { role: 'intent' as const, purpose: 'brief' as const, systemPrompt: 's', userMessage: 'u', schemaName: 'TaskBrief', timeoutMs: 5000 };
    await assert.rejects(() => new CliButlerRunner({ ...base, env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_EXIT: '1' } }).run(req),
      (err: unknown) => err instanceof ButlerTransportError && /종료 코드 1/.test(err.message) && /인증 실패 흉내/.test(err.message));
    await assert.rejects(() => new CliButlerRunner({ ...base, env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_SLEEP_MS: '5000' } }).run({ ...req, timeoutMs: 150 }),
      (err: unknown) => err instanceof ButlerTransportError && /150ms/.test(err.message));
    await assert.rejects(() => new CliButlerRunner({ ...base, bin: path.join(root, 'nope') }).run(req), ButlerTransportError);
  } finally {
    rm(root);
  }
});

test('walter init·doctor: --help에 실제로 있는 플래그만 기본값으로 넣고, 없는 수행원은 (없음)으로 표시한다', async () => {
  const root = tmpDir();
  try {
    const env = { PATH: process.env.PATH ?? '', WALTER_CLAUDE_BIN: fakeBin('fake-claude.mjs'), WALTER_CODEX_BIN: path.join(root, 'no-codex'), WALTER_SZ_BIN: fakeBin('fake-claude.mjs') };
    const detected = await detectConfig(DEFAULT_CONFIG, env, ['claude', 'codex', 'butler']);
    assert.deepEqual(detected.config.adapters.claude.extraArgs, ['--permission-mode', 'acceptEdits']);
    assert.deepEqual(detected.config.adapters.codex.extraArgs, [], '설치 안 된 CLI의 플래그는 추측하지 않는다');
    assert.deepEqual(detected.config.butler.extraArgs, ['--tools', '']);
    assert.deepEqual(DEFAULT_CONFIG.adapters.claude.extraArgs, [], '기본 설정 객체는 바꾸지 않는다');

    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line), env, cwd: root };
    assert.equal(await main(['init', '--repo', 'proj'], io), 0);
    const config = JSON.parse(fs.readFileSync(path.join(root, 'proj', '.walter', 'config.json'), 'utf8'));
    assert.deepEqual(config.adapters.claude.extraArgs, ['--permission-mode', 'acceptEdits']);
    assert.match(fs.readFileSync(path.join(root, 'proj', '.walter', 'owner-profile.md'), 'utf8'), /## 취향\n- 결과 보고는 결론부터, 근거는 그다음\./);
    assert.equal(await main(['init', '--repo', 'proj'], io), 0, '두 번 해도 기존 파일을 건드리지 않는다');

    out.length = 0;
    assert.equal(await main(['doctor', '--repo', 'proj'], io), 0, '진단 명령은 없는 것이 있어도 실패하지 않는다');
    const table = out.join('\n');
    assert.match(table, /수행원 claude\s+OK\s+9\.9\.9 \(fake-claude\)/);
    assert.match(table, /수행원 codex\s+\(없음\)/);
    assert.match(table, /수행원 mock\s+OK/);
  } finally {
    rm(root);
  }
});
