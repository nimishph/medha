/**
 * Medha TypeScript SDK: ergonomic client APIs for agent lifecycle, rule evaluation,
 * memory inspection, automated guard verification, and context pack generation.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  type Anchor,
  CANONICAL_SIGNALS,
  type Context,
  type ContextFilter,
  type ContextTargets,
  canonicalJson,
  type EntityDefinition,
  type EntityKey,
  type EntityState,
  type EvidentialHint,
  entityKeyString,
  type Gate,
  guardFactor,
  InvalidArgumentError,
  type KindSpec,
  newGuard,
  type PackOutcome,
  type Pitfall,
  type PolicyLatchInput,
  type PolicyLatchOutcome,
  type PromotionPolicy,
  type Proposal,
  round6,
  type SignalSpec,
  type StorePort,
  type SyncPort,
  type TrajectoryEvidence,
} from '@cntxt-labs/medha-core';
import {
  FilePolicyStore,
  MemoryStore,
  resolveRegistries,
  SQLiteStore,
  scopeStore,
} from '@cntxt-labs/medha-store';
import {
  type EntityDetail,
  type ListFilter,
  Medha,
  type WritePermissionsPolicy,
} from './engine.ts';
import { medhaHomeReadme } from './home-readme.ts';
import type { PreflightReport } from './maintenance.ts';
import {
  chooseEngine,
  type EngineKind,
  type EnginePort,
  EngineUnavailableError,
  extensionOptions,
  RustEngine,
  typescriptPort,
} from './rust-engine.ts';
import type { UpdaterRegistry } from './updaters.ts';

/**
 * Options for opening or connecting a MedhaClient to an existing or custom store.
 */
export interface ClientOpenOptions {
  /** Directory containing .medha/ (or current working directory by default). */
  readonly dir?: string | undefined;
  /** Explicit path to a sqlite database or state file. */
  readonly path?: string | undefined;
  /** Custom home directory path (overriding .medha). */
  readonly home?: string | undefined;
  /** Explicit pre-configured store instance. */
  readonly store?: StorePort | undefined;
  /** Default actor/author identifier for recorded episodes. */
  readonly actor?: string | undefined;
  /** Custom clock returning milliseconds timestamp (defaults to Date.now). */
  readonly clock?: (() => number) | undefined;
  /** Custom updaters registry. */
  readonly updaters?: UpdaterRegistry | undefined;
  /** Custom promotion policy. */
  readonly promotionPolicy?: PromotionPolicy | undefined;
  /** Optional sync port. */
  readonly sync?: SyncPort | undefined;
  /** Optional permissions policy. */
  readonly permissions?: WritePermissionsPolicy | undefined;
}

/**
 * Options for creating a Medha home on disk with {@link MedhaClient.init}.
 */
export interface ClientInitOptions extends Omit<ClientOpenOptions, 'path' | 'store'> {
  /** Storage backend for the new home. Default: `sqlite` (same as `medha init`). */
  readonly backend?: 'sqlite' | 'file' | undefined;
  /** Custom kinds to register, in addition to the built-in `rule`, `recipe` and `tool`. */
  readonly kinds?: readonly string[] | undefined;
  /** Kind specs (thresholds, recency, weighting) for built-in or custom kinds. */
  readonly kindSpecs?: readonly KindSpec[] | undefined;
  /** Custom signals to register, in addition to the canonical four. */
  readonly signalSpecs?: readonly SignalSpec[] | undefined;
  /** Restrict this home's engine to these namespaces (`medha init --namespace`). */
  readonly namespaceScope?: readonly string[] | undefined;
}

/**
 * Options for initializing an ephemeral in-memory MedhaClient.
 */
export interface ClientMemoryOptions {
  /** Default actor/author identifier for recorded episodes. */
  readonly actor?: string | undefined;
  /** Custom clock returning milliseconds timestamp (defaults to Date.now). */
  readonly clock?: (() => number) | undefined;
  /** Custom updaters registry. */
  readonly updaters?: UpdaterRegistry | undefined;
  /** Custom promotion policy. */
  readonly promotionPolicy?: PromotionPolicy | undefined;
  /** Custom kinds to register. */
  readonly kinds?: readonly string[] | undefined;
  /** Custom kind specs to register. */
  readonly kindSpecs?: readonly KindSpec[] | undefined;
  /** Custom signals to register. */
  readonly signalSpecs?: readonly SignalSpec[] | undefined;
}

/**
 * Options for defining a rule or pattern in memory.
 */
export interface DefineRuleOptions {
  readonly namespace?: string | undefined;
  readonly pattern?: string | undefined;
  readonly contextTargets?: ContextTargets | undefined;
  readonly schema?: Record<string, unknown> | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly author?: string | undefined;
  /** Whether to ensure the entity exists in the store projection immediately. Default: true. */
  readonly ensure?: boolean | undefined;
}

