import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMarker } from '../adapters/cliworker.js';
import { renderWorkerEvent } from '../adapters/types.js';
import { BUTLERS, consult, ownerWordsForWorker } from '../butlers/index.js';
import type { ButlerContext, ButlerDef, EvidenceFacts, RunObservation, WorkerStatus } from '../butlers/index.js';
import { eventDigest, butlerTag, renderBriefMd, renderPlanMd, renderQuestionCard, renderReport, renderRetroMd, tag } from '../report.js';
import type { ButlerRunner } from '../runners/types.js';
import { ButlerTransportError } from '../runners/types.js';
import type { Store } from '../store.js';
import type {
  ButlerReport, Effect, GoalState, Milestone, ProfileAddition, WalterEvent, WorkerAdapter, WorkerHandle,
  WorkerId, WorkerOrder, WorkerResult,
} from '../types.js';
import {
  branchCommitCount, commitsSince, diffStat, filesChangedSince, headCommit, isRepoRoot, listRepoFiles, repoSnapshot,
} from '../util/diff.js';
import { atomicWrite, ensureDir, readJson, readText } from '../util/fsx.js';
import { inlineFile, isEnvFile, latestErrorRepeat, maskSecrets, tailClip } from '../util/inline.js';
import type { Clock } from '../util/time.js';
import { hhmm } from '../util/time.js';

export interface EngineDeps {
  store: Store;
  runner: ButlerRunner;
  adapterFor(id: WorkerId): WorkerAdapter;
  clock: Clock;
  out(line: string): void;
  butlerTimeoutMs: number;
  workerArgs?(id: WorkerId): string[];   // 수행원 실행 플래그(집사에게 사실로 알려 준다)
}

const REASON_LABEL: Record<WorkerOrder['reason'], string> = { work: '착수', rework: '재작업', fix: '수정', retry: '재시도' };
const CHECK_LIKE = /\b(tests?|pass(ed|ing)?|fail(ed|ures?)?|ok|error|assert|✓|✔|✗|✘)\b|통과|실패|검증|확인/i;
const TRANSPORT_RETRIES = 2;

/** 이벤트 하나를 한 줄로: 첫 줄만 보이고, 뒤에 줄이 더 있으면 몇 줄인지 적는다. */
function headline(text: string): string {
  const [first = '', ...rest] = text.split('\n');
  const clipped = first.length > 300 ? `${first.slice(0, 300)}…` : first;
  return rest.length > 0 ? `${clipped} …(+${rest.length}줄)` : clipped;
}

