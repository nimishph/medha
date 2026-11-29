import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type EntityKey, mulberry32, type SeededRng } from '@cntxt-labs/medha-core';
import { MemoryStore } from '@cntxt-labs/medha-store';
import { Medha } from '../engine.ts';

/**
 * The NAPI engine binding (`crates/medha-napi`, ADR-0002) against the TypeScript engine.
 *
 * The SDK will run on the binding, so for every operation it exposes, the binding must answer as
 * the TypeScript `Medha` does: the same value, in the same shape, or the same error (`name`,
 * `code`, `message`). Each seed runs one random script of writes against both engines, compares
 * every outcome (and the entity list after each write), then compares `hints`, `list` and `show` for every key at two later times.
 *
 * Build the addon with `cargo build -p medha-napi`. Without it these tests are skipped, unless
 * `MEDHA_REQUIRE_NATIVE=1`, where a missing or stale addon is a failure.
 */

const ROOT = join(import.meta.dir, '..', '..', '..');
const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;
const SEEDS = Array.from({ length: 150 }, (_, i) => i + 1);

// ---------------------------------------------------------------------------------------------
// the addon
// ---------------------------------------------------------------------------------------------

type Envelope = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> };

interface NapiEngine {
  call(op: string, args?: unknown): Promise<Envelope>;
}

interface NapiModule {
  NapiEngine: new () => NapiEngine;
}