/**
 * Options for recording a signal or evidence.
 */
export interface SignalOptions {
  readonly actor?: string | undefined;
  readonly author?: string | undefined;
  readonly note?: string | undefined;
  readonly runRef?: string | undefined;
  readonly anchors?: readonly Anchor[] | undefined;
  readonly caseId?: string | undefined;
  /** Whether to create the entity on probation if unknown. Default: true. */
  readonly ensure?: boolean | undefined;
}

/**
 * Options for retrieving packed context.
 */
export interface ClientPackOptions {
  readonly budget?: number | undefined;
  readonly kind?: string | undefined;
  readonly namespace?: string | undefined;
  readonly ids?: readonly string[] | undefined;
  readonly explorationRatio?: number | undefined;
  readonly seed?: number | undefined;
  readonly minTrust?: number | undefined;
  readonly allowQuarantined?: boolean | undefined;
  readonly allowRetired?: boolean | undefined;
}

/**
 * Options for generating an LLM prompt pack string.
 */
export interface ClientPackPromptOptions extends ClientPackOptions {
  readonly header?: string | undefined;
  readonly emptyFallback?: string | undefined;
}

/**
 * Outcome of automated guard execution.
 */
export interface VerifyGuardOutcome {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly hint: EvidentialHint;
  readonly lifted: boolean;
}

/**
 * Aggregated store and health status.
 */
export interface ClientStatusReport {
  readonly initialized: boolean;
  readonly totalEntities: number;
  readonly totalEpisodes: number;
  readonly activeCount: number;
  readonly probationCount: number;
  readonly trustedCount: number;
  readonly quarantinedCount: number;
  readonly retiredCount: number;
  readonly driftCount: number;
  readonly pitfallCount: number;
  readonly preflight: PreflightReport;
}

/**
 * Context filter for selective context-aware packing.
 */
export interface ClientContextFilter {
  readonly files?: readonly string[] | undefined;
  readonly languages?: readonly string[] | undefined;
  readonly query?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
}

/**
 * Configuration options for an AgentSession.
 */
export interface AgentSessionOptions {
  readonly runRef?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly contextFilter?: ClientContextFilter | undefined;
}

function normalizeSignalName(name: string): string {
  const upper = name.trim().toUpperCase().replace(/[- ]/g, '_');
  if (
    upper === 'RULE_APPLIED' ||
    upper === 'HINT_ACCEPTED' ||
    upper === 'APPLIED' ||
    upper === 'ACCEPT' ||
    upper === 'ACCEPTED'
  ) {
    return 'APPLY';
  }
  if (
    upper === 'RULE_REJECTED' ||
    upper === 'HINT_REJECTED' ||
    upper === 'REJECTED' ||
    upper === 'REJECT'
  ) {
    return 'REJECT_RULE';
  }
  if (upper === 'REJECT_CONTEXT') {
    return 'REJECT_CONTEXT';
  }
  if (upper === 'SKIP' || upper === 'SKIPPED') {
    return 'SKIP';
  }
  return upper;
}

/**
 * Parses a string or EntityKey into an EntityKey object.
 * Accepts:
 * - "kind:namespace/id"
 * - "kind:id" (namespace = "")
 * - "namespace/id" (kind = "rule")
 * - "id" (kind = "rule", namespace = "")
 */
export function parseEntityKey(input: EntityKey | string): EntityKey {
  if (typeof input !== 'string') {
    return input;
  }
  const raw = input.trim();
  const colonIndex = raw.indexOf(':');
  if (colonIndex !== -1) {
    const kind = raw.slice(0, colonIndex);
    const rest = raw.slice(colonIndex + 1);
    const slashIndex = rest.indexOf('/');
    if (slashIndex !== -1) {
      return {
        kind,
        namespace: rest.slice(0, slashIndex),
        id: rest.slice(slashIndex + 1),
      };
    }
    return {
      kind,
      namespace: '',
      id: rest,
    };
  }
  const slashIndex = raw.indexOf('/');
  if (slashIndex !== -1) {
    return {
      kind: 'rule',
      namespace: raw.slice(0, slashIndex),
      id: raw.slice(slashIndex + 1),
    };
  }
  return {
    kind: 'rule',
    namespace: '',
    id: raw,
  };
}

function findMedhaHome(startDir: string, override?: string | undefined): string | null {
  if (override !== undefined) {
    const resolved = resolve(startDir, override);
    return existsSync(resolved) ? resolved : null;
  }
  let curr = resolve(startDir);
  while (true) {
    const candidate = join(curr, '.medha');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = resolve(curr, '..');
    if (parent === curr) {
      break;
    }
    curr = parent;
  }
  return null;
}