/** 수행원에게 그대로 넘기는 지시서. 계획의 order에 완료 조건·고칠 것·금지 사항·작업 규칙을 붙인다. */
export function composeOrder(state: GoalState, milestone: Milestone, reason: WorkerOrder['reason'], runId: string, store: Store): WorkerOrder {
  const brief = state.brief;
  const sameMilestone = state.gate?.milestoneId === milestone.id;
  const fixes: string[] = [];
  if (state.gate?.verdict === 'REJECT' && sameMilestone) {
    fixes.push(`문지기 반려 사유:\n${state.gate.missing.map((m) => `- ${m}`).join('\n')}`);
    if (state.gate.reworkOrder) fixes.push(`재작업 지시:\n${state.gate.reworkOrder}`);
  }
  if (state.ruling?.ruling === 'ORDER_FIX') fixes.push(`중재 지시:\n${state.ruling.changes.map((c) => `- ${c}`).join('\n')}`);
  if (reason === 'fix' && state.postRedteam) {
    fixes.push(`레드팀 지적:\n${state.postRedteam.findings.map((f) => `- [${f.severity}] ${f.claim} → ${f.fix}`).join('\n')}`);
  }
  const preface: Record<WorkerOrder['reason'], string> = {
    work: '',
    rework: '이전 결과가 문지기에게 반려되었다. 아래 "이번에 고칠 것"부터 처리한다.',
    fix: '마감 직전 검증에서 지적이 나왔다. 아래 "이번에 고칠 것"부터 처리한다.',
    retry: `이전 시도가 중간에 멈췄다${state.monitor?.action === 'ABORT' ? `(${state.monitor.reason})` : ''}. 이미 커밋된 작업은 남아 있다. 같은 방법을 되풀이하지 말고 이어서 끝낸다.`,
  };
  const forbidden = [...(brief?.nonGoals ?? []), ...(brief?.constraints ?? [])];
  const changes = state.plan?.changes ?? [];
  const said = ownerWordsForWorker(state);
  // 수행원은 worktree에서 돈다. 주인이 준 원문을 직접 읽을 수 있게 경로를 준다(.env는 가리키지 않는다)
  const attached = state.attachments.filter((file) => !isEnvFile(file));
  const prompt = [
    `# 지시서 — ${milestone.id} ${milestone.title}`,
    `(목표 ${state.goalId} · 시도 ${state.attempt} · ${REASON_LABEL[reason]})`,
    ...(preface[reason] ? [preface[reason]] : []),
    milestone.order,
    `## 완료 조건\n${milestone.doneWhen.map((d) => `- ${d}`).join('\n')}`,
    ...(changes.length > 0 ? [`## 반드시 반영할 변경 (중재 결정)\n${changes.map((c) => `- ${c}`).join('\n')}`] : []),
    ...(fixes.length > 0 ? [`## 이번에 고칠 것\n${fixes.join('\n\n')}`] : []),
    ...(state.steerMessages.length > 0 ? [`## 이미 받은 지시 (다시 어기지 말 것)\n${state.steerMessages.map((m) => `- ${m}`).join('\n')}`] : []),
    ...(said.length > 0 ? [`## 주인이 직접 한 말 (이 마일스톤에 해당하면 그대로 따른다)\n${said.map((s) => `- ${s}`).join('\n')}`] : []),
    `## 다음은 하지 말 것\n${forbidden.length > 0 ? forbidden.map((f) => `- ${f}`).join('\n') : '- (브리프에 적힌 금지 사항 없음)'}`,
    [
      '## 작업 규칙',
      `- 작업 폴더 ${state.workdir} 밖의 파일을 고치지 않는다.`,
      '- git 기록을 파괴하지 않는다: reset --hard, clean -fd, push --force, 브랜치 삭제 금지.',
      '- 외부로 보내거나(메시지·메일·push), 배포하거나, 결제하지 않는다. 필요해 보이면 하지 말고 최종 보고에 "주인이 직접 할 일"로 적는다.',
      '- 비밀값(.env, 토큰, 키)을 출력하거나 커밋하지 않는다.',
      '- 테스트를 지우거나 건너뛰게 고쳐서 통과시키지 않는다.',
      '- 변경은 작업 폴더에서 커밋으로 남긴다.',
      `- ${milestone.maxMinutes}분 안에 끝내지 못하면 멈추고, 어디까지 했고 무엇이 막혔는지 보고한다.`,
      '- 완료 조건의 검증 명령은 직접 실행한다. 문지기는 네가 쓴 글이 아니라 실제로 실행된 명령과 그 출력을 근거로 판정한다(실행하지 않고 보고에만 적은 결과는 인정되지 않는다).',
      '- 문지기는 파일을 열어 볼 수 없다. 파일의 내용으로 확인할 완료 조건은 그 부분을 `cat`·`grep`으로 출력해 로그에 남긴다.',
      ...(reason === 'work' ? [] : ['- 코드를 고쳤으면 끝내기 전에 완료 조건의 검증 명령을 전부 다시 실행한다(문지기는 고친 뒤의 출력만 인정한다). 고치지 않았으면 이미 확인된 것을 다시 돌릴 필요는 없다.']),
      '- 끝나면 최종 보고에 "무엇을 했나 / 실행한 검증 명령 / 남은 것"을 적는다.',
    ].join('\n'),
    [
      `참고 파일: 브리프 ${store.goalFile(state.goalId, 'brief.md')} · 계획 ${store.goalFile(state.goalId, 'plan.md')}`,
      ...(attached.length > 0 ? [`첨부(주인이 요청과 함께 준 원문): ${attached.join(' · ')} — 세부는 여기서 확인하고, 범위는 이 지시서를 따른다.`] : []),
    ].join('\n'),
  ].join('\n\n');
  return {
    goalId: state.goalId, milestoneId: milestone.id, attempt: state.attempt, worker: milestone.worker, reason, prompt,
    workdir: state.workdir,
    briefPath: store.goalFile(state.goalId, 'brief.md'),
    planPath: store.goalFile(state.goalId, 'plan.md'),
    extraContextPaths: attached,
    maxMinutes: milestone.maxMinutes,
    steerMessages: [...state.steerMessages],
    runId,
    runDir: store.runDir(state.goalId, runId),
  };
}