function addonPath(): string | undefined {
  const names = ['medha_napi.dll', 'libmedha_napi.so', 'libmedha_napi.dylib'];
  for (const profile of ['debug', 'release']) {
    for (const name of names) {
      const path = join(ROOT, 'target', profile, name);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

function newestSource(): number {
  let newest = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.rs')) newest = Math.max(newest, statSync(path).mtimeMs);
    }
  };
  for (const crate of ['medha', 'medha-core', 'medha-store', 'medha-cli', 'medha-napi']) {
    walk(join(ROOT, 'crates', crate, 'src'));
  }
  return newest;
}

function loadAddon(): NapiModule | string {
  const path = addonPath();
  if (path === undefined) return 'no addon: run `cargo build -p medha-napi`';
  if (statSync(path).mtimeMs < newestSource()) {
    return `stale addon at ${path}: run \`cargo build -p medha-napi\``;
  }
  const module = { exports: {} as NapiModule };
  process.dlopen(module, path);
  return module.exports;
}

const loaded = loadAddon();
const required = process.env.MEDHA_REQUIRE_NATIVE === '1';
const addon = typeof loaded === 'string' ? undefined : loaded;

// ---------------------------------------------------------------------------------------------
// scripts
// ---------------------------------------------------------------------------------------------

/**
 * One write, as both engines take it: `run` calls the TypeScript engine, `op` and `args` the
 * binding. `label` and `args` are what a failure prints.
 */
interface Step {
  readonly label: string;
  readonly op: string;
  readonly args: Record<string, unknown>;
  readonly run: (medha: Medha) => Promise<unknown>;
}

const IDS = ['a', 'b', 'c', 'd', ''];
const KINDS = ['rule', 'rule', 'rule', 'recipe', 'tool', 'widget'];
const NAMESPACES = ['', '', 'team'];
const SIGNALS = ['APPLY', 'APPLY', 'APPLY', 'REJECT_RULE', 'REJECT_CONTEXT', 'SKIP', 'BOGUS'];
const GUARDS = ['ci', 'review', 'tests', undefined];
const CONDITIONS = ['in CI', 'on main', 'in CI ', 'for tests'];
const ACTIONS = ['retire', 'quarantine', 'restore', 'demolish'];

function pick<T>(rng: SeededRng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function maybe<T extends object>(rng: SeededRng, p: number, value: T): T | Record<never, never> {
  return rng() < p ? value : {};
}

function step(rng: SeededRng, i: number, now: number, seqs: number): Step {
  const key: EntityKey = {
    namespace: pick(rng, NAMESPACES),
    kind: pick(rng, KINDS),
    id: pick(rng, IDS),
  };
  const context = { now };
  const roll = rng();
  if (roll < 0.45) {
    const signal = pick(rng, SIGNALS);
    const options = {
      ensure: rng() < 0.8,
      ...maybe(rng, 0.3, { author: pick(rng, ['alice', 'bob']) }),
      ...maybe(rng, 0.2, { note: `note ${i}` }),
    };
    return {
      label: 'record',
      op: 'record',
      args: { key, signal, now, ...options },
      run: (m) => m.record(key, signal, context, options),
    };
  }
  if (roll < 0.57) {
    const kind = pick(rng, GUARDS);
    const report = { ok: rng() < 0.7, ...(kind === undefined ? {} : { kind }) };
    return {
      label: 'reportGuard',
      op: 'reportGuard',
      args: { key, now, ...report },
      run: (m) => m.reportGuard(key, report, context),
    };
  }
  if (roll < 0.63) {
    const definition = {
      title: `title ${i}`,
      rationale: `why ${i}`,
      ...maybe(rng, 0.5, { tags: ['x', 'y'] }),
    };
    return {
      label: 'define',
      op: 'define',
      args: { key, definition, now },
      run: (m) => m.define(key, definition, context),
    };
  }
  if (roll < 0.73) {
    const proposal = {
      key,
      ...maybe(rng, 0.8, { provenance: pick(rng, ['review', 'miner', 'incident', ' ']) }),
      ...maybe(rng, 0.3, { theta0: pick(rng, [0.3, 0.6, 1.5]) }),
      ...maybe(rng, 0.3, { description: `does ${i}` }),
      ...maybe(rng, 0.2, { evidenceRefs: [`pr-${i}`] }),
      ...maybe(rng, 0.2, { note: `why ${i}` }),
    };
    return {
      label: 'propose',
      op: 'propose',
      args: { proposal, now },
      run: (m) => m.propose(proposal, context),
    };
  }
  if (roll < 0.81) {
    // Explicit ids: a minted id is random in the TypeScript engine.
    const input = {
      condition: pick(rng, CONDITIONS),
      decision: pick(rng, [{ type: 'apply' }, { type: 'ignore' }] as const),
      caseId: pick(rng, ['b1', 'b2', 'b3']),
      mode: pick(rng, ['create', 'create', 'edit'] as const),
      ...maybe(rng, 0.3, { parentId: pick(rng, ['b1', 'b2', 'nope']) }),
      ...maybe(rng, 0.1, { detach: true }),
    };
    return {
      label: 'decision',
      op: 'decision',
      args: { key, input, now },
      run: (m) => m.decision(key, input, context),
    };
  }
  if (roll < 0.88) {
    const action = pick(rng, ACTIONS);
    const reason = `because ${i}`;
    return {
      label: 'override',
      op: 'override',
      args: { key, action, reason, now },
      run: (m) => m.override(key, action as 'retire', context, reason),
    };
  }
  if (roll < 0.96) {
    const targetSeq = Math.floor(rng() * (seqs + 2));
    const reason = pick(rng, [`oops ${i}`, ' ']);
    const options = maybe(rng, 0.3, { key });
    return {
      label: 'retract',
      op: 'retract',
      args: { targetSeq, reason, now, ...options },
      run: (m) => m.retract(targetSeq, reason, context, options),
    };
  }
  const seq = Math.floor(rng() * (seqs + 2));
  const options = { now, ...maybe(rng, 0.5, { reason: pick(rng, [`cleanup ${i}`, ' ']) }) };
  return {
    label: 'removeEpisode',
    op: 'removeEpisode',
    args: { seq, ...options },
    run: (m) => m.removeEpisode(seq, options),
  };
}

function script(seed: number): { steps: Step[]; end: number } {
  const rng = mulberry32(seed);
  const steps: Step[] = [];
  let now = T0;
  const length = 10 + Math.floor(rng() * 50);
  for (let i = 0; i < length; i++) {
    now += Math.floor(rng() * 48 * HOUR);
    steps.push(step(rng, i, now, steps.length));
  }
  return { steps, end: now };
}

// ---------------------------------------------------------------------------------------------
// running both engines
// ---------------------------------------------------------------------------------------------

/** An outcome both engines can be compared on: the value, or the error's identity. */
type Outcome = { value: unknown } | { error: { name: unknown; code: unknown; message: unknown } };

async function ts<T>(run: () => Promise<T>): Promise<Outcome> {
  try {
    return { value: JSON.parse(JSON.stringify(await run())) };
  } catch (err) {
    const e = err as { name?: unknown; code?: unknown; message?: unknown };
    return { error: { name: e.name, code: e.code, message: e.message } };
  }
}

async function rs(engine: NapiEngine, op: string, args: unknown): Promise<Outcome> {
  const out = await engine.call(op, args);
  if (out.ok) return { value: out.value };
  const { name, code, message } = out.error;
  return { error: { name, code, message } };
}

async function pair(): Promise<{ medha: Medha; engine: NapiEngine }> {
  const medha = new Medha({ store: new MemoryStore() });
  const engine = new (addon as NapiModule).NapiEngine();
  const opened = await engine.call('memory', {});
  expect(opened.ok ? 'open' : opened.error).toBe('open');
  return { medha, engine };
}

// ---------------------------------------------------------------------------------------------
// the tests
// ---------------------------------------------------------------------------------------------

describe.skipIf(addon === undefined && !required)(
  'NAPI engine binding vs the TypeScript engine',
  () => {
    test('the addon is built and current', () => {
      expect(typeof loaded === 'string' ? loaded : 'ok').toBe('ok');
    });

    test('a closed handle and an unknown operation are refused as data', async () => {
      const engine = new (addon as NapiModule).NapiEngine();
      expect(await rs(engine, 'hints', { keys: [], now: T0 })).toEqual({
        error: {
          name: 'EngineClosedError',
          code: 'SDK_ENGINE_CLOSED',
          message: 'the native engine is not open',
        },
      });
      await engine.call('memory', {});
      const unknown = await rs(engine, 'nope', {});
      expect('error' in unknown && unknown.error.code).toBe('SDK_UNSUPPORTED_OPERATION');
    });

    test.each(SEEDS)('seed %i: every write, then hints, list and show, agree', async (seed) => {
      const { steps, end } = script(seed);
      const { medha, engine } = await pair();
      for (const [index, { label, op, args, run }] of steps.entries()) {
        const expected = await ts(() => run(medha));
        const actual = await rs(engine, op, args);
        expect({ seed, index, label, args, outcome: actual }).toEqual({
          seed,
          index,
          label,
          args,
          outcome: expected,
        });
        // The entities each engine holds, after every write: a divergence shows at its step.
        const now = args.now as number;
        const rsList = await rs(engine, 'list', { now });
        const tsList = await ts(async () => (await medha.list({}, { now })).items);
        // Names the step first: a deep diff leaves out the fields both sides share.
        expect(
          Bun.deepEquals(rsList, tsList) ? 'same' : `entities differ after ${label} #${index}`,
        ).toBe('same');
        expect(rsList).toEqual(tsList);
      }
      const keys = steps.flatMap(({ args }) =>
        args.key === undefined ? [] : [args.key as EntityKey],
      );
      expect(await rs(engine, 'removedEpisodes', {})).toEqual(
        await ts(() => medha.removedEpisodes()),
      );
      for (const now of [end, end + 30 * 24 * HOUR]) {
        const context = { now };
        expect(await rs(engine, 'hints', { keys, now })).toEqual(
          await ts(async () => [...(await medha.hints(keys, context)).values()]),
        );
        expect(await rs(engine, 'list', { now })).toEqual(
          await ts(async () => (await medha.list({}, context)).items),
        );
        expect(
          await rs(engine, 'list', { filter: { kind: 'rule', status: 'probation' }, now }),
        ).toEqual(
          await ts(
            async () => (await medha.list({ kind: 'rule', status: 'probation' }, context)).items,
          ),
        );
        for (const key of keys) {
          expect({ key, show: await rs(engine, 'show', { key, now }) }).toEqual({
            key,
            show: await ts(() => medha.show(key, context)),
          });
        }
      }
    });
  },
);
