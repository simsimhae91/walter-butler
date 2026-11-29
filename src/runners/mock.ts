import * as path from 'node:path';
import type { ButlerId } from '../types.js';
import { readJson, writeJson } from '../util/fsx.js';
import { extractJsonObject } from '../util/json.js';
import type { ButlerRequest, ButlerResponse, ButlerRunner } from './types.js';

export type MockQueues = Partial<Record<ButlerId, unknown[]>>;

/**
 * 스크립트 큐를 순서대로 소비하는 가짜 두뇌.
 * - 큐가 비면 예외를 던진다(마지막 값을 반복하지 않는다 — 테스트가 엉뚱하게 통과하지 않게).
 * - 돌려준 값도 consult()의 parse/validate를 그대로 거친다.
 * - cursorPath를 주면 소비 위치를 파일에 남겨 프로세스를 넘어 이어 간다(CLI mock 데모용).
 */
export class MockButlerRunner implements ButlerRunner {
  readonly calls: ButlerRequest[] = [];
  private cursor: Partial<Record<ButlerId, number>>;

  constructor(private readonly queues: MockQueues, private readonly cursorPath: string | null = null) {
    this.cursor = (cursorPath ? readJson<Partial<Record<ButlerId, number>>>(cursorPath) : null) ?? {};
  }

  async run(req: ButlerRequest): Promise<ButlerResponse> {
    this.calls.push(req);
    const queue = this.queues[req.role] ?? [];
    const index = this.cursor[req.role] ?? 0;
    if (index >= queue.length) {
      throw new Error(`mock 집사 큐가 비었습니다: ${req.role}(${req.purpose}) — ${index + 1}번째 호출에 줄 응답이 없음`);
    }
    this.cursor[req.role] = index + 1;
    if (this.cursorPath) writeJson(this.cursorPath, this.cursor);
    const item = queue[index];
    const raw = typeof item === 'string' ? item : JSON.stringify(item);
    return { raw, json: extractJsonObject(raw), durationMs: 0, backend: 'mock' };
  }

  callsFor(role: ButlerId): ButlerRequest[] {
    return this.calls.filter((call) => call.role === role);
  }

  remaining(role: ButlerId): number {
    return (this.queues[role]?.length ?? 0) - (this.cursor[role] ?? 0);
  }
}

/**
 * 시나리오 파일({ 역할: [픽스처 이름 | 객체] })을 큐로 바꾼다. CLI의 mock 백엔드가 쓴다.
 * 이름은 <fixtures>/butlers/<이름>.json을 가리킨다. 고정 스크립트일 뿐, 판단하지 않는다.
 */
export function loadMockScenario(nameOrPath: string, fixtures: string): MockQueues {
  const isPath = nameOrPath.includes('/') || nameOrPath.endsWith('.json');
  const file = isPath ? path.resolve(nameOrPath) : path.join(fixtures, 'scenarios', `${nameOrPath}.json`);
  const scenario = readJson<Record<string, unknown[]>>(file);
  if (!scenario) throw new Error(`mock 시나리오를 읽을 수 없습니다: ${file}`);
  const queues: MockQueues = {};
  for (const [role, items] of Object.entries(scenario)) {
    queues[role as ButlerId] = items.map((item) => {
      if (typeof item !== 'string') return item;
      const fixture = readJson<unknown>(path.join(fixtures, 'butlers', `${item}.json`));
      if (fixture === null) throw new Error(`mock 픽스처가 없습니다: butlers/${item}.json (시나리오 ${file})`);
      return fixture;
    });
  }
  return queues;
}
