import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  Effect, EventLine, GoalState, OwnerQuestion, ProfileAddition, ProfileSection, WalterConfig, WalterEvent,
} from './types.js';
import { DEFAULT_LIMITS } from './types.js';
import { acquireLock, appendLine, atomicWrite, ensureDir, readJson, readText, writeJson } from './util/fsx.js';
import { normalizeText } from './util/inline.js';
import { isRecord, safeParse } from './util/json.js';
import { reduce } from './orchestrator/reducer.js';

export const PROFILE_SKELETON = `# 주인 프로파일

<!-- walter가 아래 네 절에만 줄을 추가한다. 주인은 자유롭게 고쳐도 되고, walter는 기존 줄을 지우지 않는다. -->

## 취향
- 결과 보고는 결론부터, 근거는 그다음.

## 금지
- (없음)

## 일하는 방식
- 짧은 지시를 준다. 긴 설명보다 바로 실행 가능한 지시서를 원한다.

## 실패 교훈
- (없음)
`;

export const DEFAULT_CONFIG: WalterConfig = {
  butler: { backend: 'claude', model: null, extraArgs: [], timeoutMs: 300000, systemPromptFlag: null },
  adapters: {
    claude: { bin: null, extraArgs: [] },
    codex: { bin: null, extraArgs: [] },
    sz: { bin: null, extraArgs: [], enabled: false },
  },
  limits: {},
};

export const SECTION_HEADINGS: Record<ProfileSection, string> = {
  taste: '## 취향',
  forbidden: '## 금지',
  howOwnerWorks: '## 일하는 방식',
  lessons: '## 실패 교훈',
};

const PLACEHOLDER = '- (없음)';

/** 비어 있거나 줄바꿈으로 끝나면 true. 반쪽 줄 뒤에 새 이벤트를 이어 붙이지 않기 위한 확인이다. */
function endsWithNewline(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return true;
  }
  try {
    const { size } = fs.fstatSync(fd);
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

export class CorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptError';
  }
}

export interface QuestionCard extends OwnerQuestion {
  chosen: string | null;
  note: string | null;
}

export interface InboxEntry { at: string; kind: 'steer' | 'abort'; text: string }

export interface RecoverResult {
  state: GoalState;
  effects: Effect[];      // 복구 과정에서 생긴 효과(질문 카드 쓰기 등)
  notes: string[];
}

/** .walter/ 읽기·쓰기. 모든 상태는 여기 파일로 남는다. */
export class Store {
  readonly root: string;
  private lastSeq = new Map<string, number>();

  constructor(public readonly repoPath: string) {
    this.root = path.join(repoPath, '.walter');
  }

  // ── 경로 ──
  get profilePath(): string { return path.join(this.root, 'owner-profile.md'); }
  get configPath(): string { return path.join(this.root, 'config.json'); }
  get activePath(): string { return path.join(this.root, 'ACTIVE_GOAL_STATE'); }
  goalDir(goalId: string): string { return path.join(this.root, 'goals', goalId); }
  goalFile(goalId: string, name: string): string { return path.join(this.goalDir(goalId), name); }
  runDir(goalId: string, runId: string): string { return path.join(this.goalDir(goalId), 'runs', runId); }
  questionPath(goalId: string, questionId: string): string { return path.join(this.goalDir(goalId), 'questions', `${questionId}.json`); }

  exists(): boolean {
    return fs.existsSync(this.configPath) && fs.existsSync(this.profilePath);
  }

  /** .walter/ 골격을 만든다. 이미 있는 파일은 건드리지 않는다. 만든 파일 목록을 돌려준다. */
  init(config: WalterConfig = DEFAULT_CONFIG): string[] {
    const created: string[] = [];
    ensureDir(path.join(this.root, 'goals'));
    if (!fs.existsSync(this.configPath)) {
      writeJson(this.configPath, config);
      created.push(this.configPath);
    }
    if (!fs.existsSync(this.profilePath)) {
      atomicWrite(this.profilePath, PROFILE_SKELETON);
      created.push(this.profilePath);
    }
    return created;
  }