/** 효과 실행기. 리듀서가 낸 Effect를 실제 IO로 바꾸고, 그 결과로 생긴 이벤트를 돌려준다. */
export class Effects {
  handle: WorkerHandle | null = null;
  /** dry-run에서 수행원을 띄우려는 순간 여기에 종료 코드를 적고 루프를 끝낸다. */
  halted: number | null = null;
  dryRun = false;

  private probes: WorkerStatus[] | null = null;
  private cursor = 0;
  private lines: string[] = [];
  private outputs: string[] = [];   // 도구가 낸 출력만(수행원이 쓴 글도, 수행원이 넣은 명령 문구도 뺀다). 문지기 검증기가 인용을 여기에 대조한다
  private lastDecision: { at: number; purpose: string; text: string } | null = null;   // 이 실행에서 내린 직전 관제 판정
  private commits = 0;
  private files = 0;
  private monitorMark = 0;
  private commitsAtMonitor = 0;
  private lastPrinted = '';
  private lastErrorRepeats = 0;
  private lastEventAt = 0;          // 수행원 이벤트를 마지막으로 본 시각(엔진 시계). 침묵이 얼마나 됐는지 관제에게 알려 준다
  private profileAdded: ProfileAddition[] = [];

  constructor(private readonly deps: EngineDeps) {}

  now(): string {
    return this.deps.clock.now().toISOString();
  }

  async workers(state: GoalState): Promise<WorkerStatus[]> {
    if (!this.probes) {
      this.probes = [];
      for (const id of state.workers) this.probes.push({ id, probe: await this.deps.adapterFor(id).probe(), args: this.deps.workerArgs?.(id) ?? [] });
    }
    return this.probes;
  }

