import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { type WorktreeLister, realWorktreeLister } from "../adapters/git-worktrees.ts";
import { type HerdrTuiRunner, defaultRunHerdrTui } from "../adapters/herdr-tui.ts";
import { type HerdrCoreRunner, defaultRunHerdrCore } from "../adapters/herdr-core.ts";
import { type ConfigBackend, realConfigBackend } from "../core/config-backend.ts";
import { instrumentBackend, liftBackend, type Lifted } from "./instrument.ts";

/**
 * jade's services: git, the filesystem, jade.json, git discovery (clones
 * before a hub), worktree listing, herdr-tui and herdr-core.
 *
 * Each one is the existing Promise backend (adapters/*, core/config-backend)
 * seen two ways:
 *
 * - its methods as Effects (`const git = yield* Git; yield* git.status(path)`),
 *   each a span and a count, failing with a typed `BackendError`;
 * - `.backend`, the same backend as a Promise object, instrumented, to hand to
 *   core functions that take one (`resolveNavigation(args, { git: git.backend })`).
 *
 * `layer` is the real implementation. `layerFrom(backend)` puts any backend,
 * such as a test's mock, behind the same service, which is how commands keep
 * their injectable factories (`makeListCommand(mockGit, ...)`).
 */

export type BackendService<T> = Lifted<T> & {
  /** The backend as Promises, instrumented: pass this to core functions */
  readonly backend: T;
};

function service<T extends object>(name: string, backend: T): BackendService<T> {
  return { ...liftBackend(name, backend), backend: instrumentBackend(name, backend) };
}

export class Git extends Context.Service<Git, BackendService<GitBackend>>()("jade/Git") {
  static readonly layer = Layer.sync(Git, () => service("git", realGitBackend));
  static layerFrom(backend: GitBackend) {
    return Layer.succeed(Git, service("git", backend));
  }
}

export class Files extends Context.Service<Files, BackendService<FileSystemBackend>>()("jade/Files") {
  static readonly layer = Layer.sync(Files, () => service("fs", realFileSystemBackend));
  static layerFrom(backend: FileSystemBackend) {
    return Layer.succeed(Files, service("fs", backend));
  }
}

export class Config extends Context.Service<Config, BackendService<ConfigBackend>>()("jade/Config") {
  static readonly layer = Layer.sync(Config, () => service("config", realConfigBackend));
  static layerFrom(backend: ConfigBackend) {
    return Layer.succeed(Config, service("config", backend));
  }
}

export class GitDiscovery extends Context.Service<GitDiscovery, BackendService<GitDiscoveryBackend>>()(
  "jade/GitDiscovery"
) {
  static readonly layer = Layer.sync(GitDiscovery, () => service("discovery", realGitDiscoveryBackend));
  static layerFrom(backend: GitDiscoveryBackend) {
    return Layer.succeed(GitDiscovery, service("discovery", backend));
  }
}

/** A function-shaped backend (one call) as a service with a `run` method */
interface Runner<A extends unknown[], R> {
  run(...args: A): Promise<R>;
}

export class Worktrees extends Context.Service<Worktrees, BackendService<Runner<[string], Awaited<ReturnType<WorktreeLister>>>> & {
  /** The lister as the plain function core code takes */
  readonly lister: WorktreeLister;
}>()("jade/Worktrees") {
  static readonly layer = Layer.sync(Worktrees, () => Worktrees.make(realWorktreeLister));
  static layerFrom(lister: WorktreeLister) {
    return Layer.succeed(Worktrees, Worktrees.make(lister));
  }
  private static make(lister: WorktreeLister) {
    const s = service("worktrees", { run: (bare: string) => lister(bare) });
    return { ...s, lister: (bare: string) => s.backend.run(bare) };
  }
}

export class HerdrTui extends Context.Service<HerdrTui, BackendService<Runner<[string[]], string>> & {
  readonly runner: HerdrTuiRunner;
}>()("jade/HerdrTui") {
  static readonly layer = Layer.sync(HerdrTui, () => HerdrTui.make(defaultRunHerdrTui));
  static layerFrom(runner: HerdrTuiRunner) {
    return Layer.succeed(HerdrTui, HerdrTui.make(runner));
  }
  private static make(runner: HerdrTuiRunner) {
    const s = service("herdr-tui", { run: (args: string[]) => runner(args) });
    return { ...s, runner: (args: string[]) => s.backend.run(args) };
  }
}

/** @public */
export class HerdrCore extends Context.Service<HerdrCore, BackendService<
  Runner<[string[]], Awaited<ReturnType<HerdrCoreRunner>>>
> & {
  readonly runner: HerdrCoreRunner;
}>()("jade/HerdrCore") {
  static readonly layer = Layer.sync(HerdrCore, () => HerdrCore.make(defaultRunHerdrCore));
  static layerFrom(runner: HerdrCoreRunner) {
    return Layer.succeed(HerdrCore, HerdrCore.make(runner));
  }
  private static make(runner: HerdrCoreRunner) {
    const s = service("herdr-core", { run: (args: string[]) => runner(args) });
    return { ...s, runner: (args: string[]) => s.backend.run(args) };
  }
}

/**
 * The directory a command treats as "here"; tests and MCP set it instead of
 * chdir. `servicesLayer` always provides it, read when the run starts (a
 * Reference's default is computed once per process, so it isn't relied on).
 */
export const CurrentDirectory = Context.Reference<string>("jade/CurrentDirectory", {
  defaultValue: () => process.cwd(),
});

/** Every jade service */
export type JadeServices = Git | Files | Config | GitDiscovery | Worktrees | HerdrTui | HerdrCore;

/** Backends to use in place of the real ones (tests, MCP, embedding) */
export interface JadeBackends {
  git?: GitBackend;
  fs?: FileSystemBackend;
  config?: ConfigBackend;
  discovery?: GitDiscoveryBackend;
  listWorktrees?: WorktreeLister;
  herdrTui?: HerdrTuiRunner;
  herdrCore?: HerdrCoreRunner;
  /** "Here", for resolving the hub and current workspace */
  cwd?: string;
}

/** Every service, real unless `backends` names a replacement */
export function servicesLayer(backends: JadeBackends = {}): Layer.Layer<JadeServices> {
  const layers = Layer.mergeAll(
    backends.git ? Git.layerFrom(backends.git) : Git.layer,
    backends.fs ? Files.layerFrom(backends.fs) : Files.layer,
    backends.config ? Config.layerFrom(backends.config) : Config.layer,
    backends.discovery ? GitDiscovery.layerFrom(backends.discovery) : GitDiscovery.layer,
    backends.listWorktrees ? Worktrees.layerFrom(backends.listWorktrees) : Worktrees.layer,
    backends.herdrTui ? HerdrTui.layerFrom(backends.herdrTui) : HerdrTui.layer,
    backends.herdrCore ? HerdrCore.layerFrom(backends.herdrCore) : HerdrCore.layer
  );
  return Layer.merge(
    layers,
    Layer.sync(CurrentDirectory, () => backends.cwd ?? process.cwd())
  );
}
