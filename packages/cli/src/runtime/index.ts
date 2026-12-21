/**
 * jade's Effect runtime, for anything that embeds jade (the MCP server,
 * scripts, tests). Import from here, not the files behind it.
 *
 *   import * as Effect from "effect/Effect";
 *   import { Git, runJade } from "../cli/src/runtime/index.ts";
 *
 *   const branch = await runJade(
 *     Effect.gen(function* () {
 *       const git = yield* Git;
 *       return yield* git.currentBranch(path);
 *     }),
 *     { signal: request.signal }
 *   );
 *
 * The contract:
 * - `runJade(program, { backends?, signal?, env? })` resolves with the value or
 *   rejects with the typed error (`_tag`: CommandFailed, BackendError,
 *   ProcessFailed, HubNotFound, ConfigError), or an AbortError when `signal`
 *   cancelled it (child processes are killed). `runJadeExit` gives the Exit.
 * - Each run builds its services and closes them before it returns; there is
 *   no global state to set up or dispose.
 * - Logging is off unless JADE_LOG_LEVEL is set, and goes to stderr only, so
 *   an MCP server's stdout (its protocol channel) is never written to.
 * - Programs: the `*Effect` workflows below (list, status, doctor, workspace
 *   new/remove; each the command's work without its printing) and the
 *   services are the supported surface. The Promise functions MCP already imports
 *   (core/context.ts, commands/doctor.ts `doctorWorkspace`, ...) keep their
 *   signatures; called inside `runJade` they're traced under its span.
 */
export {
  /** @public */ BackendError,
  /** @public */ CommandFailed,
  /** @public */ ConfigError,
  /** @public */ HubNotFound,
  /** @public */ ProcessFailed,
  /** @public */ errorMessage,
  /** @public */ type JadeError,
} from "./errors.ts";
export {
  /** @public */ Config,
  /** @public */ CurrentDirectory,
  /** @public */ Files,
  /** @public */ Git,
  /** @public */ GitDiscovery,
  /** @public */ HerdrCore,
  /** @public */ HerdrTui,
  /** @public */ Worktrees,
  /** @public */ servicesLayer,
  /** @public */ type BackendService,
  /** @public */ type JadeBackends,
  /** @public */ type JadeServices,
} from "./services.ts";
export {
  /** @public */ fromPromise,
  /** @public */ jadeLayer,
  /** @public */ runJade,
  /** @public */ runJadeExit,
  /** @public */ type RunOptions,
} from "./runtime.ts";
export {
  /** @public */ logLevelFromEnv,
  /** @public */ loggingLayer,
  /** @public */ metrics,
  /** @public */ observabilityLayer,
  /** @public */ otlpEndpoint,
} from "./observability.ts";
export {
  /** @public */ runProcessEffect,
} from "../adapters/process.ts";
export {
  /** @public */ listEffect,
  /** @public */ type ListJson,
} from "../commands/list.ts";
export {
  /** @public */ statusEffect,
  /** @public */ statusReportEffect,
  /** @public */ statusJson,
  /** @public */ type StatusReport,
} from "../commands/status.ts";
export {
  /** @public */ doctorEffect,
  /** @public */ type DoctorReport,
} from "../commands/doctor.ts";
export {
  /** @public */ workspaceNewEffect,
  /** @public */ type WorkspaceNewArgs,
} from "../commands/workspace/new.ts";
export {
  /** @public */ workspaceRemoveEffect,
  /** @public */ type WorkspaceRemoveArgs,
} from "../commands/workspace/remove.ts";