const CONFIG_SCHEMA_URL =
  'https://raw.githubusercontent.com/nimishph/medha/main/schemas/config.v1.json';

/** `.medha/.gitignore` for a home created by {@link MedhaClient.init}; mirrors `medha init`. */
function gitignoreFor(backend: 'sqlite' | 'file', storeFile: string): string {
  const local =
    backend === 'sqlite'
      ? [`${storeFile}-wal`, `${storeFile}-shm`, `${storeFile}-journal`]
      : [`${storeFile}.bak`, `${storeFile}.tmp`];
  return [
    '# Written by MedhaClient.init(). Safe to edit or delete.',
    '#',
    '# config.json is NOT listed here: it is the registry definition, meant to be committed.',
    '# The store is shared with `medha sync`, not ordinary commits.',
    storeFile,
    '',
    '# Local-only working files.',
    ...local,
    '',
  ].join('\n');
}

function resolvePath(homeDir: string, targetPath: string): string {
  if (isAbsolute(targetPath)) {
    return targetPath;
  }
  return resolve(homeDir, targetPath);
}

function typescriptOnly(member: string): EngineUnavailableError {
  return new EngineUnavailableError(
    `client.${member} is the TypeScript engine's; this client runs on the native engine`,
    {
      context: { member },
      hint: "use the client's own methods, or set MEDHA_ENGINE=typescript",
    },
  );
}

/**
 * MedhaClient: The primary developer-facing TypeScript SDK client for Medha.
 */
export class MedhaClient {
  readonly defaultActor: string | undefined;
  /** The engine this client runs on: the native engine (`rust`) or `typescript` (ADR-0002). */
  readonly engineKind: EngineKind;
  private readonly port: EnginePort;
  private readonly typescript: Medha | undefined;
  private readonly clock: () => number;

  constructor(
    engine: Medha | RustEngine,
    options: {
      readonly actor?: string | undefined;
      readonly clock?: (() => number) | undefined;
    } = {},
  ) {
    if (engine instanceof RustEngine) {
      this.port = engine;
      this.typescript = undefined;
    } else {
      this.port = typescriptPort(engine);
      this.typescript = engine;
    }
    this.engineKind = this.port.kind;
    this.defaultActor = options.actor;
    this.clock = options.clock ?? (() => Date.now());
  }

  /**
   * The TypeScript engine underneath. Not available when the client runs on the native engine
   * (`engineKind === 'rust'`): use the client's own methods, or set `MEDHA_ENGINE=typescript`.
   */
  get engine(): Medha {
    if (this.typescript === undefined) throw typescriptOnly('engine');
    return this.typescript;
  }

  /** Close the engine and its store. */
  async close(): Promise<void> {
    await this.port.close();
  }