  async run(effect: Effect, state: GoalState): Promise<WalterEvent[]> {
    switch (effect.kind) {
      case 'invokeButler': return this.invokeButler(effect, state);
      case 'askOwner': {
        this.deps.store.writeQuestion(state.goalId, effect.question);
        this.deps.out(renderQuestionCard(effect.question));
        return [];
      }
      case 'startWorker': return this.startWorker(effect, state);
      case 'steerWorker': return this.guard(state, async () => {
        await this.handle?.steer(effect.message);
        this.deps.out(`${tag(state.currentRun?.milestoneId ?? 'steer')}지시 전달: ${effect.message}`);
      });
      case 'stopWorker': return this.guard(state, async () => {
        const handle = this.handle;
        if (!handle) return;
        await handle.stop(effect.reason);
        this.absorb(handle);
        this.saveTranscript(state.goalId, handle.runId);
        this.deps.out(`${tag('stop')}수행원 중단 (${effect.reason}) · ${handle.runId}`);
      });
      case 'writeReport': {
        const lines = this.deps.store.readEvents(state.goalId).lines;
        const commitCount = state.branch ? branchCommitCount(state.repoPath, state.branch) : null;
        this.deps.store.writeGoalFile(state.goalId, 'REPORT.md', renderReport(state, lines, effect.scope, commitCount));
        return [];
      }
      case 'updateProfile': {
        this.profileAdded = this.deps.store.applyProfileAdditions(effect.additions);
        this.deps.store.writeGoalFile(state.goalId, 'retro.md', renderRetroMd(state, this.profileAdded));
        const skipped = effect.additions.length - this.profileAdded.length;
        this.deps.out(`${butlerTag('retro')}프로파일 ${this.profileAdded.length}줄 추가${this.profileAdded.length > 0 ? ` (${this.profileAdded.map((a) => a.text).join(' / ')})` : ''}${skipped > 0 ? ` · 이미 있는 ${skipped}줄은 건너뜀` : ''} · 교훈 ${state.retro?.lessons.length ?? 0}개`);
        return [];
      }
      case 'finish': {
        const elapsed = hhmm(this.deps.clock.now().getTime() - Date.parse(state.startedAt));
        if (effect.code === 0) this.deps.out(`${tag('done')}${elapsed} · ${state.reportPath}`);
        else if (effect.code === 4 && state.phase === 'BLOCKED') this.deps.out(`${tag('blocked')}${state.blockedReason ?? ''} · ${state.reportPath}`);
        return [];
      }
    }
  }

  /** 수행원 관련 효과가 던진 예외는 조용히 삼키지 않고 WORKER_ERROR 이벤트로 바꾼다. */
  private async guard(state: GoalState, action: () => Promise<void>): Promise<WalterEvent[]> {
    try {
      await action();
      return [];
    } catch (err) {
      if (state.phase !== 'RUNNING') {
        this.deps.out(`${tag('warn')}수행원 정리 중 오류: ${(err as Error).message}`);
        return [];
      }
      return [{ type: 'WORKER_ERROR', at: this.now(), worker: state.currentRun?.worker ?? 'mock', detail: (err as Error).message }];
    }
  }

  // ── 집사 호출 ──

  private async context(effect: Extract<Effect, { kind: 'invokeButler' }>, state: GoalState): Promise<ButlerContext> {
    const { store } = this.deps;
    return {
      purpose: effect.purpose,
      state,
      profile: maskSecrets(store.readProfile()),
      recentRetros: effect.role === 'intent' ? store.recentRetros(state.goalId, 3).map(maskSecrets) : [],
      workers: await this.workers(state),
      repo: repoSnapshot(state.repoPath),
      attachments: effect.role === 'intent' ? state.attachments.map((file) => this.attachment(state, file)) : [],
      observation: effect.role === 'monitor' ? this.observation(state) : null,
      facts: state.lastRun && state.lastResult ? this.facts(state, state.lastRun.runId, state.lastResult) : null,
      digest: effect.role === 'retro' ? eventDigest(store.readEvents(state.goalId).lines) : [],
      files: ['intent', 'strategy', 'redteam'].includes(effect.role) ? listRepoFiles(fs.existsSync(state.workdir) ? state.workdir : state.repoPath) : '',
    };
  }

  private attachment(state: GoalState, file: string): string {
    const full = path.resolve(state.repoPath, file);
    try {
      return inlineFile(file, fs.readFileSync(full, 'utf8'));
    } catch (err) {
      return `### ${file}\n[읽을 수 없음: ${(err as Error).message}]`;
    }
  }

