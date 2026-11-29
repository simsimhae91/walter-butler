import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterProbe, WorkerId, WorkerOrder } from '../types.js';
import { ClaudeAdapter } from './claude.js';
import type { CliWorkerSpec } from './cliworker.js';

const MAX_FILES = 2000;

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) break;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * .sz/ 아래 파일의 mtime·크기 변화를 훑는다. 진행 신호로만 쓴다.
 * 내부 스키마를 사실로 해석하지 않고, 파일을 지우거나 되돌리지도 않는다. 판정은 4·6번 집사 몫이다.
 */
export function szObserver(workdir: string): () => { texts: string[]; newLines: number } {
  const root = path.join(workdir, '.sz');
  const logFile = path.join(root, 'log');
  const seen = new Map<string, string>();
  let logRead = 0;

  const scan = (report: boolean): { texts: string[]; newLines: number } => {
    const texts: string[] = [];
    let newLines = 0;
    for (const file of walk(root)) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const signature = `${stat.mtimeMs}:${stat.size}`;
      if (seen.get(file) === signature) continue;
      seen.set(file, signature);
      if (file === logFile) {
        if (stat.size < logRead) logRead = 0;
        if (report && stat.size > logRead) {
          const buffer = Buffer.alloc(stat.size - logRead);
          const fd = fs.openSync(file, 'r');
          try {
            fs.readSync(fd, buffer, 0, buffer.length, logRead);
          } finally {
            fs.closeSync(fd);
          }
          const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim() !== '').slice(-200);
          for (const line of lines) texts.push(`[.sz/log] ${line.length > 500 ? `${line.slice(0, 500)}…` : line}`);
          newLines += lines.length;
        }
        logRead = stat.size;
      } else if (report) {
        texts.push(`[.sz] 변경: ${path.relative(workdir, file)}`);
        newLines += 1;
      }
    }
    return { texts, newLines };
  };

  scan(false); // 시작 전에 있던 것은 기준선으로만 삼는다
  return () => scan(true);
}

/**
 * Studio Zero 래퍼: claude를 감싸 `/sz:dive <요청>`(계획이 지시하면 `/sz:build`)를 걸고 .sz/를 관찰한다.
 * 실제 실행 파일은 WALTER_SZ_BIN(기본 claude). /sz 플러그인이 있는지는 CLI로 확인할 길이 없어,
 * 설정에서 켰거나(adapters.sz.enabled) 저장소에 .sz/가 있을 때만 쓸 수 있다고 본다.
 */
export class SzAdapter extends ClaudeAdapter {
  override readonly id: WorkerId = 'sz';

  protected override binId(): 'claude' | 'sz' {
    return 'sz';
  }

  private enabled(): boolean {
    if (this.opts.config?.enabled === true) return true;
    return this.opts.repoPath !== undefined && fs.existsSync(path.join(this.opts.repoPath, '.sz'));
  }

  override async probe(): Promise<AdapterProbe> {
    if (!this.enabled()) {
      return {
        available: false, version: null,
        detail: '꺼져 있음 — /sz 플러그인이 설치돼 있다면 `walter run --worker sz`로 지목하거나 .walter/config.json의 adapters.sz.enabled를 true로',
      };
    }
    const probe = await super.probe();
    return probe.available ? { ...probe, detail: `${probe.detail} (/sz 플러그인 설치 여부는 확인하지 못함)` } : probe;
  }

  private command(order: WorkerOrder): '/sz:build' | '/sz:dive' {
    return /\/sz:build\b/.test(order.prompt) ? '/sz:build' : '/sz:dive';
  }

  protected override firstPrompt(order: WorkerOrder): string {
    return `${this.command(order)} ${order.prompt}`;
  }

  /** 같은 /sz 명령을 다시 걸되, 이전 실행에서 어긋난 점을 앞에 붙인다. */
  protected override steerPrompt(order: WorkerOrder, message: string, sessionId: string | null, logTail: string): string {
    const head = `${this.command(order)} 이전 실행에서 어긋난 점: ${message}`;
    return sessionId ? `${head}\n\n${this.tag(order)}` : `${head}\n\n${order.prompt}\n\n## 지금까지의 로그(꼬리)\n${logTail || '(없음)'}`;
  }

  protected override spec(order: WorkerOrder): CliWorkerSpec {
    return { ...super.spec(order), observe: szObserver(order.workdir), observeMs: this.opts.observeMs ?? 10000 };
  }
}
