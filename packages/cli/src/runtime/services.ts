import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type GitBackend, realGitBackend } from "../adapters/git/backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git/discovery.ts";
import { type WorktreeLister, realWorktreeLister } from "../adapters/git/worktree-lister.ts";
import { type HerdrTuiRunner, defaultRunHerdrTui } from "../adapters/herdr-tui.ts";
import { type HerdrCoreRunner, defaultRunHerdrCore } from "../adapters/herdr-core.ts";
import { type ConfigBackend, realConfigBackend } from "../core/config-backend.ts";
import type { CallError } from "./errors.ts";
import { callPromise, instrumentBackend, liftBackend, type Lifted } from "./instrument.ts";

/**
 * jade's services: git, the filesystem, jade.json, git discovery (clones
 * before a hub), worktree listing, herdr-tui and herdr-core.
 *
 * Each is an existing Promise backend (adapters/*, core/config-backend), and a
 * program reaches it in one of two ways:
 *
 * - call it: `const git = yield* Git; yield* git.status(path)`. Each method is
 *   an Effect with a span and a count, failing with a typed `CallError`;
 * - call a core function that takes backends, through `core`, which hands
 *   them over as Promises: `yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs))`.
 *
 * `servicesLayer` provides them all, the real ones unless given others (a
 * test's mocks), which is how commands keep their injectable factories
 * (`makeListCommand(mockGit, ...)`).
 */

export class Git extends Context.Service<Git, Lifted<GitBackend>>()("jade/Git") {}
export class Files extends Context.Service<Files, Lifted<FileSystemBackend>>()("jade/Files") {}
export class Config extends Context.Service<Config, Lifted<ConfigBackend>>()("jade/Config") {}
export class GitDiscovery extends Context.Service<GitDiscovery, Lifted<GitDiscoveryBackend>>()("jade/GitDiscovery") {}

/** A function-shaped backend (one call) as a service with a `run` method */
interface Runner<F extends (...args: never[]) => unknown> {
  run(...args: Parameters<F>): ReturnType<F>;
}

export class Worktrees extends Context.Service<Worktrees, Lifted<Runner<WorktreeLister>>>()("jade/Worktrees") {}
export class HerdrTui extends Context.Service<HerdrTui, Lifted<Runner<HerdrTuiRunner>>>()("jade/HerdrTui") {}
/** @public */
export class HerdrCore extends Context.Service<HerdrCore, Lifted<Runner<HerdrCoreRunner>>>()("jade/HerdrCore") {}

/** The same backends as the Promises core functions take, traced under the call that uses them */
export interface PromiseBackends {
  readonly git: GitBackend;
  readonly fs: FileSystemBackend;
  readonly config: ConfigBackend;
  readonly discovery: GitDiscoveryBackend;
  readonly listWorktrees: WorktreeLister;
  readonly herdrTui: HerdrTuiRunner;
  readonly herdrCore: HerdrCoreRunner;
}

/** What `core` hands to core functions */
export class Backends extends Context.Service<Backends, PromiseBackends>()("jade/Backends") {}

/**
 * The bridge to core: run a Promise-based core function as an Effect, in a
 * `core.<name>` span, with jade's backends to pass on. What it throws is a
 * typed `CallError`; leave it unhandled and the user sees the original error.
 */
export const core = <A>(name: string, run: (b: PromiseBackends) => Promise<A>): Effect.Effect<A, CallError, Backends> =>
  Effect.flatMap(Backends, (backends) => callPromise("core", name, () => run(backends)));

/**
 * The directory a command treats as "here"; tests and MCP set it instead of
 * chdir. `servicesLayer` always provides it, read when the run starts (a
 * Reference's default is computed once per process, so it isn't relied on).
 */
export const CurrentDirectory = Context.Reference<string>("jade/CurrentDirectory", {
  defaultValue: () => process.cwd(),
});

/** Every jade service */
export type JadeServices = Git | Files | Config | GitDiscovery | Worktrees | HerdrTui | HerdrCore | Backends;

/** Backends to use in place of the real ones (tests, MCP, embedding) */
export interface JadeBackends extends Partial<PromiseBackends> {
  /** "Here", for resolving the hub and current workspace */
  cwd?: string;
}

/** Every service, real unless `backends` names a replacement */
export function servicesLayer(backends: JadeBackends = {}): Layer.Layer<JadeServices> {
  return Layer.syncContext(() => {
    const git = backends.git ?? realGitBackend;
    const fs = backends.fs ?? realFileSystemBackend;
    const config = backends.config ?? realConfigBackend;
    const discovery = backends.discovery ?? realGitDiscoveryBackend;
    const worktrees: Runner<WorktreeLister> = { run: backends.listWorktrees ?? realWorktreeLister };
    const herdrTui: Runner<HerdrTuiRunner> = { run: backends.herdrTui ?? defaultRunHerdrTui };
    const herdrCore: Runner<HerdrCoreRunner> = { run: backends.herdrCore ?? defaultRunHerdrCore };
    return Context.make(Git, liftBackend("git", git)).pipe(
      Context.add(Files, liftBackend("fs", fs)),
      Context.add(Config, liftBackend("config", config)),
      Context.add(GitDiscovery, liftBackend("discovery", discovery)),
      Context.add(Worktrees, liftBackend("worktrees", worktrees)),
      Context.add(HerdrTui, liftBackend("herdr-tui", herdrTui)),
      Context.add(HerdrCore, liftBackend("herdr-core", herdrCore)),
      Context.add(Backends, {
        git: instrumentBackend("git", git),
        fs: instrumentBackend("fs", fs),
        config: instrumentBackend("config", config),
        discovery: instrumentBackend("discovery", discovery),
        listWorktrees: instrumentBackend("worktrees", worktrees).run,
        herdrTui: instrumentBackend("herdr-tui", herdrTui).run,
        herdrCore: instrumentBackend("herdr-core", herdrCore).run,
      }),
      Context.add(CurrentDirectory, backends.cwd ?? process.cwd())
    );
  });
}
