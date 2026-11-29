import type {
  ButlerId, DelegationPlan, EventLine, GoalState, OwnerQuestion, ProfileAddition, TaskBrief,
} from './types.js';
import { SECTION_HEADINGS } from './store.js';
import { hhmm } from './util/time.js';

// 주인이 읽는 글은 여기서만 만든다: 결론 먼저, 근거는 그다음, 주인이 정할 것은 맨 끝에.

const SEAT: Record<ButlerId, number> = { intent: 1, strategy: 2, monitor: 3, redteam: 4, arbiter: 5, gate: 6, retro: 7 };

export function tag(label: string): string {
  return `[${label}]`.padEnd(13);
}

export function butlerTag(role: ButlerId): string {
  return tag(`${SEAT[role]} ${role}`);
}

/** §12.2 질문 카드. */
export function renderQuestionCard(question: OwnerQuestion): string {
  const head = `── 주인님 결정이 필요합니다 (${question.id}) `;
  const lines = [
    head + '─'.repeat(Math.max(4, 62 - head.length)),
    `무엇: ${question.question}`,
    `왜:   ${question.why}`,
    `근거: ${question.evidence.length > 0 ? question.evidence.join(' / ') : '없음'}`,
    '선택지',
    ...question.options.map((o) => `  ${o.id}) ${o.label} — ${o.consequence}${o.id === question.defaultOptionId ? ' (권장)' : ''}`),
    `다음: walter approve ${question.id} --choose ${question.defaultOptionId ?? question.options[0]?.id ?? '1'}`,
  ];
  return lines.join('\n');
}

export function renderBriefMd(brief: TaskBrief): string {
  return [
    `# 브리프 — ${brief.goal}`,
    brief.ownerFacingSummary,
    `## 완료 기준\n${brief.doneCriteria.map((c) => `- **${c.id}** ${c.statement}\n  - 확인: ${c.howToCheck}`).join('\n')}`,
    `## 하지 않는 것\n${list(brief.nonGoals)}`,
    `## 제약\n${list(brief.constraints)}`,
    `## 가정 (확인 없이 정한 것)\n${list(brief.assumptions)}`,
    `## 열린 질문\n${list(brief.openQuestions.map((q) => q.question))}`,
    `작업 폴더: ${brief.workdir}`,
  ].join('\n\n') + '\n';
}

export function renderPlanMd(plan: DelegationPlan): string {
  return [
    '# 계획',
    ...plan.milestones.map((m) => [
      `## ${m.id} ${m.title}`,
      `- 수행원: ${m.worker} · 상한 ${m.maxMinutes}분${m.parallelGroup ? ` · 병렬 후보 ${m.parallelGroup}(이번에는 직렬 실행)` : ''}`,
      `- 완료 조건:\n${m.doneWhen.map((d, i) => `  - ${m.id}.d${i + 1} ${d}`).join('\n')}`,
      `### 지시서\n${m.order}`,
    ].join('\n')),
    `## 메모\n${plan.notes || '없음'}`,
    `## 제외한 수행원\n${list(plan.rejectedWorkers.map((r) => `${r.worker}: ${r.reason}`))}`,
    ...(plan.changes && plan.changes.length > 0 ? [`## 중재로 덧붙은 지시\n${list(plan.changes)}`] : []),
  ].join('\n\n') + '\n';
}

function list(items: string[]): string {
  return items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : '- 없음';
}

/** 이벤트 로그에서 집사들이 내린 결정만 추린다. 리포트와 7번 집사가 같이 본다. */
export function eventDigest(lines: EventLine[]): string[] {
  const out: string[] = [];
  let lastRedteam = '';
  for (const { seq, event } of lines) {
    if (event.type === 'BUTLER_REPORTED') {
      const { payload } = event;
      if (payload.role === 'redteam') {
        lastRedteam = `${payload.report.target} ${payload.report.verdict}`;
        if (payload.report.verdict !== 'PASS') {
          out.push(`레드팀: ${lastRedteam} — ${payload.report.findings.map((f) => `${f.id} ${f.claim}`).join('; ')} (seq ${seq})`);
        }
      } else if (payload.role === 'monitor' && payload.report.action !== 'KEEP') {
        out.push(`관제: ${payload.report.action} — ${payload.report.reason} (seq ${seq})`);
      } else if (payload.role === 'arbiter') {
        const forced = payload.report.enforced ? ` [엔진 강제: ${payload.report.enforced.join('; ')}]` : '';
        out.push(`중재: ${lastRedteam || '충돌'} → ${payload.report.ruling} (근거: ${payload.report.basis})${forced} (seq ${seq})`);
      } else if (payload.role === 'gate' && payload.report.verdict === 'REJECT') {
        const forced = payload.report.enforced ? ' [엔진 강제]' : '';
        out.push(`반려: ${payload.report.milestoneId} — ${payload.report.missing.join('; ') || '사유 미기재'}${forced} (seq ${seq})`);
      }
    } else if (event.type === 'BUTLER_FAILED') {
      out.push(`집사 실패: ${event.role}(${event.purpose}) — ${event.error} (seq ${seq})`);
    } else if (event.type === 'WORKER_ERROR') {
      out.push(`수행원 실행 불가: ${event.worker} — ${event.detail} (seq ${seq})`);
    } else if (event.type === 'OWNER_STEER') {
      out.push(`주인 지시: ${event.text} (seq ${seq})`);
    } else if (event.type === 'OWNER_ABORT') {
      out.push(`주인 중단 요청: ${event.reason} (seq ${seq})`);
    } else if (event.type === 'LOG_TRUNCATED') {
      out.push(`복구: ${event.detail} (seq ${seq})`);
    }
  }
  return out;
}

