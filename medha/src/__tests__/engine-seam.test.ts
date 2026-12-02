import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rm } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InvalidArgumentError, UnknownKindError } from '@cntxt-labs/medha-core';
import { type ClientMemoryOptions, MedhaClient } from '../client.ts';
import { EngineUnavailableError } from '../rust-engine.ts';

/**
 * The SDK's engine seam (ADR-0002, req-seam): `MEDHA_ENGINE` picks the engine, JavaScript
 * extension points keep the TypeScript one, and a client on the native engine answers the client
 * API exactly as one on the TypeScript engine does, errors included.
 *
 * The native half needs the addon (`cargo build -p medha-napi`); without it those tests are
 * skipped, unless `MEDHA_REQUIRE_NATIVE=1`.
 */

const ROOT = join(import.meta.dir, '..', '..', '..');
const hasAddon = ['medha_napi.dll', 'libmedha_napi.so', 'libmedha_napi.dylib'].some((name) =>
  ['debug', 'release'].some((profile) => existsSync(join(ROOT, 'target', profile, name))),
);
const native = hasAddon || process.env.MEDHA_REQUIRE_NATIVE === '1';
const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const saved = process.env.MEDHA_ENGINE;
const dirs: string[] = [];
const clients: MedhaClient[] = [];
/** Temp homes Windows would not let go of (see afterEach). */
const leftBehind: string[] = [];

afterEach(async () => {
  if (saved === undefined) delete process.env.MEDHA_ENGINE;
  else process.env.MEDHA_ENGINE = saved;
  for (const client of clients.splice(0)) await client.close();
  // Windows: the TypeScript SQLite store keeps its file open after close() once it has written
  // (cached bun:sqlite statements), so a temp home may outlive the test: removal is best effort.
  for (const dir of dirs.splice(0)) {
    rm(dir, { recursive: true, force: true }, (err) => {
      if (err !== null) leftBehind.push(dir);
    });
  }
});

function clock(): () => number {
  let now = T0;
  return () => {
    now += HOUR;
    return now;
  };
}

async function memoryOn(
  engine: 'typescript' | 'rust',
  options: ClientMemoryOptions = {},
): Promise<MedhaClient> {
  process.env.MEDHA_ENGINE = engine;
  const client = await MedhaClient.memory({ clock: clock(), actor: 'agent:test', ...options });
  clients.push(client);
  return client;
}

async function homeOn(engine: 'typescript' | 'rust', backend: 'sqlite' | 'file') {
  const dir = mkdtempSync(join(tmpdir(), 'medha-seam-'));
  dirs.push(dir);
  process.env.MEDHA_ENGINE = 'typescript';
  const created = await MedhaClient.init({ dir, backend });
  await created.close();
  process.env.MEDHA_ENGINE = engine;
  const client = await MedhaClient.open({ dir, clock: clock(), actor: 'agent:test' });
  clients.push(client);
  return client;
}

type Outcome = { value: unknown } | { error: { name: string; code: unknown; message: string } };

async function outcome(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { value: JSON.parse(JSON.stringify((await run()) ?? null)) };
  } catch (err) {
    const e = err as { name: string; code?: unknown; message: string };
    return { error: { name: e.name, code: e.code, message: e.message } };
  }
}