  private async invokeButler(effect: Extract<Effect, { kind: 'invokeButler' }>, state: GoalState): Promise<WalterEvent[]> {
    const def = BUTLERS[effect.role] as unknown as ButlerDef<unknown>;
    const label = butlerTag(effect.role);
    for (let attempt = 0; ; attempt++) {
      try {
        const ctx = await this.context(effect, state);
        const consulted = await consult(this.deps.runner, def, ctx, this.deps.butlerTimeoutMs);
        const report = def.enforce ? def.enforce(consulted.report, ctx) : consulted.report;
        const payload = { role: effect.role, report } as ButlerReport;
        if (payload.role === 'intent') this.deps.store.writeGoalFile(state.goalId, 'brief.md', renderBriefMd(payload.report));
        if (payload.role === 'strategy') this.deps.store.writeGoalFile(state.goalId, 'plan.md', renderPlanMd(payload.report));
        if (payload.role === 'monitor') {
          this.monitorMark = this.lines.length;
          this.commitsAtMonitor = this.commits;
          this.lastDecision = { at: this.deps.clock.now().getTime(), purpose: effect.purpose, text: `${payload.report.action} — ${payload.report.reason}` };
        }
        // 7번 집사의 한 줄은 프로파일에 실제로 몇 줄이 들어갔는지 안 뒤(updateProfile)에 낸다
        if (payload.role !== 'retro') this.deps.out(`${label}${def.summarize(report)}${consulted.repaired ? ' (출력 1회 복구)' : ''}`);
        return [{ type: 'BUTLER_REPORTED', at: this.now(), purpose: effect.purpose, payload }];
      } catch (err) {
        const error = err as Error;
        if (error instanceof ButlerTransportError && attempt < TRANSPORT_RETRIES) {
          this.deps.out(`${label}전송 오류, 다시 부릅니다 (${attempt + 1}/${TRANSPORT_RETRIES}): ${error.message}`);
          continue;
        }
        this.deps.out(`${label}실패: ${error.message}`);
        return [{ type: 'BUTLER_FAILED', at: this.now(), role: effect.role, purpose: effect.purpose, error: error.message }];
      }
    }
  }

  // ── 수행원 ──

  private async startWorker(effect: Extract<Effect, { kind: 'startWorker' }>, state: GoalState): Promise<WalterEvent[]> {
    const milestone = state.plan?.milestones.find((m) => m.id === effect.milestoneId);
    const runId = state.currentRun?.runId ?? effect.runId;
    if (!milestone || !runId) throw new Error(`startWorker: 마일스톤 ${effect.milestoneId} 또는 실행 id가 상태에 없습니다`);
    if (this.dryRun) {
      this.dryRunSummary(state, milestone);
      this.halted = 0;
      return [];
    }
    const fail = (detail: string): WalterEvent[] => [{ type: 'WORKER_ERROR', at: this.now(), worker: milestone.worker, detail }];
    try {
      if (this.handle) await this.handle.stop('abort');
      const adapter = this.deps.adapterFor(milestone.worker);
      const probe = await adapter.probe();
      if (!probe.available) return fail(probe.detail);
      const order = composeOrder(state, milestone, effect.reason, runId, this.deps.store);
      ensureDir(order.runDir);
      atomicWrite(path.join(order.runDir, 'order.md'), `${order.prompt}\n`);
      atomicWrite(path.join(order.runDir, 'base.txt'), `${isRepoRoot(state.workdir) ? headCommit(state.workdir) ?? '' : ''}\n`);
      if (state.plan) this.deps.store.writeGoalFile(state.goalId, 'plan.md', renderPlanMd(state.plan));
      this.handle = await adapter.start(order);
      this.cursor = 0;
      this.lines = [];
      this.outputs = [];
      this.lastDecision = null;
      this.lastEventAt = this.deps.clock.now().getTime();
      this.commits = 0;
      this.files = 0;
      this.monitorMark = 0;
      this.commitsAtMonitor = 0;
      this.lastPrinted = '';
      this.deps.out(`${tag(milestone.id)}${REASON_LABEL[effect.reason]} · 수행원 ${milestone.worker} · 시도 ${state.attempt} · ${runId}`);
      return [{ type: 'WORKER_STARTED', at: this.now(), runId }];
    } catch (err) {
      return fail((err as Error).message);
    }
  }