  /**
   * Initialize an ephemeral in-memory Medha client.
   * Ideal for unit tests, transient agent memories, and evaluation scripts.
   */
  static async memory(options: ClientMemoryOptions = {}): Promise<MedhaClient> {
    const registries = {
      kinds: options.kinds ?? ['rule', 'recipe', 'tool'],
      signalSpecs: options.signalSpecs ?? CANONICAL_SIGNALS,
      anchorKinds: ['git', 'week'],
      ...(options.kindSpecs !== undefined ? { kindSpecs: options.kindSpecs } : {}),
    };
    if (chooseEngine(extensionOptions(options)) === 'rust') {
      return new MedhaClient(await RustEngine.memory(registries), {
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
    }
    const store = new MemoryStore({ registries });
    await store.open();
    const engine = new Medha({
      store,
      ...(options.updaters !== undefined ? { updaters: options.updaters } : {}),
      ...(options.promotionPolicy !== undefined
        ? { promotionPolicy: options.promotionPolicy }
        : {}),
    });
    return new MedhaClient(engine, {
      ...(options.actor !== undefined ? { actor: options.actor } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
  }

  /**
   * Create a Medha home on disk (the SDK counterpart of `medha init`) and open it.
   *
   * Writes `<dir>/.medha/config.json` (or `home`), the store, and a `.gitignore` that keeps the
   * store's data out of git while `config.json` stays committable. The result is a home the CLI,
   * the MCP server and {@link MedhaClient.open} all read.
   *
   * Idempotent: when the home already has a `config.json` it is opened as is. Passing registries
   * (`kinds`, `kindSpecs`, `signalSpecs`) or `namespaceScope` that differ from the existing
   * config is rejected rather than silently ignored; edit `config.json` to change them.
   */
  static async init(options: ClientInitOptions = {}): Promise<MedhaClient> {
    const startDir = resolve(options.dir ?? process.cwd());
    const home =
      options.home === undefined ? join(startDir, '.medha') : resolve(startDir, options.home);
    const configPath = join(home, 'config.json');
    const backend = options.backend ?? 'sqlite';
    if (backend !== 'sqlite' && backend !== 'file') {
      throw new InvalidArgumentError('backend', "'sqlite' or 'file'", backend);
    }
    const hostRegistries = {
      ...(options.kinds !== undefined ? { kinds: options.kinds } : {}),
      ...(options.kindSpecs !== undefined ? { kindSpecs: options.kindSpecs } : {}),
      ...(options.signalSpecs !== undefined ? { signalSpecs: options.signalSpecs } : {}),
    };
    // resolveRegistries reads `kinds` before `kindSpecs`, so a kind named only by a spec has to be
    // listed in `kinds` too or it would never be registered.
    // Built-in kinds, the canonical signals and the `week` anchor are always added by
    // resolveRegistries, matching `medha init`'s default registries.
    const requested = resolveRegistries({
      kinds: [...(options.kinds ?? []), ...(options.kindSpecs ?? []).map((spec) => spec.name)],
      signalSpecs: options.signalSpecs ?? [],
      anchorKinds: [],
      ...(options.kindSpecs !== undefined ? { kindSpecs: options.kindSpecs } : {}),
    });
    const scope =
      options.namespaceScope === undefined
        ? undefined
        : [...new Set(options.namespaceScope.map((n) => n.trim()).filter((n) => n !== ''))];
    if (scope !== undefined && scope.length === 0) {
      throw new InvalidArgumentError(
        'namespaceScope',
        'at least one non-empty namespace',
        options.namespaceScope,
      );
    }

    if (existsSync(configPath)) {
      const existing = JSON.parse(readFileSync(configPath, 'utf8')) as {
        readonly registries?: Parameters<typeof resolveRegistries>[0];
        readonly namespaceScope?: readonly string[];
      };
      const askedForRegistries = Object.keys(hostRegistries).length > 0;
      if (
        askedForRegistries &&
        canonicalJson(resolveRegistries(existing.registries)) !== canonicalJson(requested)
      ) {
        throw new InvalidArgumentError(
          'registries',
          `the registries already in ${configPath} (edit config.json to change them)`,
          hostRegistries,
        );
      }
      if (
        scope !== undefined &&
        canonicalJson([...(existing.namespaceScope ?? [])].sort()) !==
          canonicalJson([...scope].sort())
      ) {
        throw new InvalidArgumentError(
          'namespaceScope',
          `the namespaceScope already in ${configPath} (edit config.json to change it)`,
          options.namespaceScope,
        );
      }
      return MedhaClient.open({ ...options, dir: startDir, home });
    }

    const storeFile = backend === 'sqlite' ? 'store.sqlite' : 'state.jsonl';
    mkdirSync(home, { recursive: true });
    // Same on-disk shape as `medha init`: the store path is relative to the home so a committed
    // config.json resolves from any checkout location.
    const config = {
      $schema: CONFIG_SCHEMA_URL,
      layoutVersion: 1,
      backend,
      path: storeFile,
      ...(scope === undefined ? {} : { namespaceScope: scope }),
      registries: requested,
    };
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    const gitignorePath = join(home, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, gitignoreFor(backend, storeFile), 'utf8');
    }
    writeFileSync(join(home, 'README.md'), medhaHomeReadme(backend), 'utf8');
    return MedhaClient.open({ ...options, dir: startDir, home });
  }

  /**
   * Connect to or open a Medha engine home.
   * Automatically discovers `.medha/config.json` starting at `dir` (or cwd),
   * or binds directly to a given database path or StorePort.
   */
  static async open(options: ClientOpenOptions = {}): Promise<MedhaClient> {
    if (options.store !== undefined) {
      const engine = new Medha({
        store: options.store,
        ...(options.updaters !== undefined ? { updaters: options.updaters } : {}),
        ...(options.promotionPolicy !== undefined
          ? { promotionPolicy: options.promotionPolicy }
          : {}),
        ...(options.sync !== undefined ? { sync: options.sync } : {}),
        ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
      });
      return new MedhaClient(engine, {
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
    }

    if (
      options.path !== undefined &&
      (options.path.endsWith('.sqlite') || options.path.endsWith('.db'))
    ) {
      const store = new SQLiteStore({ path: options.path });
      await store.open();
      const engine = new Medha({
        store,
        ...(options.updaters !== undefined ? { updaters: options.updaters } : {}),
        ...(options.promotionPolicy !== undefined
          ? { promotionPolicy: options.promotionPolicy }
          : {}),
        ...(options.sync !== undefined ? { sync: options.sync } : {}),
        ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
      });
      return new MedhaClient(engine, {
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
    }

    const startDir = options.dir ?? process.cwd();
    const homeDir = findMedhaHome(startDir, options.home);
    if (homeDir === null) {
      throw new InvalidArgumentError(
        'dir',
        'a directory containing a valid .medha configuration',
        startDir,
        {
          hint: "initialize one with 'medha init' or use MedhaClient.memory() for an ephemeral store",
        },
      );
    }

    const configPath = join(homeDir, 'config.json');
    if (!existsSync(configPath)) {
      throw new InvalidArgumentError(
        'configPath',
        'an existing config.json in the medha home',
        configPath,
      );
    }

    if (chooseEngine(extensionOptions(options)) === 'rust') {
      // The native engine opens the home as the `medha` CLI does: same store, signing and scope.
      return new MedhaClient(await RustEngine.open(resolve(startDir), homeDir), {
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
    }

    const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'));
    const backend = rawConfig.backend ?? 'sqlite';
    let store: StorePort;

    if (backend === 'memory') {
      store = new MemoryStore(rawConfig.registries);
    } else if (backend === 'file') {
      // FilePolicyStore joins `document` and `backup` onto `dir`, so they must be bare file names:
      // passing the absolute path doubled it and made every write to a file-backend home fail.
      const docPath = resolvePath(homeDir, rawConfig.path ?? 'state.jsonl');
      store = new FilePolicyStore({
        dir: dirname(docPath),
        document: basename(docPath),
        backup: `${basename(docPath)}.bak`,
        registries: rawConfig.registries,
      });
    } else {
      const dbPath = resolvePath(homeDir, rawConfig.path ?? 'store.sqlite');
      store = new SQLiteStore({
        path: dbPath,
        registries: rawConfig.registries,
      });
    }

    if (
      rawConfig.namespaceScope !== undefined &&
      Array.isArray(rawConfig.namespaceScope) &&
      rawConfig.namespaceScope.length > 0
    ) {
      store = scopeStore(store, rawConfig.namespaceScope);
    }

    await store.open();
    const engine = new Medha({
      store,
      ...(options.updaters !== undefined ? { updaters: options.updaters } : {}),
      ...(options.promotionPolicy !== undefined
        ? { promotionPolicy: options.promotionPolicy }
        : {}),
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
      ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
    });

    return new MedhaClient(engine, {
      ...(options.actor !== undefined ? { actor: options.actor } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
  }

  /**
   * Wrap an existing Medha engine instance in a client.
   */
  static fromEngine(
    engine: Medha,
    options: {
      readonly actor?: string | undefined;
      readonly clock?: (() => number) | undefined;
    } = {},
  ): MedhaClient {
    return new MedhaClient(engine, options);
  }

  /** Current time in ms according to client clock. */
  now(): number {
    return this.clock();
  }

  /** Underlying storage port. */
  get store(): StorePort {
    if (this.typescript === undefined) throw typescriptOnly('store');
    return this.typescript.store;
  }

  /** Parse any string or EntityKey into an EntityKey. */
  parseKey(key: EntityKey | string): EntityKey {
    return parseEntityKey(key);
  }

  private context(): Context {
    return { now: this.now() };
  }

  /**
   * Define a new rule or pattern entity with metadata and context targets.
   */
  async defineRule(
    id: string,
    description: string,
    options: DefineRuleOptions = {},
  ): Promise<EntityDefinition> {
    const key = parseEntityKey({
      kind: 'rule',
      namespace: options.namespace ?? '',
      id,
    });
    const definition: EntityDefinition = {
      title: id,
      rationale: description,
      ...(options.contextTargets !== undefined ? { contextTargets: options.contextTargets } : {}),
      ...(options.schema !== undefined ? { schema: options.schema } : {}),
      ...(options.tags !== undefined ? { tags: options.tags } : {}),
    };
    const author = options.author ?? this.defaultActor;
    await this.port.define(key, definition, this.context(), author !== undefined ? { author } : {});
    if (options.ensure !== false) {
      await this.port.record(key, 'APPLY', this.context(), {
        ensure: true,
        ...(author !== undefined ? { author } : {}),
        note: 'Initial definition',
      });
    }
    return definition;
  }

  /**
   * Attach a formal definition to an entity key.
   */
  async define(
    key: EntityKey | string,
    definition: EntityDefinition,
    options: { readonly author?: string | undefined } = {},
  ): Promise<void> {
    const author = options.author ?? this.defaultActor;
    await this.port.define(
      this.parseKey(key),
      definition,
      this.context(),
      author !== undefined ? { author } : {},
    );
  }

  /**
   * Get an entity state by key.
   */
  async get(key: EntityKey | string): Promise<EntityState | undefined> {
    return this.port.get(this.parseKey(key));
  }

  /**
   * Inspect an entity's trust score, status, thresholds, and evidence breakdown.
   */
  async show(key: EntityKey | string): Promise<EntityDetail> {
    return this.port.show(this.parseKey(key), this.context());
  }

  /**
   * List entity states in the store.
   */
  async list(): Promise<readonly EntityState[]> {
    return this.port.states();
  }

  /**
   * List evidential hints matching an optional filter.
   */
  async listHints(filter: ListFilter = {}): Promise<readonly EvidentialHint[]> {
    const page = await this.port.list(filter, this.context());
    return page.items;
  }

  /**
   * Record an empirical signal into memory.
   */
  async recordSignal(
    key: EntityKey | string,
    signal: string,
    options: SignalOptions = {},
  ): Promise<EvidentialHint> {
    const parsedKey = this.parseKey(key);
    const resolvedSignal = normalizeSignalName(signal);
    const author = options.author ?? options.actor ?? this.defaultActor;
    const res = await this.port.record(parsedKey, resolvedSignal, this.context(), {
      ensure: options.ensure ?? true,
      ...(author !== undefined ? { author } : {}),
      ...(options.runRef !== undefined ? { runRef: options.runRef } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
      ...(options.anchors !== undefined && options.anchors.length > 0
        ? { anchor: options.anchors[0] }
        : {}),
      ...(options.caseId !== undefined ? { caseId: options.caseId } : {}),
    });
    return res.hint;
  }

  /**
   * Record positive empirical feedback: an agent applied or followed the entity.
   */
  async recordAcceptance(
    key: EntityKey | string,
    options: SignalOptions = {},
  ): Promise<EvidentialHint> {
    return this.recordSignal(key, 'APPLY', options);
  }

  /**
   * Record negative empirical feedback: an agent or user rejected the entity.
   */
  async recordRejection(
    key: EntityKey | string,
    options: SignalOptions = {},
  ): Promise<EvidentialHint> {
    return this.recordSignal(key, 'REJECT_RULE', options);
  }

  /**
   * Record an automated test or check guard outcome into evidential memory.
   *
   * Without `guard`, the report counts against the entity's current guard kind. An entity with no
   * guard yet would store it against kind `none` and change nothing, so that is refused, as
   * `medha guard` refuses it: name the check that ran.
   */
  async recordGuard(input: {
    readonly key: EntityKey | string;
    readonly ok: boolean;
    readonly guard?: string | undefined;
    readonly author?: string | undefined;
    readonly note?: string | undefined;
    readonly runRef?: string | undefined;
  }): Promise<EvidentialHint> {
    const parsedKey = this.parseKey(input.key);
    if (input.guard === undefined || input.guard.trim() === '') {
      const current = (await this.port.hints([parsedKey], this.context())).get(
        entityKeyString(parsedKey),
      );
      // G is 0.5 exactly when the guard kind is `none` (guardFactor, model §4.1).
      if (current === undefined || current.components.guard === guardFactor(newGuard())) {
        throw new InvalidArgumentError(
          'guard',
          'a guard kind (e.g. ci, review, tests)',
          undefined,
          {
            hint:
              `${entityKeyString(parsedKey)} has no guard yet, so a report without a guard kind ` +
              'would not count. Pass guard: <kind> naming the check that ran.',
          },
        );
      }
    }
    const author = input.author ?? this.defaultActor;
    return this.port.reportGuard(
      parsedKey,
      {
        ok: input.ok,
        ...(input.guard !== undefined ? { kind: input.guard } : {}),
        ...(author !== undefined ? { author } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.runRef !== undefined ? { runRef: input.runRef } : {}),
      },
      this.context(),
    );
  }

  /**
   * Run a shell command to verify a guard, automatically recording the outcome into memory.
   */
  async verifyGuard(
    guardKey: EntityKey | string,
    command: string,
    options: {
      readonly cwd?: string | undefined;
      readonly author?: string | undefined;
      readonly note?: string | undefined;
      readonly guard?: string | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ): Promise<VerifyGuardOutcome> {
    const key = this.parseKey(guardKey);
    const guardName = options.guard ?? key.id;
    const res = spawnSync(command, {
      shell: true,
      encoding: 'utf8',
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 30000,
    });
    const passed = res.status === 0;
    const author = options.author ?? this.defaultActor;
    const note =
      options.note ??
      `verify_guard: ${command} (${passed ? 'passed' : `failed exit ${res.status ?? -1}`})`;
    const hint = await this.recordGuard({
      key,
      ok: passed,
      guard: guardName,
      ...(author !== undefined ? { author } : {}),
      note,
    });
    return {
      passed,
      exitCode: res.status ?? -1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      hint,
      lifted: passed && hint.status !== 'quarantined',
    };
  }

  /**
   * Retrieve a deterministic evidential pack of entities fitting within a token budget.
   */
  async pack(options: ClientPackOptions = {}): Promise<PackOutcome> {
    return this.port.pack(
      {
        budget: options.budget ?? 2000,
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
        ...(options.ids !== undefined ? { ids: options.ids } : {}),
        ...(options.explorationRatio !== undefined
          ? { explorationRatio: options.explorationRatio }
          : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.minTrust !== undefined ? { minTrust: options.minTrust } : {}),
        ...(options.allowQuarantined !== undefined
          ? { allowQuarantined: options.allowQuarantined }
          : {}),
        ...(options.allowRetired !== undefined ? { allowRetired: options.allowRetired } : {}),
      },
      this.context(),
    );
  }

  /**
   * Retrieve evidential context formatted as a markdown prompt section ready to inject into LLMs.
   */
  async packPrompt(options: ClientPackPromptOptions = {}): Promise<string> {
    const outcome = await this.pack(options);
    if (outcome.selected.length === 0) {
      return options.emptyFallback ?? '';
    }
    const lines: string[] = [];
    lines.push(options.header ?? '### Evidential Memory & Guiding Rules');
    lines.push('The following guiding patterns and rules have empirical backing:');
    for (const item of outcome.selected) {
      const ns = item.key.namespace.length > 0 ? `${item.key.namespace}/` : '';
      const keyStr = `${item.key.kind}:${ns}${item.key.id}`;
      const trustStr =
        item.hint !== undefined
          ? `trust: ${round6(item.hint.trustScore).toFixed(2)}, status: ${item.hint.status}`
          : '';
      lines.push(`- [${keyStr}] (${trustStr})`);
    }
    return lines.join('\n');
  }

  /**
   * Query rules and hints matching context targets (active files, languages, keywords).
   */
  async hintsForContext(
    filter: ClientContextFilter,
    options: {
      readonly budget?: number | undefined;
      readonly kind?: string | undefined;
      readonly namespace?: string | undefined;
    } = {},
  ): Promise<PackOutcome> {
    const query =
      filter.query ??
      (filter.keywords !== undefined && filter.keywords.length > 0
        ? filter.keywords.join(' ')
        : undefined);
    const contextFilter: ContextFilter = {
      ...(filter.files !== undefined ? { files: filter.files } : {}),
      ...(filter.languages !== undefined ? { languages: filter.languages } : {}),
      ...(query !== undefined ? { query } : {}),
    };
    return this.port.hintsForContext(
      contextFilter,
      {
        ...(options.budget !== undefined ? { budget: options.budget } : {}),
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
      },
      this.context(),
    );
  }

  /**
   * Detect anti-patterns and high-failure traps via negative-evidence radar.
   */
  async detectPitfalls(
    options: {
      readonly kind?: string | undefined;
      readonly namespace?: string | undefined;
      readonly minFailures?: number | undefined;
      readonly limit?: number | undefined;
    } = {},
  ): Promise<readonly Pitfall[]> {
    return this.port.detectPitfalls(
      {
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
        ...(options.minFailures !== undefined ? { minFailures: options.minFailures } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      },
      this.context(),
    );
  }

  /**
   * Distill patterns from an execution trajectory.
   */
  async distill(
    trajectory: TrajectoryEvidence,
    options: { readonly autoFile?: boolean | undefined } = {},
  ): Promise<{ readonly proposals: readonly Proposal[]; readonly filedCount: number }> {
    return this.port.distillTrajectory(
      trajectory,
      {
        ...(options.autoFile !== undefined ? { autoFile: options.autoFile } : {}),
      },
      this.context(),
    );
  }

  /**
   * Evaluate convergence gates for an entity.
   */
  async evaluateGates(key: EntityKey | string): Promise<readonly Gate[] | undefined> {
    const rep = await this.show(key);
    return rep.gates;
  }

  /**
   * PolicyLatch (medha-534):
   * Regulated agent compliance & human gatekeeper via decision trees and requireHumanFor.
   */
  async policyLatch(
    input: Omit<PolicyLatchInput, 'key'> & { readonly key: EntityKey | string },
    options: { readonly now?: number | undefined } = {},
  ): Promise<PolicyLatchOutcome> {
    const key = typeof input.key === 'string' ? this.parseKey(input.key) : input.key;
    const ctx =
      options.now !== undefined ? { ...this.context(), now: options.now } : this.context();
    return this.port.policyLatch({ ...input, key }, ctx);
  }

  /**
   * Aggregate overall store status, health, and distribution.
   */
  async status(): Promise<ClientStatusReport> {
    const ctx = this.context();
    const preflight = await this.port.preflight(ctx);
    const states = await this.port.states();
    let activeCount = 0;
    let probationCount = 0;
    let trustedCount = 0;
    let quarantinedCount = 0;
    let retiredCount = 0;
    let driftCount = 0;

    for (const state of states) {
      const rep = await this.port.show(state.key, ctx);
      switch (rep.hint.status) {
        case 'active':
          activeCount++;
          break;
        case 'probation':
          probationCount++;
          break;
        case 'trusted':
          trustedCount++;
          break;
        case 'quarantined':
          quarantinedCount++;
          break;
        case 'retired':
          retiredCount++;
          break;
      }
      if (rep.hint.temporal.isDrifting) {
        driftCount++;
      }
    }

    const pitfalls = await this.detectPitfalls();

    return {
      initialized: preflight.status === 'ok',
      totalEntities: states.length,
      totalEpisodes: preflight.episodeCount,
      activeCount,
      probationCount,
      trustedCount,
      quarantinedCount,
      retiredCount,
      driftCount,
      pitfallCount: pitfalls.length,
      preflight,
    };
  }

  /**
   * Create an agent-scoped session client.
   */
  session(agentId: string, options: AgentSessionOptions = {}): AgentSession {
    return new AgentSession(this, agentId, options);
  }
}

/**
 * AgentSession: Scoped agent workflow client.
 * Automatically attaches agent authorship, run references, and contextual tagging.
 */
export class AgentSession {
  readonly client: MedhaClient;
  readonly agentId: string;
  readonly runRef?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly defaultFilter?: ClientContextFilter | undefined;

  constructor(client: MedhaClient, agentId: string, options: AgentSessionOptions = {}) {
    this.client = client;
    this.agentId = agentId;
    this.runRef = options.runRef;
    this.tags = options.tags;
    this.defaultFilter = options.contextFilter;
  }

  /** Query hints matching active context targets. */
  async hintsForContext(filter?: ClientContextFilter | undefined): Promise<PackOutcome> {
    const effective = filter ?? this.defaultFilter ?? {};
    return this.client.hintsForContext(effective);
  }

  /** Retrieve packed context within budget. */
  async pack(options: ClientPackOptions = {}): Promise<PackOutcome> {
    return this.client.pack(options);
  }

  /** Format packed rules as LLM prompt section. */
  async packPrompt(options: ClientPackPromptOptions = {}): Promise<string> {
    return this.client.packPrompt(options);
  }

  /** Record rule acceptance. */
  async accept(key: EntityKey | string, note?: string | undefined): Promise<EvidentialHint> {
    return this.client.recordAcceptance(key, {
      actor: this.agentId,
      ...(this.runRef !== undefined ? { runRef: this.runRef } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /** Record rule rejection. */
  async reject(key: EntityKey | string, note?: string | undefined): Promise<EvidentialHint> {
    return this.client.recordRejection(key, {
      actor: this.agentId,
      ...(this.runRef !== undefined ? { runRef: this.runRef } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /** Record arbitrary empirical signal. */
  async recordSignal(
    key: EntityKey | string,
    signal: string,
    note?: string | undefined,
  ): Promise<EvidentialHint> {
    return this.client.recordSignal(key, signal, {
      actor: this.agentId,
      ...(this.runRef !== undefined ? { runRef: this.runRef } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /** Record an automated guard test result. */
  async recordGuard(
    guard: string,
    passed: boolean,
    key?: EntityKey | string | undefined,
    note?: string | undefined,
  ): Promise<EvidentialHint> {
    const targetKey = key ?? { kind: 'rule', namespace: '', id: guard };
    return this.client.recordGuard({
      key: targetKey,
      ok: passed,
      guard,
      author: this.agentId,
      ...(this.runRef !== undefined ? { runRef: this.runRef } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /** Execute a shell command to verify a guard. */
  async verifyGuard(
    guardKey: EntityKey | string,
    command: string,
    options: {
      readonly cwd?: string | undefined;
      readonly timeoutMs?: number | undefined;
      readonly note?: string | undefined;
    } = {},
  ): Promise<VerifyGuardOutcome> {
    return this.client.verifyGuard(guardKey, command, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
      author: this.agentId,
    });
  }

  /** Distill patterns from a trajectory under this agent's identity. */
  async distill(
    trajectory: TrajectoryEvidence,
  ): Promise<{ readonly proposals: readonly Proposal[]; readonly filedCount: number }> {
    return this.client.distill(trajectory, { autoFile: true });
  }

  /** Check regulated policy compliance and human gatekeeper rules under this agent's identity. */
  async policyLatch(
    input: Omit<PolicyLatchInput, 'key' | 'author'> & {
      readonly key: EntityKey | string;
      readonly author?: string | undefined;
    },
  ): Promise<PolicyLatchOutcome> {
    return this.client.policyLatch({
      ...input,
      author: input.author ?? `agent:${this.agentId}`,
    });
  }
}