function answersDigest(state: GoalState): string[] {
  return state.ownerAnswers.map((answer) => {
    const question = state.questionLog.find((q) => q.id === answer.questionId);
    const option = question?.options.find((o) => o.id === answer.choiceId);
    return `주인 답변: "${question?.question ?? answer.questionId}" → ${option ? `${option.id}) ${option.label}` : answer.choiceId ?? '선택 없음'}${answer.note ? ` (메모: ${answer.note})` : ''}`;
  });
}

export function statusLabel(state: GoalState, scope?: 'milestone' | 'final' | 'blocked'): string {
  if (state.phase === 'DONE' || scope === 'final') return 'DONE';
  if (state.phase === 'BLOCKED' || scope === 'blocked') return 'BLOCKED';
  if (state.phase === 'AWAITING_OWNER') return '대기';
  return '진행 중';
}

/** §12.3 REPORT.md. */
export function renderReport(state: GoalState, lines: EventLine[], scope: 'milestone' | 'final' | 'blocked', branchCommits: number | null = null): string {
  const title = state.brief?.goal ?? state.request;
  const total = state.plan?.milestones.length ?? 0;
  const lastGate = state.completed.at(-1)?.gate ?? null;
  const done = state.completed.map((c) =>
    `${c.milestoneId} ${c.title} (${c.worker}, 시도 ${c.attempt}) — ${c.acceptedByOwner ? '주인 수용(게이트 기준 미달 상태로 닫음)' : '게이트 통과'}`);
  const evidence = state.completed.flatMap((c) => {
    const ref = c.runId ? ` (runs/${c.runId}/result.json)` : '';
    const checks = (c.gate?.checked ?? []).filter((check) => check.met).map((check) => `${check.criterionId}: ${check.evidence}${ref}`);
    return checks.length > 0 ? checks : [`${c.milestoneId}: ${c.acceptedByOwner ? '게이트 증거 없음 — 주인이 수용' : '기록된 증거 없음'}${ref}`];
  });
  const commits = branchCommits ?? state.completed.flatMap((c) => c.commits).length;
  const where = [
    state.branch ? `브랜치 \`${state.branch}\` · 커밋 ${commits}개` : 'git 브랜치 없음(제자리 작업)',
    `작업 폴더 \`${state.workdir}\``,
    ...(state.branch ? [`확인: \`git -C ${state.repoPath} log --oneline ${state.branch} -n ${Math.max(commits, 1)}\``] : []),
  ];
  const remaining: string[] = [];
  if (scope !== 'final') {
    // 재계획하면 계획에는 남은 마일스톤만 있으므로, 완료 개수가 아니라 지금 계획의 현재 위치부터 센다
    const left = (state.plan?.milestones ?? []).slice(state.milestoneIndex).map((m) => `${m.id} ${m.title} (미완)`);
    remaining.push(...left);
  }
  if (state.gate?.verdict === 'REJECT') remaining.push(...state.gate.missing.map((m) => `반려 사유 미해결: ${m}`));
  const asks = [...(state.pendingQuestion ? [state.pendingQuestion] : []), ...state.questionQueue]
    .map((q) => `질문 카드 ${q.id} 참조 — ${q.question} (walter approve ${q.id} --choose N)`);
  if (state.phase === 'BLOCKED') asks.push('이어 가려면 `walter resume`, 그만두려면 그대로 둡니다.');
  if (scope === 'final' && state.branch) {
    asks.push(`작업 브랜치를 받을지: \`git -C ${state.repoPath} merge ${state.branch}\` (받지 않으려면 그대로 둡니다. walter는 병합·push를 하지 않습니다)`);
  }

  const parts = [
    `# ${title} — ${statusLabel(state, scope)}`,
    ...(state.phase === 'BLOCKED' ? [`> 중단 사유: ${state.blockedReason ?? 'unknown'}`] : []),
    `## 무엇이 되었나\n${list([
      ...(scope === 'final' && lastGate?.ownerSummary ? lastGate.ownerSummary.split('\n').filter((l) => l.trim()) : []),
      ...done,
      ...(done.length === 0 ? [`완료한 마일스톤 없음 (${total}개 중 0개)`] : []),
    ])}`,
    `## 어떻게 확인했나\n${list(evidence)}`,
    `## 집사가 내린 결정\n${list([...eventDigest(lines), ...answersDigest(state)])}`,
    `## 결과물 위치\n${list(where)}`,
    `## 남은 것\n${list(remaining)}`,
    `## 주인이 정할 것\n${list(asks)}`,
  ];
  if (state.retro) {
    parts.push(`## 회고\n${list([
      ...state.retro.lessons.map((l) => `교훈: ${l}`),
      // 다음 판의 1·2번 집사에게 남기는 메모다. 이 목표에서 못 끝낸 일이 아니므로 "남은 것"에 두지 않는다
      ...state.retro.nextTimeNotes.map((note) => `다음 판 메모: ${note}`),
      ...state.retro.profileAdditions.map((a) => `프로파일 반영(${SECTION_HEADINGS[a.section]}): ${a.text}`),
    ])}`);
  }
  return parts.join('\n\n') + '\n';
}