  loadConfig(): WalterConfig {
    const raw = readJson<Partial<WalterConfig>>(this.configPath) ?? {};
    const adapters: Partial<WalterConfig['adapters']> = raw.adapters ?? {};
    return {
      butler: { ...DEFAULT_CONFIG.butler, ...(raw.butler ?? {}) },
      adapters: {
        claude: { ...DEFAULT_CONFIG.adapters.claude, ...(adapters.claude ?? {}) },
        codex: { ...DEFAULT_CONFIG.adapters.codex, ...(adapters.codex ?? {}) },
        sz: { ...DEFAULT_CONFIG.adapters.sz, ...(adapters.sz ?? {}) },
      },
      limits: raw.limits ?? {},
    };
  }

  saveConfig(config: WalterConfig): void {
    writeJson(this.configPath, config);
  }

  limits(overrides: Partial<typeof DEFAULT_LIMITS> = {}): typeof DEFAULT_LIMITS {
    return { ...DEFAULT_LIMITS, ...this.loadConfig().limits, ...overrides };
  }

  // ── 이벤트 로그와 스냅샷 ──
  /** 이벤트 로그에 먼저 덧붙이고, 그다음 스냅샷을 덮어쓴다. 순서를 뒤집으면 복구가 어긋난다. */
  append(event: WalterEvent, state: GoalState, effects: Effect[] = []): void {
    const goalId = state.goalId;
    const last = this.lastSeq.get(goalId) ?? this.readEvents(goalId).lines.at(-1)?.seq ?? 0;
    if (state.seq !== last + 1) {
      throw new CorruptError(`seq가 이어지지 않습니다: 로그 마지막 ${last}, 쓰려는 값 ${state.seq} (${this.goalFile(goalId, 'events.jsonl')})`);
    }
    const file = this.goalFile(goalId, 'events.jsonl');
    if (!endsWithNewline(file)) {
      throw new CorruptError(`이벤트 로그 마지막 줄이 잘려 있습니다 (${file}). walter resume으로 복구한 뒤 다시 시도하세요`);
    }
    const line: EventLine = { seq: state.seq, at: event.at, event, effects };
    appendLine(file, JSON.stringify(line));
    this.lastSeq.set(goalId, state.seq);
    this.writeSnapshot(state);
  }

  writeSnapshot(state: GoalState): void {
    writeJson(this.goalFile(state.goalId, 'goal.json'), state);
    atomicWrite(this.activePath, `${JSON.stringify({ goalId: state.goalId, phase: state.phase, seq: state.seq, updatedAt: state.updatedAt })}\n`);
  }

  loadSnapshot(goalId: string): GoalState | null {
    return readJson<GoalState>(this.goalFile(goalId, 'goal.json'));
  }

  /** 파싱되는 줄과, 마지막 줄이 깨졌다면 그 원문. 중간 줄이 깨졌으면 CORRUPT. */
  readEvents(goalId: string): { lines: EventLine[]; truncated: string | null } {
    const file = this.goalFile(goalId, 'events.jsonl');
    const text = readText(file);
    if (text === null) return { lines: [], truncated: null };
    const raw = text.split('\n');
    while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
    const lines: EventLine[] = [];
    let truncated: string | null = null;
    raw.forEach((rawLine, index) => {
      const parsed = safeParse(rawLine);
      const ok = isRecord(parsed) && typeof parsed.seq === 'number' && isRecord(parsed.event);
      if (ok) {
        lines.push(parsed as unknown as EventLine);
      } else if (index === raw.length - 1) {
        truncated = rawLine;
      } else {
        throw new CorruptError(`이벤트 로그 ${index + 1}번째 줄을 읽을 수 없습니다 (${file})`);
      }
    });
    return { lines, truncated };
  }

