import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import type { FileSystemBackend } from "../cli/src/adapters/fs-backend.ts";
import type { GitBackend } from "../cli/src/adapters/git-backend.ts";
import type { GitDiscoveryBackend } from "../cli/src/adapters/git-discovery.ts";
import type { WorktreeLister } from "../cli/src/adapters/git-worktrees.ts";
import type { ConfigBackend } from "../cli/src/core/config-backend.ts";
import { Config, Files, fromPromise, Git, GitDiscovery, servicesLayer, Worktrees } from "../cli/src/runtime/index.ts";
import { adopt } from "./adopt.ts";
import { type ToolError, toToolError } from "./errors.ts";
import { newWorkspace } from "./new.ts";
import { context, doctor, list, status } from "./reports.ts";

/** The configured directory and the backends to use there, traced and cancelled with the call. */
export interface Project {
  cwd: string;
  git: GitBackend;
  fs: FileSystemBackend;
  config: ConfigBackend;
  discovery: GitDiscoveryBackend;
  listWorktrees: WorktreeLister;
}

/** The promise-based Jade operations behind the tools. Tests pass in fakes. */
export const jadeOperations = { context, list, status, doctor, adopt, newWorkspace };
export type JadeOperations = typeof jadeOperations;

/**
 * Run promise-based Jade code. Programs it spawns are traced under this call's
 * span and killed if the call is interrupted.
 */
function call<A>(run: () => Promise<A>): Effect.Effect<A, ToolError> {
  return fromPromise(run).pipe(Effect.catchDefect((cause) => Effect.fail(toToolError(cause))));
}

/** Jade for one configured directory. */
export class Jade extends Context.Service<Jade, {
  readonly context: Effect.Effect<object, ToolError>;
  list(apps?: readonly string[]): Effect.Effect<object, ToolError>;
  status(name?: string, summary?: boolean): Effect.Effect<object, ToolError>;
  doctor(name?: string, adopt?: boolean): Effect.Effect<object, ToolError>;
  adopt(name: string): Effect.Effect<object, ToolError>;
  newWorkspace(name: string, apps: string[]): Effect.Effect<object, ToolError>;
}>()("@jade/mcp/Jade") {
  static layer(directory: string, operations: JadeOperations = jadeOperations) {
    return Layer.effect(Jade, Effect.gen(function*() {
      // Serialize mutations so simultaneous calls don't overwrite each other's metadata.
      const mutations = yield* Semaphore.make(1);
      const project: Project = {
        cwd: directory,
        git: (yield* Git).backend,
        fs: (yield* Files).backend,
        config: (yield* Config).backend,
        discovery: (yield* GitDiscovery).backend,
        listWorktrees: (yield* Worktrees).lister,
      };

      // Cancelling works while a write is queued. Once it has started it runs to
      // the end, holding the permit, and shutdown waits for it.
      const write = <A>(run: () => Promise<A>) =>
        call(run).pipe(Effect.uninterruptible, mutations.withPermit);

      return Jade.of({
        context: call(() => operations.context(project)),
        list: (apps) => call(() => operations.list(project, apps)),
        status: (name, summary) => call(() => operations.status(project, name, summary)),
        doctor: (name, adopt) => call(() => operations.doctor(project, name, adopt)),
        adopt: (name) => write(() => operations.adopt(project, name)),
        newWorkspace: (name, apps) => write(() => operations.newWorkspace(project, name, apps)),
      });
    })).pipe(Layer.provide(servicesLayer({ cwd: directory })));
  }
}