export function renderRetroMd(state: GoalState, added: ProfileAddition[]): string {
  const retro = state.retro;
  return [
    `# 회고 — ${state.brief?.goal ?? state.request} (${state.goalId})`,
    `## 교훈\n${list(retro?.lessons ?? [])}`,
    `## 다음 판 메모\n${list(retro?.nextTimeNotes ?? [])}`,
    `## 프로파일에 반영된 줄\n${list((retro?.profileAdditions ?? []).map((a) => `${SECTION_HEADINGS[a.section]}: ${a.text} — 근거: ${a.evidence}${added.some((b) => b.text === a.text) ? ' (이번에 추가)' : ''}`))}`,
    `## 주인 피드백\n${list(state.ownerFeedback)}`,
  ].join('\n\n') + '\n';
}

/** walter status (사람용). */
export function renderStatus(state: GoalState, lines: EventLine[], now: Date): string {
  const { limits } = state;
  const total = state.plan?.milestones.length ?? 0;
  const milestone = state.plan?.milestones[state.milestoneIndex];
  const elapsed = now.getTime() - Date.parse(state.budgetStartedAt);
  // TICK은 시간 상한만 재는 박동이라 알려 주는 것이 없다. 수행원이 도는 동안 최근 5건이 박동으로 채워지지 않게 뺀다
  const recent = lines.filter(({ event }) => event.type !== 'TICK').slice(-5).map(({ seq, at, event }) => {
    const what = event.type === 'BUTLER_REPORTED' ? `${event.payload.role}(${event.purpose})`
      : event.type === 'WORKER_PROGRESS' ? `· 새 커밋 ${event.newCommits} · 변경 파일 ${event.filesTouched} · 새 로그 ${event.newLines}줄`
      : '';
    return `  #${seq} ${at.slice(11, 19)} ${event.type}${what ? ` ${what}` : ''}`;
  });
  const open = [...(state.pendingQuestion ? [state.pendingQuestion] : []), ...state.questionQueue];
  return [
    `목표  ${state.goalId} · ${state.brief?.goal ?? state.request}`,
    ...(state.dryRun ? ['참고  dry-run 목표입니다. 수행원을 띄우지 않았습니다(단계 표시는 "띄우려던 자리"입니다).'] : []),
    `단계  ${state.phase}${milestone ? ` · ${milestone.id} "${milestone.title}" (${Math.min(state.milestoneIndex + 1, total)}/${total}) · 수행원 ${milestone.worker} · 시도 ${state.attempt}` : ''}`,
    ...(state.blockedReason ? [`사유  ${state.blockedReason}`] : []),
    `진행  완료한 마일스톤 ${state.completed.length}개${state.planRevisions > 0 ? ` · 재계획 ${state.planRevisions}회(지금 계획은 ${total}개)` : ` / ${total}개`}`,
    `상한  지시 ${state.steers}/${limits.maxSteersPerMilestone} · 중단 ${state.aborts}/${limits.maxAbortsPerMilestone} · 반려 ${state.gateRejects}/${limits.maxGateRejects} · 시도 ${state.attempt}/${limits.maxAttempts} · 재계획 ${state.planRevisions}/${limits.maxPlanRevisions} · 시간 ${hhmm(elapsed)}/${hhmm(limits.maxWallClockMs)}`,
    `작업  ${state.branch ? `브랜치 ${state.branch} · ` : ''}${state.workdir}`,
    '최근 이벤트',
    ...(recent.length > 0 ? recent : ['  (없음)']),
    '열린 질문',
    ...(open.length > 0 ? open.map((q) => `  ${q.id} ${q.question} → walter approve ${q.id} --choose N`) : ['  (없음)']),
  ].join('\n');
}
