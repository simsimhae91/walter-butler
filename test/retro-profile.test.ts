import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { main } from '../src/cli.js';
import { UsageError } from '../src/orchestrator.js';
import { PROFILE_SKELETON, Store } from '../src/store.js';
import { START, fx, gitRepo, harness, rm, tmpDir } from './helpers/tmp.js';

const FEEDBACK = '이건 빼줘: 콘솔 로그';
const LINE = '- 콘솔 로그를 남기지 않는다.';

const goalQueues = (goals: number, retro: unknown[]) => ({
  intent: Array.from({ length: goals }, () => fx('brief')),
  strategy: Array.from({ length: goals }, () => fx('plan')),
  redteam: Array.from({ length: goals }, () => [fx('redteam-pre-pass'), fx('redteam-post-pass'), fx('redteam-post-pass')]).flat(),
  gate: Array.from({ length: goals }, () => [fx('gate-pass-m1'), fx('gate-pass-m2')]).flat(),
  retro,
});

const section = (profile: string, heading: string): string[] => {
  const lines = profile.split('\n');
  const start = lines.indexOf(heading);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((line) => line.trim() !== '');
};

test('retro --feedback: 주인 피드백이 프로파일의 ## 금지에 한 줄로 들어가고, 두 번 넣어도 한 줄이다', async () => {
  const h = harness(goalQueues(2, [fx('retro'), fx('retro-feedback'), fx('retro-feedback'), fx('retro')]));
  try {
    const first = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(first.code, 0);
    const profilePath = first.state.profilePath;
    assert.equal(fs.readFileSync(profilePath, 'utf8'), PROFILE_SKELETON, '근거 없는 회고는 프로파일을 건드리지 않는다');

    // 주인이 프로파일을 직접 고쳤다
    const owned = PROFILE_SKELETON
      .replace('## 취향\n', '## 취향\n- 커밋 메시지는 한국어로 쓴다.\n')
      .replace('## 실패 교훈\n- (없음)\n', '## 실패 교훈\n- (없음)\n\n메모: 금요일 오후에는 배포하지 않는다\n');
    fs.writeFileSync(profilePath, owned);

    const once = await h.orch.feedback(FEEDBACK);
    assert.equal(once.code, 0);
    assert.equal(once.state.phase, 'DONE');
    assert.deepEqual(once.state.ownerFeedback, [FEEDBACK]);
    let profile = fs.readFileSync(profilePath, 'utf8');
    assert.deepEqual(section(profile, '## 금지'), [LINE]);
    assert.ok(h.out.some((line) => line.startsWith('[7 retro]') && line.includes('프로파일 1줄 추가 (콘솔 로그를 남기지 않는다.)')));

    // 7번 집사는 피드백 원문과 현재 프로파일 전문을 받았다
    const call = h.runner.callsFor('retro')[1];
    assert.equal(call?.purpose, 'feedback');
    assert.match(call?.userMessage ?? '', /## 주인 피드백 원문\n- 이건 빼줘: 콘솔 로그/);
    assert.match(call?.userMessage ?? '', /- 커밋 메시지는 한국어로 쓴다\./);

    // 같은 피드백을 또 넣어도 줄은 하나
    const twice = await h.orch.feedback(FEEDBACK);
    assert.equal(twice.code, 0);
    profile = fs.readFileSync(profilePath, 'utf8');
    assert.equal(profile.split('\n').filter((line) => line === LINE).length, 1);
    assert.ok(h.out.some((line) => line.includes('프로파일 0줄 추가 · 이미 있는 1줄은 건너뜀')));

    // 주인이 직접 쓴 줄은 그대로 남아 있다
    assert.deepEqual(section(profile, '## 취향'), ['- 커밋 메시지는 한국어로 쓴다.', '- 결과 보고는 결론부터, 근거는 그다음.']);
    assert.deepEqual(section(profile, '## 일하는 방식'), ['- 짧은 지시를 준다. 긴 설명보다 바로 실행 가능한 지시서를 원한다.']);
    assert.deepEqual(section(profile, '## 실패 교훈'), ['- (없음)', '메모: 금요일 오후에는 배포하지 않는다']);
    assert.ok(profile.includes('<!-- walter가 아래 네 절에만 줄을 추가한다.'));

    // 회고 기록과 리포트에도 남는다
    const retroMd = fs.readFileSync(path.join(h.goalDir(once.state), 'retro.md'), 'utf8');
    assert.match(retroMd, /## 주인 피드백\n- 이건 빼줘: 콘솔 로그/);
    const report = fs.readFileSync(once.state.reportPath, 'utf8');
    assert.match(report, /— DONE/);
    assert.match(report, /## 회고\n- 교훈: 검증 명령의 출력을 보고에 남기게 하니 문지기가 한 번에 판정했다/, '피드백 회고가 앞선 회고의 교훈을 지우지 않는다');
    assert.match(report, /프로파일 반영\(## 금지\): 콘솔 로그를 남기지 않는다\./);
    assert.equal(once.state.retro?.profileAdditions.length, 1);
    assert.equal(twice.state.retro?.profileAdditions.length, 1, '같은 제안이 쌓이지 않는다');

    // 다음 목표의 1번 집사 프롬프트에 갱신된 프로파일 전문이 들어 있다
    const second = await h.orch.start('할 일에 마감일을 붙여줘', START);
    assert.equal(second.code, 0);
    const intent = h.runner.callsFor('intent')[1]?.userMessage ?? '';
    assert.ok(intent.includes(profile.trim()), '프로파일 전문이 그대로 인라인된다');
    assert.match(intent, /## 금지\n- 콘솔 로그를 남기지 않는다\./);
    assert.match(intent, /## 최근 목표 회고\n# 회고 — 할 일을 추가·목록·완료 처리하는 Node CLI/);
    assert.match(h.runner.callsFor('strategy')[1]?.userMessage ?? '', /- 콘솔 로그를 남기지 않는다\./);
  } finally {
    h.cleanup();
  }
});

test('프로파일 갱신 규칙: 정규화해 중복을 거르고, 없는 절은 만들고, 기존 줄은 지우거나 고치지 않는다', () => {
  const root = tmpDir();
  try {
    const store = new Store(root);
    store.init();
    const before = store.readProfile();
    const added = store.applyProfileAdditions([
      { section: 'forbidden', text: '콘솔 로그를 남기지 않는다.', evidence: '주인 발언' },
      { section: 'forbidden', text: '-  콘솔 로그를  남기지 않는다', evidence: '표기만 다른 같은 줄' },
      { section: 'taste', text: '결과 보고는 결론부터, 근거는 그다음.', evidence: '이미 있는 줄' },
      { section: 'lessons', text: '완료 조건에는\n찍혀야 할 출력 문구를 적는다', evidence: '반려 2회' },
      { section: 'howOwnerWorks', text: '질문은 한 번에 모아서 받는다', evidence: '주인 발언' },
    ]);
    assert.deepEqual(added.map((a) => [a.section, a.text]), [
      ['forbidden', '콘솔 로그를 남기지 않는다.'],
      ['lessons', '완료 조건에는 찍혀야 할 출력 문구를 적는다'],
      ['howOwnerWorks', '질문은 한 번에 모아서 받는다'],
    ]);
    const after = store.readProfile();
    assert.deepEqual(section(after, '## 금지'), ['- 콘솔 로그를 남기지 않는다.']);
    assert.deepEqual(section(after, '## 실패 교훈'), ['- 완료 조건에는 찍혀야 할 출력 문구를 적는다']);
    assert.deepEqual(section(after, '## 일하는 방식'), ['- 짧은 지시를 준다. 긴 설명보다 바로 실행 가능한 지시서를 원한다.', '- 질문은 한 번에 모아서 받는다']);
    for (const line of before.split('\n').filter((l) => l.trim() !== '' && l.trim() !== '- (없음)')) assert.ok(after.includes(line), `기존 줄이 사라짐: ${line}`);

    // 주인이 절 제목을 지웠어도 추가는 된다(절을 다시 만든다)
    fs.writeFileSync(store.profilePath, '# 주인 프로파일\n\n## 취향\n- 표는 짧게.\n');
    store.applyProfileAdditions([{ section: 'forbidden', text: '이모지를 쓰지 않는다', evidence: '주인 발언' }]);
    assert.equal(store.readProfile(), '# 주인 프로파일\n\n## 취향\n- 표는 짧게.\n\n## 금지\n- 이모지를 쓰지 않는다\n');
    assert.deepEqual(store.applyProfileAdditions([]), []);
  } finally {
    rm(root);
  }
});

test('피드백은 끝난 목표에만 붙일 수 있다', async () => {
  const h = harness({ intent: [fx('brief-question')] });
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(asked.code, 3);
    await assert.rejects(() => h.orch.feedback(FEEDBACK), (err: unknown) => err instanceof UsageError && /끝난 목표에만/.test(err.message));
    await assert.rejects(() => h.orch.feedback('   '), UsageError);
  } finally {
    h.cleanup();
  }
});

test('CLI: run → retro --feedback이 프로세스를 넘어 이어지고, 인자 없는 retro는 지난 회고를 보여 준다', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(`ERR ${line}`), env: { PATH: process.env.PATH ?? '' }, cwd: repo };
    assert.equal(await main(['run', '간단한 할 일 앱 CLI를 만들어줘', '--worker', 'mock'], io), 0, out.join('\n'));
    out.length = 0;
    assert.equal(await main(['retro', '--feedback', FEEDBACK], io), 0, out.join('\n'));
    const profile = fs.readFileSync(path.join(repo, '.walter', 'owner-profile.md'), 'utf8');
    assert.deepEqual(section(profile, '## 금지'), [LINE]);
    assert.equal(await main(['retro', '--feedback', FEEDBACK], io), 0);
    assert.equal(fs.readFileSync(path.join(repo, '.walter', 'owner-profile.md'), 'utf8'), profile);
    out.length = 0;
    assert.equal(await main(['retro'], io), 0);
    assert.match(out.join('\n'), /# 회고 — [\s\S]*## 주인 피드백\n- 이건 빼줘: 콘솔 로그\n- 이건 빼줘: 콘솔 로그/);
    assert.equal(await main(['status'], io), 0);
  } finally {
    rm(root);
  }
});

test('피드백 회고가 실패하면: 코드 4로 알리되, 끝난 목표와 그 보고서는 그대로 둔다', async () => {
  const h = harness(goalQueues(1, [fx('retro')])); // 피드백용 응답이 없어 7번 집사 호출이 실패한다
  try {
    const done = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    const report = fs.readFileSync(done.state.reportPath, 'utf8');
    const profile = fs.readFileSync(done.state.profilePath, 'utf8');
    const failed = await h.orch.feedback(FEEDBACK);
    assert.equal(failed.code, 4);
    assert.equal(failed.state.phase, 'DONE');
    assert.equal(fs.readFileSync(done.state.reportPath, 'utf8'), report, '완료 보고서를 BLOCKED 보고서로 덮어쓰지 않는다');
    assert.equal(fs.readFileSync(done.state.profilePath, 'utf8'), profile);
    assert.ok(h.out.some((line) => line.includes('피드백을 반영하지 못했습니다')));
  } finally {
    h.cleanup();
  }
});