  /** dry-run: 수행원을 띄우는 대신, 지금까지 집사들이 정한 것을 보여 주고 멈춘다. */
  private dryRunSummary(state: GoalState, next: Milestone): void {
    const out = (line: string): void => this.deps.out(`${tag('dry-run')}${line}`);
    const brief = state.brief;
    out(`브리프 — ${brief?.goal ?? state.request}`);
    for (const c of brief?.doneCriteria ?? []) out(`  ${c.id} ${c.statement} (확인: ${c.howToCheck})`);
    for (const assumption of brief?.assumptions ?? []) out(`  가정: ${assumption}`);
    out('계획');
    for (const m of state.plan?.milestones ?? []) out(`  ${m.id} ${m.title} → ${m.worker} (상한 ${m.maxMinutes}분) · 완료 조건 ${m.doneWhen.length}개`);
    for (const change of state.plan?.changes ?? []) out(`  중재로 덧붙은 지시: ${change}`);
    // 중재 판정은 착수하면서 상태에서 비워지므로 이벤트 로그에서 찾는다
    const rulings = this.deps.store.readEvents(state.goalId).lines
      .map((line) => line.event)
      .flatMap((event) => (event.type === 'BUTLER_REPORTED' && event.payload.role === 'arbiter' ? [event.payload.report.ruling] : []));
    out(`착수 전 검증 — 레드팀 ${state.preRedteam?.verdict ?? 'unknown'}${rulings.length > 0 ? ` → 중재 ${rulings.join(' → ')}` : ''}`);
    out('부르지 않은 집사: 3 monitor · 6 gate · 7 retro (수행원이 돌아야 일합니다)');
    out(`여기서 멈춥니다. 수행원을 띄우지 않았습니다. 다음에 할 일이었던 것: ${next.id} "${next.title}" → ${next.worker}`);
    out(`자세히: ${this.deps.store.goalFile(state.goalId, 'brief.md')} · ${this.deps.store.goalFile(state.goalId, 'plan.md')}`);
  }

  /** 수행원의 새 이벤트를 읽어 집계한다. WORKER_PROGRESS 이벤트의 재료. */
  absorb(handle: WorkerHandle, state?: GoalState): { newCommits: number; filesTouched: number; newLines: number; errorSignature: string | null; errorRepeats: number } {
    const fresh = handle.events(this.cursor);
    this.cursor += fresh.length;
    let commits = this.commits;
    let files = this.files;
    let newLines = 0;
    for (const event of fresh) {
      if (event.kind === 'progress') {
        commits = event.commits;
        files = event.filesTouched;
      } else {
        newLines += 1;
        const line = renderWorkerEvent(event);
        if ((event.kind === 'text' || event.kind === 'error') && event.from === 'tool') this.outputs.push(line);
        // 진행 표식은 진전으로는 세되 로그에는 쌓지 않는다: 표식이 이어지는 동안 같은 표식은 한 줄, 도구 실행 중 신호는 마지막 것만 남긴다
        const last = this.lines.at(-1);
        if (isMarker(line) && this.trailingMarkers().includes(line)) continue;
        if (line.startsWith('[running] ') && last?.startsWith('[running] ')) this.lines[this.lines.length - 1] = line;
        else this.lines.push(line);
      }
    }
    if (newLines > 0) this.lastEventAt = this.deps.clock.now().getTime();
    const newCommits = Math.max(0, commits - this.commits);
    this.commits = commits;
    this.files = files;
    const repeat = latestErrorRepeat(this.lines);
    this.lastErrorRepeats = repeat.repeats;
    if (state?.currentRun) {
      const line = `commits ${commits} · files ${files}`;
      if (line !== this.lastPrinted) {
        this.lastPrinted = line;
        const elapsed = this.deps.clock.now().getTime() - Date.parse(state.runStartedAt ?? state.updatedAt);
        this.deps.out(`${tag(state.currentRun.milestoneId)}RUNNING ${hhmm(elapsed)} · ${line}`);
      }
    }
    return { newCommits, filesTouched: files, newLines, errorSignature: repeat.signature, errorRepeats: repeat.repeats };
  }

