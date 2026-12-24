import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { Backends, core, type PromiseBackends, servicesLayer } from "../cli/src/runtime/index.ts";
import { adopt } from "./adopt.ts";
import { RequestError, type ToolError } from "./errors.ts";
import { newWorkspace } from "./new.ts";
import { context, doctor, list, status } from "./reports.ts";

/** The configured directory and the backends to use there, traced and cancelled with the call. */
export interface Project extends PromiseBackends {
  readonly cwd: string;
}

/** The promise-based Jade operations behind the tools. Tests pass in fakes. */
export const jadeOperations = { context, list, status, doctor, adopt, newWorkspace };
export type JadeOperations = typeof jadeOperations;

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
      const backends = yield* Backends;

      // Programs an operation spawns are traced under its call's span and
      // killed if the call is interrupted.
      const call = <A>(name: keyof JadeOperations, run: (project: Project) => Promise<A>): Effect.Effect<A, ToolError> =>
        core(name, (b) => run({ cwd: directory, ...b })).pipe(
          Effect.mapError((error) => error.cause instanceof RequestError ? error.cause : error),
          Effect.provideService(Backends, backends),
        );

      // Cancelling works while a write is queued. Once it has started it runs to
      // the end, holding the permit, and shutdown waits for it.
      const write = <A>(name: keyof JadeOperations, run: (project: Project) => Promise<A>) =>
        call(name, run).pipe(Effect.uninterruptible, mutations.withPermit);

      return Jade.of({
        context: call("context", (project) => operations.context(project)),
        list: (apps) => call("list", (project) => operations.list(project, apps)),
        status: (name, summary) => call("status", (project) => operations.status(project, name, summary)),
        doctor: (name, adopt) => call("doctor", (project) => operations.doctor(project, name, adopt)),
        adopt: (name) => write("adopt", (project) => operations.adopt(project, name)),
        newWorkspace: (name, apps) => write("newWorkspace", (project) => operations.newWorkspace(project, name, apps)),
      });
    })).pipe(Layer.provide(servicesLayer({ cwd: directory })));
  }
}
