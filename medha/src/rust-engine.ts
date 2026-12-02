/**
 * The SDK's engine seam (ADR-0002, plan/sdk-on-rust-engine req-seam).
 *
 * `MedhaClient` talks to an {@link EnginePort}: either the TypeScript `Medha` engine, or
 * {@link RustEngine}, which runs every operation on the native engine (`crates/medha-napi`), the
 * one the `medha` CLI runs on. Both answer in the TypeScript engine's shapes and throw the same
 * `MedhaError` classes, so the client cannot tell them apart; `client.engineKind` says which runs.
 *
 * `MEDHA_ENGINE=typescript|rust` picks one. Until the SDK suite passes on the native engine
 * (req-gate), the default is `typescript`. Options that run the host's JavaScript inside the
 * engine (a custom store, updaters, a promotion policy, a sync port, write permissions) stay on the
 * TypeScript engine even when `rust` is asked for.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@cntxt-labs/medha-core';
import {
  type Context,
  type ContextFilter,
  type EntityDefinition,
  type EntityKey,
  type EntityState,
  type EvidentialHint,
  entityKeyString,
  InvalidArgumentError,
  MedhaError,
  type PackOutcome,
  type Page,
  type Pitfall,
  type PolicyLatchInput,
  type PolicyLatchOutcome,
  type Proposal,
  paginate,
  type StoreRegistries,
  type TrajectoryEvidence,
} from '@cntxt-labs/medha-core';
import * as store from '@cntxt-labs/medha-store';
import * as sync from '@cntxt-labs/medha-sync';
import type {
  EnginePackOptions,
  EntityDetail,
  GuardReportInput,
  ListFilter,
  Medha,
  RecordOptions,
} from './engine.ts';
import type { PreflightReport } from './maintenance.ts';

/** `show`'s options. */
export interface EngineDetailOptions {
  readonly recent?: number;
}

/** Which engine a client runs on. */
export type EngineKind = 'rust' | 'typescript';

/** The operations `MedhaClient` needs from an engine. */
export interface EnginePort {
  readonly kind: EngineKind;
  define(
    key: EntityKey,
    definition: EntityDefinition,
    context: Context,
    options?: { readonly author?: string },
  ): Promise<unknown>;
  record(
    key: EntityKey,
    signal: string,
    context: Context,
    options?: RecordOptions,
  ): Promise<{ readonly hint: EvidentialHint }>;
  reportGuard(key: EntityKey, report: GuardReportInput, context: Context): Promise<EvidentialHint>;
  get(key: EntityKey): Promise<EntityState | undefined>;
  states(): Promise<readonly EntityState[]>;
  hints(keys: readonly EntityKey[], context: Context): Promise<Map<string, EvidentialHint>>;
  list(filter: ListFilter, context: Context): Promise<Page<EvidentialHint>>;
  show(key: EntityKey, context: Context, options?: EngineDetailOptions): Promise<EntityDetail>;
  pack(options: EnginePackOptions, context: Context): Promise<PackOutcome>;
  hintsForContext(
    filter: ContextFilter,
    options: { readonly budget?: number; readonly kind?: string; readonly namespace?: string },
    context: Context,
  ): Promise<PackOutcome>;
  detectPitfalls(
    options: {
      readonly kind?: string;
      readonly namespace?: string;
      readonly minFailures?: number;
      readonly limit?: number;
    },
    context: Context,
  ): Promise<readonly Pitfall[]>;
  distillTrajectory(
    trajectory: TrajectoryEvidence,
    options: { readonly autoFile?: boolean },
    context: Context,
  ): Promise<{ readonly proposals: readonly Proposal[]; readonly filedCount: number }>;
  policyLatch(input: PolicyLatchInput, context: Context): Promise<PolicyLatchOutcome>;
  preflight(context: Context): Promise<PreflightReport>;
  close(): Promise<void>;
}

/** The TypeScript engine, as an {@link EnginePort}. */
export function typescriptPort(medha: Medha): EnginePort {
  return {
    kind: 'typescript',
    define: (key, definition, context, options) => medha.define(key, definition, context, options),
    record: (key, signal, context, options) => medha.record(key, signal, context, options),
    reportGuard: (key, report, context) => medha.reportGuard(key, report, context),
    get: (key) => medha.store.get(key),
    states: () => medha.store.list(),
    hints: (keys, context) => medha.hints(keys, context),
    list: (filter, context) => medha.list(filter, context),
    show: (key, context, options) => medha.show(key, context, options),
    pack: (options, context) => medha.pack(options, context),
    hintsForContext: (filter, options, context) => medha.hintsForContext(filter, options, context),
    detectPitfalls: (options, context) => medha.detectPitfalls(options, context),
    distillTrajectory: (trajectory, options, context) =>
      medha.distillTrajectory(trajectory, options, context),
    policyLatch: (input, context) => medha.policyLatch(input, context),
    preflight: (context) => medha.preflight(context),
    close: () => medha.close(),
  };
}