  activeGoalId(): string | null {
    const pointer = readJson<{ goalId?: string }>(this.activePath);
    if (pointer?.goalId && fs.existsSync(this.goalDir(pointer.goalId))) return pointer.goalId;
    return this.listGoals()[0] ?? null;
  }

  /** 마지막으로 수정된 목표부터. */
  listGoals(): string[] {
    const dir = path.join(this.root, 'goals');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((name) => fs.existsSync(path.join(dir, name, 'events.jsonl')))
      .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name, 'events.jsonl')).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1))
      .map((x) => x.name);
  }

  /**
   * 점진적 복구(§11.2): 스냅샷 + 그 이후 이벤트만 재생.
   * 마지막 줄이 잘렸으면 그 줄만 events.recovered.jsonl로 옮기고, RUNNING이었다면 추측으로 잇지 않고 주인에게 묻는다.
   */
  recover(goalId: string, at: string): RecoverResult {
    const file = this.goalFile(goalId, 'events.jsonl');
    if (!fs.existsSync(file)) throw new CorruptError(`목표 ${goalId}의 이벤트 로그가 없습니다 (${file})`);
    const notes: string[] = [];
    const { lines, truncated } = this.readEvents(goalId);
    if (truncated !== null) {
      appendLine(this.goalFile(goalId, 'events.recovered.jsonl'), truncated);
      atomicWrite(file, lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : ''));
      notes.push(`잘린 마지막 줄을 events.recovered.jsonl로 옮겼습니다 (${truncated.length}자)`);
    }
    lines.forEach((line, index) => {
      if (line.seq !== index + 1) throw new CorruptError(`이벤트 seq가 어긋났습니다: ${index + 1}번째 줄이 seq ${line.seq} (${file})`);
    });
    const maxSeq = lines.length;
    let snapshot = this.loadSnapshot(goalId);
    if (snapshot && snapshot.seq > maxSeq) {
      if (truncated === null) {
        throw new CorruptError(`스냅샷이 이벤트 로그보다 앞서 있습니다: goal.json seq ${snapshot.seq} > events.jsonl 최대 seq ${maxSeq} (${this.goalDir(goalId)})`);
      }
      snapshot = null; // 잘린 이벤트까지 반영된 스냅샷은 믿지 않고 처음부터 재생한다
      notes.push('스냅샷이 잘린 이벤트를 포함하고 있어 로그 처음부터 다시 재생했습니다');
    }
    let state: GoalState | null = snapshot;
    for (const line of lines) {
      if (state && line.seq <= state.seq) continue;
      state = reduce(state, line.event).state;
    }
    if (!state) throw new CorruptError(`목표 ${goalId}를 복원할 이벤트가 없습니다 (${file})`);
    this.lastSeq.set(goalId, maxSeq);
    let effects: Effect[] = [];
    if (truncated !== null && state.phase === 'RUNNING') {
      const event: WalterEvent = { type: 'LOG_TRUNCATED', at, detail: `events.jsonl 마지막 줄이 잘려 있었음 (${truncated.length}자, events.recovered.jsonl에 보존)` };
      const next = reduce(state, event);
      this.append(event, next.state, next.effects);
      state = next.state;
      effects = next.effects;
    } else {
      this.writeSnapshot(state);
    }
    return { state, effects, notes };
  }

  lock(goalId: string, at: string): () => void {
    return acquireLock(this.goalFile(goalId, '.lock'), at);
  }

  // ── 질문 카드 ──
  writeQuestion(goalId: string, question: OwnerQuestion): string {
    const file = this.questionPath(goalId, question.id);
    const existing = readJson<QuestionCard>(file);
    writeJson(file, { ...question, chosen: existing?.chosen ?? null, note: existing?.note ?? null });
    return file;
  }

  readQuestion(goalId: string, questionId: string): QuestionCard | null {
    return readJson<QuestionCard>(this.questionPath(goalId, questionId));
  }

  listQuestions(goalId: string): QuestionCard[] {
    const dir = path.join(this.goalDir(goalId), 'questions');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
      .map((name) => readJson<QuestionCard>(path.join(dir, name)))
      .filter((card): card is QuestionCard => card !== null);
  }

  answerQuestion(goalId: string, questionId: string, chosen: string | null, note: string | null): void {
    const card = this.readQuestion(goalId, questionId);
    if (!card) throw new Error(`질문 카드가 없습니다: ${this.questionPath(goalId, questionId)}`);
    writeJson(this.questionPath(goalId, questionId), { ...card, chosen, note });
  }

  // ── 주인 입력함 ──
  appendInbox(goalId: string, entry: InboxEntry): void {
    appendLine(this.goalFile(goalId, 'owner-inbox.jsonl'), JSON.stringify(entry));
  }

  /** cursor 이후의 줄. 깨진 줄도 지시로 취급해 잃지 않는다. */
  readInbox(goalId: string, cursor: number): InboxEntry[] {
    const text = readText(this.goalFile(goalId, 'owner-inbox.jsonl'));
    if (!text) return [];
    return text.split('\n').filter((line) => line.trim() !== '').slice(cursor).map((line) => {
      const parsed = safeParse(line);
      if (isRecord(parsed) && typeof parsed.text === 'string') {
        return { at: typeof parsed.at === 'string' ? parsed.at : '', kind: parsed.kind === 'abort' ? 'abort' : 'steer', text: parsed.text };
      }
      return { at: '', kind: 'steer', text: line };
    });
  }

  // ── 프로파일 ──
  readProfile(): string {
    return readText(this.profilePath) ?? PROFILE_SKELETON;
  }

  /** 네 절에만 줄을 추가한다. 정규화해 같은 뜻의 줄은 건너뛰고, 기존 줄은 지우거나 고치지 않는다. */
  applyProfileAdditions(additions: ProfileAddition[]): ProfileAddition[] {
    const lines = this.readProfile().replace(/\n+$/, '').split('\n');
    const seen = new Set(lines.filter((line) => line.trim().startsWith('-')).map((line) => normalizeText(line)));
    const added: ProfileAddition[] = [];
    for (const addition of additions) {
      const text = addition.text.replace(/\s*\n\s*/g, ' ').replace(/^[-*]\s*/, '').trim();
      const key = normalizeText(text);
      if (!text || seen.has(key)) continue;
      const heading = SECTION_HEADINGS[addition.section];
      let start = lines.findIndex((line) => line.trim() === heading);
      if (start < 0) {
        lines.push('', heading);
        start = lines.length - 1;
      }
      let end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
      if (end < 0) end = lines.length;
      const placeholder = lines.findIndex((line, index) => index > start && index < end && line.trim() === PLACEHOLDER);
      if (placeholder >= 0) {
        lines[placeholder] = `- ${text}`; // walter가 넣어 둔 자리표시만 실제 줄로 바꾼다
      } else {
        let insertAt = start + 1;
        for (let i = start + 1; i < end; i++) if ((lines[i] ?? '').trim() !== '') insertAt = i + 1;
        lines.splice(insertAt, 0, `- ${text}`);
      }
      seen.add(key);
      added.push({ ...addition, text });
    }
    if (added.length > 0) atomicWrite(this.profilePath, `${lines.join('\n')}\n`);
    return added;
  }

  /** 다른 목표의 최근 회고 n건(앞부분만). */
  recentRetros(excludeGoalId: string, count = 3): string[] {
    const out: string[] = [];
    for (const goalId of this.listGoals()) {
      if (goalId === excludeGoalId) continue;
      const text = readText(this.goalFile(goalId, 'retro.md'));
      if (text) out.push(text.length > 1200 ? `${text.slice(0, 1200)}\n[이하 생략]` : text);
      if (out.length >= count) break;
    }
    return out;
  }

  writeGoalFile(goalId: string, name: string, content: string): string {
    const file = this.goalFile(goalId, name);
    atomicWrite(file, content);
    return file;
  }
}