  /** 로그 끝에 이어져 있는 진행 표식들(생각과 쓰기가 번갈아 와도 한 덩어리로 본다). */
  private trailingMarkers(): string[] {
    const tail: string[] = [];
    for (let i = this.lines.length - 1; i >= 0 && isMarker(this.lines[i] as string); i--) tail.push(this.lines[i] as string);
    return tail;
  }

  /** 실행 로그 전문(transcript.log)과, 그중 도구가 낸 출력만 모은 것(tool-output.log)을 남긴다. */
  saveTranscript(goalId: string, runId: string): void {
    const runDir = this.deps.store.runDir(goalId, runId);
    atomicWrite(path.join(runDir, 'transcript.log'), `${maskSecrets(this.lines.join('\n'))}\n`);
    atomicWrite(path.join(runDir, 'tool-output.log'), `${maskSecrets(this.outputs.join('\n'))}\n`);
  }

  private observation(state: GoalState): RunObservation {
    const started = Date.parse(state.runStartedAt ?? state.updatedAt);
    const now = this.deps.clock.now().getTime();
    return {
      milestoneId: state.currentRun?.milestoneId ?? '',
      elapsedMinutes: Math.round((now - started) / 60000),
      newCommits: Math.max(0, this.commits - this.commitsAtMonitor),
      filesTouched: this.files,
      errorRepeats: this.lastErrorRepeats,
      stallCount: state.stallCount,
      lines: tailClip(this.lines.slice(this.monitorMark).join('\n')),
      // 관제 표시와 무관하게: 수행원이 마지막으로 무엇을 하고 있었는지, 그 뒤로 얼마나 조용했는지.
      // 이벤트 단위로 첫 줄만 보여 준다(여러 줄짜리 명령의 꼬리만 남으면 [tool] 표시가 사라져 실행 중인 호출을 알아볼 수 없다)
      lastEvents: maskSecrets(this.lines.slice(-3).map(headline).join('\n')),
      silentSeconds: Math.max(0, Math.round((now - (this.lastEventAt || started)) / 1000)),
      // 이 실행에서 내린 판정만: 죽인 실행이나 앞선 시도의 판정을 "이미 기다렸다"는 근거로 넘기지 않는다
      lastDecision: this.lastDecision
        ? `${this.lastDecision.purpose === 'stall' ? '정체 호출' : '정기 관제'} · 약 ${Math.max(0, Math.round((now - this.lastDecision.at) / 1000))}초 전: ${this.lastDecision.text}`
        : '',
      streamsWriting: state.currentRun ? (this.deps.workerArgs?.(state.currentRun.worker) ?? []).includes('--include-partial-messages') : false,
    };
  }

  /**
   * 이 마일스톤이 시작될 때의 HEAD. 중단·재시도·재작업으로 실행이 여러 번이어도
   * 문지기는 "마일스톤 전체"의 커밋과 변경 파일을 봐야 한다.
   */
  private milestoneBase(goalId: string, runId: string, milestoneId: string): string | null {
    const runs = path.join(this.deps.store.goalDir(goalId), 'runs');
    const seqOf = (name: string): number => Number.parseInt(name.slice(1), 10);
    const names = fs.existsSync(runs) ? fs.readdirSync(runs).sort((a, b) => seqOf(a) - seqOf(b)) : [];
    const read = (name: string): string | null => (readText(path.join(runs, name, 'base.txt')) ?? '').trim() || null;
    for (let i = names.indexOf(runId); i >= 0; i--) {
      const name = names[i] as string;
      if (name.endsWith(`-${milestoneId}-work`)) return read(name);
    }
    return read(runId);
  }