// ---------------------------------------------------------------------------------------------
// the addon
// ---------------------------------------------------------------------------------------------

type Envelope = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> };

interface NativeHandle {
  call(op: string, args?: unknown): Promise<Envelope>;
}

interface NativeModule {
  NapiEngine: new () => NativeHandle;
}

/** The engine can't be used as asked: the native addon is missing, or a TypeScript-only API. */
export class EngineUnavailableError extends MedhaError {
  readonly code = 'MEDHA_ENGINE_UNAVAILABLE';
  readonly subsystem = 'medha';
}

const ADDON_NAMES = [
  'medha_napi.node',
  'medha_napi.dll',
  'libmedha_napi.so',
  'libmedha_napi.dylib',
];

/** Where the addon may be: `MEDHA_NAPI_PATH`, then a workspace build (`target/{release,debug}`). */
function addonCandidates(): string[] {
  const explicit = process.env.MEDHA_NAPI_PATH;
  if (explicit !== undefined && explicit !== '') return [explicit];
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  return ['release', 'debug'].flatMap((profile) =>
    ADDON_NAMES.map((name) => join(root, 'target', profile, name)),
  );
}

let addon: NativeModule | string | undefined;

/** The native module, or why it could not be loaded. Loaded once per process. */
function loadAddon(): NativeModule | string {
  if (addon !== undefined) return addon;
  const tried: string[] = [];
  for (const path of addonCandidates()) {
    if (!existsSync(path)) {
      tried.push(path);
      continue;
    }
    try {
      const module = { exports: {} as NativeModule };
      process.dlopen(module, path);
      if (typeof module.exports.NapiEngine === 'function') {
        addon = module.exports;
        return addon;
      }
      tried.push(`${path} (no NapiEngine export)`);
    } catch (err) {
      // An addon for another platform or Node ABI: say why, and keep looking.
      tried.push(`${path} (${core.describeThrowable(err)})`);
    }
  }
  addon = `no native engine addon found (tried ${tried.join(', ')})`;
  return addon;
}

/** The engine `MEDHA_ENGINE` asks for, the default when it is unset. */
function requestedEngine(): EngineKind {
  const value = process.env.MEDHA_ENGINE;
  if (value === undefined || value === '') return 'typescript';
  if (value === 'rust' || value === 'typescript') return value;
  throw new InvalidArgumentError('MEDHA_ENGINE', "'typescript' or 'rust'", value);
}

/**
 * Whether the client should run on the native engine. `extensions` names the options given that
 * run JavaScript inside the engine: any of them keeps the TypeScript engine.
 */
export function chooseEngine(extensions: readonly string[]): EngineKind {
  if (requestedEngine() === 'typescript' || extensions.length > 0) return 'typescript';
  const loaded = loadAddon();
  if (typeof loaded === 'string') {
    throw new EngineUnavailableError(`MEDHA_ENGINE=rust, but ${loaded}`, {
      hint: 'build it with `cargo build -p medha-napi`, or set MEDHA_ENGINE=typescript',
    });
  }
  return 'rust';
}

/** The names of the given options that only the TypeScript engine can take. */
export function extensionOptions(options: object): string[] {
  const names = ['store', 'updaters', 'promotionPolicy', 'sync', 'permissions'];
  return names.filter((name) => (options as Record<string, unknown>)[name] !== undefined);
}

// ---------------------------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------------------------

type ErrorClass = abstract new (...args: never[]) => MedhaError;

let errorClasses: Map<string, ErrorClass> | undefined;

/** Every `MedhaError` class the TypeScript packages export, by name. */
function classesByName(): Map<string, ErrorClass> {
  if (errorClasses !== undefined) return errorClasses;
  errorClasses = new Map();
  for (const exports of [core, store, sync]) {
    for (const value of Object.values(exports)) {
      if (typeof value === 'function' && value.prototype instanceof MedhaError) {
        errorClasses.set(value.name, value as unknown as ErrorClass);
      }
    }
  }
  return errorClasses;
}

class NativeEngineError extends MedhaError {
  readonly code: string;
  readonly subsystem: core.Subsystem;

  constructor(code: string, subsystem: string, message: string, init: core.ErrorInit) {
    super(message, init);
    this.code = code;
    this.subsystem = subsystem as core.Subsystem;
  }
}

/**
 * The error the TypeScript engine would have thrown, rebuilt from the native engine's report: an
 * instance of the same class (so `instanceof InvalidArgumentError` holds), with the same `name`,
 * `code`, `subsystem`, `message`, `context` and `hint`.
 */