/** One script through the whole client API: every outcome, in order. */
async function script(client: MedhaClient): Promise<Record<string, Outcome>> {
  const out: Record<string, Outcome> = {};
  const step = async (label: string, run: () => Promise<unknown>) => {
    out[label] = await outcome(run);
  };
  await step('defineRule', () =>
    client.defineRule('use-pnpm', 'pnpm, not npm', {
      tags: ['build'],
      contextTargets: { files: ['package.json'], languages: ['typescript'] },
    }),
  );
  await step('define', () =>
    client.define('rule:deploy-friday', { title: 'No Friday deploys', rationale: 'weekends' }),
  );
  await step('accept', () => client.recordAcceptance('rule:use-pnpm', { note: 'worked' }));
  await step('reject', () => client.recordRejection('rule:deploy-friday'));
  await step('signal', () => client.recordSignal('rule:deploy-friday', 'skip'));
  await step('unknown signal', () => client.recordSignal('rule:use-pnpm', 'NOPE'));
  await step('unknown kind', () => client.recordAcceptance('widget:x'));
  await step('guard without kind', () => client.recordGuard({ key: 'rule:new-one', ok: true }));
  await step('guard', () => client.recordGuard({ key: 'rule:use-pnpm', ok: true, guard: 'ci' }));
  await step('guard again', () => client.recordGuard({ key: 'rule:use-pnpm', ok: false }));
  const session = client.session('bot', { runRef: 'run-1' });
  await step('session accept', () => session.accept('recipe:release', 'shipped'));
  await step('session reject', () => session.reject('rule:use-pnpm'));
  await step('session guard', () => session.recordGuard('lint', true));
  for (let i = 0; i < 6; i++) {
    await step(`failure ${i}`, () => client.recordRejection('tool:flaky'));
  }
  await step('get', () => client.get('rule:use-pnpm'));
  await step('get unknown', () => client.get('rule:nobody'));
  await step('show', () => client.show('rule:use-pnpm'));
  await step('show unknown', () => client.show('rule:nobody'));
  await step('gates', () => client.evaluateGates('rule:deploy-friday'));
  await step('list', () => client.list());
  await step('listHints', () => client.listHints());
  await step('listHints filtered', () => client.listHints({ kind: 'rule', status: 'probation' }));
  await step('pack', () => client.pack({ budget: 500, seed: 1 }));
  await step('pack bad budget', () => client.pack({ budget: -5 }));
  await step('packPrompt', () => client.packPrompt({ budget: 500, seed: 1 }));
  await step('hintsForContext', () =>
    session.hintsForContext({ files: ['package.json'], keywords: ['pnpm'] }),
  );
  await step('pitfalls', () => client.detectPitfalls({ minFailures: 2 }));
  await step('distill', () =>
    session.distill({
      id: 'inc-1',
      title: 'cache',
      resolved: true,
      lessons: [{ id: 'warm-cache', description: 'Warm the cache first', type: 'rule' }],
    } as never),
  );
  await step('policyLatch', () =>
    session.policyLatch({ key: 'rule:use-pnpm', action: 'apply' } as never),
  );
  await step('status', () => client.status());
  return out;
}

describe('engine selection', () => {
  test('the TypeScript engine is the default', async () => {
    delete process.env.MEDHA_ENGINE;
    const client = await MedhaClient.memory();
    clients.push(client);
    expect(client.engineKind).toBe('typescript');
    expect(client.engine).toBeDefined();
  });

  test('an unknown MEDHA_ENGINE is refused', async () => {
    process.env.MEDHA_ENGINE = 'python';
    await expect(MedhaClient.memory()).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  test.skipIf(!native)('MEDHA_ENGINE=rust runs on the native engine', async () => {
    const client = await memoryOn('rust');
    expect(client.engineKind).toBe('rust');
    expect(() => client.engine).toThrow(EngineUnavailableError);
    expect(() => client.store).toThrow(EngineUnavailableError);
  });

  test.skipIf(!native)('JavaScript extension points keep the TypeScript engine', async () => {
    const client = await memoryOn('rust', { promotionPolicy: { minSources: 1 } as never });
    expect(client.engineKind).toBe('typescript');
  });
});

describe.skipIf(!native)(
  'a client on the native engine answers as on the TypeScript engine',
  () => {
    test('in memory', async () => {
      const ts = await script(await memoryOn('typescript'));
      const rs = await script(await memoryOn('rust'));
      for (const label of Object.keys(ts)) {
        expect({ label, outcome: rs[label] }).toEqual({ label, outcome: ts[label] });
      }
    });

    for (const backend of ['sqlite', 'file'] as const) {
      test(`in a ${backend} home`, async () => {
        const tsClient = await homeOn('typescript', backend);
        const rsClient = await homeOn('rust', backend);
        expect(rsClient.engineKind).toBe('rust');
        const ts = await script(tsClient);
        const rs = await script(rsClient);
        for (const label of Object.keys(ts)) {
          expect({ label, outcome: rs[label] }).toEqual({ label, outcome: ts[label] });
        }
      });
    }

    test('errors keep their TypeScript class', async () => {
      const client = await memoryOn('rust');
      const err = await client.recordAcceptance('widget:x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnknownKindError);
      expect(err).toBeInstanceOf(Error);
      expect((err as UnknownKindError).code).toBe('CORE_UNKNOWN_REGISTRY_ENTRY');
    });
  },
);