  /**
   * 문지기 검증기가 인용을 대조할 도구 출력. 이번 실행의 것에 더해, 이 마일스톤의 앞선 실행 중
   * "그 뒤로 코드가 바뀌지 않은" 실행의 출력을 함께 싣는다(마지막으로 코드를 바꾼 실행까지 거슬러 올라간다).
   * 반려된 한 가지만 확인하고 끝난 재작업 때문에, 이미 출력으로 확인된 다른 기준을 다시 증명시키지 않기 위해서다.
   * 코드가 바뀐 뒤라면 그 앞의 출력은 낡았으므로 싣지 않는다. git으로 변화를 잴 수 없는 폴더에서는 이번 실행 것만 쓴다.
   */
  private outputsStillValid(goalId: string, runId: string, milestoneId: string, result: WorkerResult, isGit: boolean): { text: string; carried: number } {
    const runs = path.join(this.deps.store.goalDir(goalId), 'runs');
    const output = (name: string): string => readText(path.join(runs, name, 'tool-output.log')) ?? '';
    const changed = (r: Pick<WorkerResult, 'commits' | 'filesTouched'> | null): boolean => !r || r.commits.length > 0 || r.filesTouched.length > 0;
    const parts = [output(runId)];
    if (isGit && !changed(result)) {
      const seqOf = (name: string): number => Number.parseInt(name.slice(1), 10);
      const names = fs.existsSync(runs) ? fs.readdirSync(runs).sort((a, b) => seqOf(a) - seqOf(b)) : [];
      for (let i = names.indexOf(runId) - 1; i >= 0; i--) {
        const name = names[i] as string;
        if (name.replace(/^r\d+-/, '').replace(/-(work|rework|fix|retry)$/, '') !== milestoneId) break;
        parts.unshift(output(name));
        if (changed(readJson<WorkerResult>(path.join(runs, name, 'result.json')))) break;   // 이 실행이 코드를 바꿨다: 그 앞의 출력은 낡았다
      }
    }
    return { text: parts.filter((part) => part.trim() !== '').join('\n'), carried: parts.length - 1 };
  }

  /** 방금 끝난 실행의 사실. 파일에서 읽으므로 엔진을 다시 띄운 뒤에도 같다. */
  facts(state: GoalState, runId: string, result: WorkerResult): EvidenceFacts {
    const runDir = this.deps.store.runDir(state.goalId, runId);
    const transcript = readText(path.join(runDir, 'transcript.log')) ?? readText(result.logPath) ?? '';
    const logText = transcript.length > 512 * 1024 ? transcript.slice(-512 * 1024) : transcript;
    const isGit = isRepoRoot(state.workdir);
    const base = isGit ? this.milestoneBase(state.goalId, runId, state.lastRun?.milestoneId ?? '') : null;
    // 수행원이 쓴 글("테스트가 통과했습니다")이 검증 결과처럼 보이지 않게, 도구가 낸 출력에서만 뽑는다
    const valid = this.outputsStillValid(state.goalId, runId, state.lastRun?.milestoneId ?? '', result, isGit);
    const toolOutput = valid.text.length > 512 * 1024 ? valid.text.slice(-512 * 1024) : valid.text;
    const checks = toolOutput.split('\n').filter((line) => CHECK_LIKE.test(line)).slice(-40).join('\n');
    const commits = isGit ? commitsSince(state.workdir, base) : result.commits;
    const files = isGit ? [...new Set([...filesChangedSince(state.workdir, base), ...result.filesTouched])].sort() : result.filesTouched;
    return {
      runId, exitCode: result.exitCode, aborted: result.aborted, durationMs: result.durationMs,
      commits, filesTouched: files,
      finalMessage: maskSecrets(result.finalMessage),
      logText,
      toolOutput,
      runChange: { commits: result.commits.length, files: result.filesTouched.length, known: isGit },
      carriedRuns: valid.carried,
      logTail: tailClip(logText),
      checks: tailClip(checks, 40),
      diffStat: isGit ? tailClip(diffStat(state.workdir, base), 60) : '',
    };
  }

  async shutdown(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (handle) await handle.stop('owner').catch(() => undefined);
  }
}