function rebuildError(report: Record<string, unknown>): MedhaError {
  const name = String(report.name ?? 'UnexpectedFailureError');
  const code = String(report.code ?? 'CORE_UNEXPECTED_FAILURE');
  const subsystem = String(report.subsystem ?? 'core');
  const message = String(report.message ?? '');
  const context = (report.context ?? {}) as core.ErrorContext;
  const hint = typeof report.hint === 'string' ? report.hint : undefined;
  const cls = classesByName().get(name);
  const error =
    cls === undefined
      ? new NativeEngineError(code, subsystem, message, {
          context,
          ...(hint === undefined ? {} : { hint }),
        })
      : // The class's own constructor composes its message; the native engine already did.
        (Reflect.construct(Error, [message], cls) as MedhaError);
  Object.defineProperties(error, {
    name: { value: name, writable: true, configurable: true },
    code: { value: code, writable: true, configurable: true, enumerable: true },
    subsystem: { value: subsystem, writable: true, configurable: true, enumerable: true },
    context: { value: context, writable: true, configurable: true, enumerable: true },
    hint: { value: hint, writable: true, configurable: true, enumerable: true },
  });
  return error;
}

// ---------------------------------------------------------------------------------------------
// the native engine
// ---------------------------------------------------------------------------------------------

/** The native engine (`crates/medha-napi`), as an {@link EnginePort}. */
export class RustEngine implements EnginePort {
  readonly kind = 'rust';
  private readonly handle: NativeHandle;

  private constructor(handle: NativeHandle) {
    this.handle = handle;
  }

  private static handle(): NativeHandle {
    const loaded = loadAddon();
    if (typeof loaded === 'string') throw new EngineUnavailableError(loaded);
    return new loaded.NapiEngine();
  }

  /** An in-memory engine with these registries (`MedhaClient.memory`). */
  static async memory(registries: Partial<StoreRegistries>): Promise<RustEngine> {
    const engine = new RustEngine(RustEngine.handle());
    await engine.call('memory', { registries });
    return engine;
  }

  /** The home at `home` (resolved by the caller), opened as the `medha` CLI opens it. */
  static async open(dir: string, home: string): Promise<RustEngine> {
    const engine = new RustEngine(RustEngine.handle());
    await engine.call('open', { dir, home });
    return engine;
  }

  /** Run one native operation; a failure is rethrown as the TypeScript engine's error. */
  async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const out = await this.handle.call(op, args);
    if (!out.ok) throw rebuildError(out.error);
    return out.value as T;
  }

  define(
    key: EntityKey,
    definition: EntityDefinition,
    context: Context,
    options: { readonly author?: string } = {},
  ): Promise<unknown> {
    return this.call('define', { key, definition, now: context.now, ...options });
  }

  record(
    key: EntityKey,
    signal: string,
    context: Context,
    options: RecordOptions = {},
  ): Promise<{ readonly hint: EvidentialHint }> {
    return this.call('record', { key, signal, now: context.now, ...options });
  }

  reportGuard(key: EntityKey, report: GuardReportInput, context: Context): Promise<EvidentialHint> {
    return this.call('reportGuard', { key, now: context.now, ...report });
  }

  async get(key: EntityKey): Promise<EntityState | undefined> {
    return (await this.call<EntityState | null>('get', { key })) ?? undefined;
  }

  states(): Promise<readonly EntityState[]> {
    return this.call('states');
  }

  async hints(keys: readonly EntityKey[], context: Context): Promise<Map<string, EvidentialHint>> {
    const hints = await this.call<EvidentialHint[]>('hints', { keys, now: context.now });
    return new Map(hints.map((hint) => [entityKeyString(hint.key), hint]));
  }

  async list(filter: ListFilter, context: Context): Promise<Page<EvidentialHint>> {
    return paginate(await this.call<EvidentialHint[]>('list', { filter, now: context.now }));
  }

  show(key: EntityKey, context: Context, options: EngineDetailOptions = {}): Promise<EntityDetail> {
    return this.call('show', { key, now: context.now, ...options });
  }

  pack(options: EnginePackOptions, context: Context): Promise<PackOutcome> {
    return this.call('pack', { options, now: context.now });
  }

  hintsForContext(
    filter: ContextFilter,
    options: { readonly budget?: number; readonly kind?: string; readonly namespace?: string },
    context: Context,
  ): Promise<PackOutcome> {
    return this.call('hintsForContext', { filter, options, now: context.now });
  }

  detectPitfalls(
    options: {
      readonly kind?: string;
      readonly namespace?: string;
      readonly minFailures?: number;
      readonly limit?: number;
    },
    context: Context,
  ): Promise<readonly Pitfall[]> {
    return this.call('detectPitfalls', { options, now: context.now });
  }

  distillTrajectory(
    trajectory: TrajectoryEvidence,
    options: { readonly autoFile?: boolean },
    context: Context,
  ): Promise<{ readonly proposals: readonly Proposal[]; readonly filedCount: number }> {
    return this.call('distillTrajectory', { trajectory, options, now: context.now });
  }

  policyLatch(input: PolicyLatchInput, context: Context): Promise<PolicyLatchOutcome> {
    return this.call('policyLatch', { input, now: context.now });
  }

  preflight(context: Context): Promise<PreflightReport> {
    return this.call('preflight', { now: context.now });
  }

  async close(): Promise<void> {
    await this.call('close');
  }
}
