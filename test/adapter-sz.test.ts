import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { SzAdapter } from '../src/adapters/index.js';
import type { CliWorkerHandle } from '../src/adapters/cliworker.js';
import { szObserver } from '../src/adapters/sz.js';
import { argvLog, fakeBin, gitRepo, orderFor, rm, sh, tmpDir, until } from './helpers/tmp.js';

function setup(childEnv: Record<string, string> = {}, enabled = true) {
  const root = tmpDir();
  const repo = gitRepo(root);
  const runDir = path.join(root, 'runs', 'r0001-m1-work');
  const log = path.join(root, 'argv.log');
  const adapter = new SzAdapter({
    config: { bin: null, extraArgs: [], enabled },
    env: { PATH: process.env.PATH ?? '', WALTER_SZ_BIN: fakeBin('fake-claude.mjs') },
    childEnv: { WALTER_ARGV_LOG: log, FAKE_SZ: '1', ...childEnv },
    repoPath: repo, progressMs: 40, observeMs: 40, graceMs: 3000,
  });
  return { root, repo, runDir, log, adapter };
}

test('sz 어댑터: 켜 두었거나 저장소에 .sz/가 있을 때만 쓸 수 있다고 답한다', async () => {
  const off = setup({}, false);
  try {
    const probe = await off.adapter.probe();
    assert.equal(probe.available, false);
    assert.match(probe.detail, /꺼져 있음/);
    fs.mkdirSync(path.join(off.repo, '.sz'));
    const found = await off.adapter.probe();
    assert.equal(found.available, true, '.sz/가 있는 저장소면 쓴다');
    assert.equal(found.version, '9.9.9 (fake-claude)');
    assert.match(found.detail, /플러그인 설치 여부는 확인하지 못함/);
  } finally {
    rm(off.root);
  }
});

test('sz 어댑터: /sz:dive로 걸고, .sz/log의 새 줄과 산출물 변화가 progress에 잡힌다', async () => {
  const s = setup();
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'sz', '온보딩 화면을 만들어라')) as CliWorkerHandle;
    const result = await handle.waitDone();
    assert.equal(handle.worker, 'sz');
    assert.deepEqual(argvLog(s.log)[0]?.slice(0, 3), ['-p', '/sz:dive 온보딩 화면을 만들어라', '--output-format']);

    const events = handle.events(0);
    const texts = events.filter((e) => e.kind === 'text').map((e) => (e.kind === 'text' ? e.text : ''));
    assert.deepEqual(texts.filter((t) => t.startsWith('[.sz/log]')), ['[.sz/log] dive: 화면 1 분석', '[.sz/log] dive: 유저 플로우 정리', '[.sz/log] build: 계약 작성']);
    assert.ok(texts.includes(`[.sz] 변경: ${path.join('.sz', 'contract.json')}`));
    const fresh = events.filter((e) => e.kind === 'progress').reduce((sum, e) => sum + (e.kind === 'progress' ? e.newLines ?? 0 : 0), 0);
    assert.equal(fresh, 4, 'log 3줄 + contract.json 1건');
    assert.ok(result.filesTouched.includes('.sz/contract.json') && result.filesTouched.includes('.sz/log'));
    assert.equal(result.finalMessage, '완료: 파일 2개를 만들었습니다');
  } finally {
    rm(s.root);
  }
});

test('sz 어댑터: 지시서가 /sz:build를 가리키면 build로 걸고, steer는 같은 명령에 어긋난 점을 붙여 다시 건다', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'sz', '/sz:build 로 계약대로 구현하라')) as CliWorkerHandle;
    await until(() => handle.sessionId !== null && handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    await handle.steer('결제 화면은 범위 밖이다');
    await handle.waitDone();
    const calls = argvLog(s.log);
    assert.equal(calls[0]?.[1], '/sz:build /sz:build 로 계약대로 구현하라');
    assert.equal(calls[1]?.[1], '/sz:build 이전 실행에서 어긋난 점: 결제 화면은 범위 밖이다\n\n[walter g-test r0001-m1-work]');
    assert.deepEqual(calls[1]?.slice(-2), ['--resume', 'sess-fake-001']);
  } finally {
    rm(s.root);
  }
});

test('sz 어댑터: stop 뒤에도 .sz/ 파일은 그대로 남는다(지우지도 되돌리지도 않는다)', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'sz')) as CliWorkerHandle;
    await until(() => fs.existsSync(path.join(s.repo, '.sz', 'contract.json')) && handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    await handle.stop('abort');
    const result = await handle.waitDone();
    assert.equal(result.aborted, true);
    assert.equal(fs.readFileSync(path.join(s.repo, '.sz', 'log'), 'utf8'), 'dive: 화면 1 분석\ndive: 유저 플로우 정리\nbuild: 계약 작성\n');
    assert.equal(fs.readFileSync(path.join(s.repo, '.sz', 'contract.json'), 'utf8'), '{"screens":1}\n');
    assert.equal(sh(s.repo, 'git', ['log', '--oneline']).split('\n').length, 1);
    assert.throws(() => process.kill(handle.pid as number, 0));
  } finally {
    rm(s.root);
  }
});

test('.sz 관찰자: 시작 전에 있던 파일은 기준선이고, 그 뒤에 붙은 줄만 센다', () => {
  const root = tmpDir();
  try {
    fs.mkdirSync(path.join(root, '.sz', 'screens'), { recursive: true });
    fs.writeFileSync(path.join(root, '.sz', 'log'), '예전 줄\n');
    fs.writeFileSync(path.join(root, '.sz', 'screens', 'home.json'), '{}');
    const observe = szObserver(root);
    assert.deepEqual(observe(), { texts: [], newLines: 0 });
    fs.appendFileSync(path.join(root, '.sz', 'log'), '새 줄 1\n새 줄 2\n');
    fs.writeFileSync(path.join(root, '.sz', 'screens', 'home.json'), '{"v":2}');
    const seen = observe();
    assert.deepEqual(seen.texts.filter((t) => t.startsWith('[.sz/log]')), ['[.sz/log] 새 줄 1', '[.sz/log] 새 줄 2']);
    assert.equal(seen.newLines, 3);
    assert.deepEqual(observe(), { texts: [], newLines: 0 });
    assert.deepEqual(szObserver(path.join(root, 'no-such-dir'))(), { texts: [], newLines: 0 });
  } finally {
    rm(root);
  }
});
