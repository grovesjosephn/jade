import { basename, dirname, resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { GitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { type Home, type PreHubContext, type StandaloneWorkspace, isHomeClone } from "./context.ts";
import { isSafeGitOperand, isUsableName } from "./layout.ts";
import { deriveAppName, isRepoUrl } from "./repo-url.ts";
import { type StandaloneAppResult, createStandaloneWorkspace, planStandaloneWorkspace } from "./workspace-standalone.ts";
import { inWork } from "../runtime/run-context.ts";

/**
 * `jade add <repo>` before a hub: bring another repo into the current jade
 * workspace, which is how a workspace grows from one repo to several (the
 * parallel → multi move in docs/design/journey.md).
 *
 * The repo's home is a clone beside the workspace's other clones (the
 * workspace's parent directory), named:
 *
 * - by name: `web` means `<parent>/web`, which must already be a clone;
 * - by path: `../web`, the same clone spelled as a path;
 * - by URL: cloned to `<parent>/<name>` first (`--name` picks the name).
 *
 * The repo gets a worktree at `<workspace>/<name>/` on the workspace's branch
 * (new from its default branch, or the existing branch of that name).
 */

export interface StandaloneAddRequest {
  /** What the person typed: a name, a path, or a URL */
  input: string;
  /** With a URL: the directory name for the new clone */
  name?: string;
  /** Where the command runs (canonical) */
  cwd: string;
  /** "name" accepts only a sibling clone's name (`jade workspace add --repo`) */
  accept: "any" | "name";
}

export type StandaloneAddPlan =
  | {
      ok: true;
      workspace: StandaloneWorkspace;
      /** The repo's directory name, also its directory in the workspace */
      name: string;
      /** The home clone: already there, or to be cloned from `url` */
      home: string;
      url: string | null;
    }
  | { ok: false; reason: string };

const isPath = (input: string) => input.startsWith("/") || input.startsWith("./") || input.startsWith("../");

/** Work out which clone to add and check it, writing nothing */
export async function planStandaloneAdd(
  context: PreHubContext,
  request: StandaloneAddRequest,
  deps: { fs: FileSystemBackend; discovery: GitDiscoveryBackend }
): Promise<StandaloneAddPlan> {
  const workspace = context.current;
  if (!workspace) {
    return {
      ok: false,
      reason:
        `'jade add' puts a repo into the current workspace; run it inside one.\n` +
        `  Make a workspace with 'jade new <name>' (in a folder of clones, '--apps a,b' picks several).`,
    };
  }
  const parent = dirname(workspace.path);
  const { input } = request;

  let name: string;
  let home: string;
  let url: string | null = null;

  if (isPath(input)) {
    if (request.name !== undefined) return { ok: false, reason: `--name only applies when cloning from a URL` };
    home = await deps.discovery.canonical(resolve(request.cwd, input));
    name = basename(home);
    if (dirname(home) !== parent) {
      return {
        ok: false,
        reason: `${home} isn't beside this workspace's clones. A repo added here needs its clone in ${parent}.`,
      };
    }
  } else if (isRepoUrl(input)) {
    if (request.accept === "name") {
      return { ok: false, reason: `--repo takes the name of a clone in ${parent}; to clone a URL, use 'jade add <url>'` };
    }
    if (!isSafeGitOperand(input)) return { ok: false, reason: `'${input}' isn't a usable URL` };
    const derived = request.name ?? deriveAppName(input);
    if (!derived) return { ok: false, reason: `Can't tell a name from that URL; pass --name <name>` };
    name = derived;
    if (!isUsableName(name)) {
      return { ok: false, reason: `'${name}' isn't a usable name. Pass --name <name> (letters, digits, '.', '_' and '-').` };
    }
    home = resolve(parent, name);
    if (await deps.fs.pathExists(home)) {
      return {
        ok: false,
        reason: `${home} already exists. If it's the clone you mean, run 'jade add ${name}'; otherwise pick another --name.`,
      };
    }
    url = input;
  } else {
    if (request.name !== undefined) return { ok: false, reason: `--name only applies when cloning from a URL` };
    if (!isUsableName(input)) return { ok: false, reason: `'${input}' isn't a usable repo name` };
    name = input;
    home = resolve(parent, name);
    if (!(await deps.fs.pathExists(home))) {
      return {
        ok: false,
        reason:
          `No clone named '${name}' in ${parent}.` +
          (request.accept === "any" ? `\n  To clone one there, pass its URL: jade add <url>` : ""),
      };
    }
  }

  if (url === null && !(await isHomeClone(home, { fs: deps.fs, git: deps.discovery }))) {
    return {
      ok: false,
      reason: `${home} isn't a clone jade can use (it's another workspace, a worktree, a bare repo, or not a repo).`,
    };
  }
  if (await deps.fs.pathExists(resolve(workspace.path, name))) {
    return { ok: false, reason: `'${name}' is already in workspace '${workspace.name}'` };
  }
  return { ok: true, workspace, name, home, url };
}

export type StandaloneAddResult =
  | { ok: true; app: Extract<StandaloneAppResult, { status: "added" }>; cloned: boolean }
  /** `cloned`: the clone was made (and kept) before the failure */
  | { ok: false; reason: string; cloned: boolean };

/**
 * Carry out the plan: clone first when it names a URL, then add the worktree
 * through the same code as `jade new` (marker updated, `.env` copied). A clone
 * made here is kept even if the worktree then fails: it's an ordinary clone.
 */
export async function addToStandaloneWorkspace(
  plan: Extract<StandaloneAddPlan, { ok: true }>,
  deps: { git: GitBackend; fs: FileSystemBackend; discovery: GitDiscoveryBackend },
  onCloned: () => void = () => {}
): Promise<StandaloneAddResult> {
  let cloned = false;
  if (plan.url !== null) {
    try {
      const { url } = plan;
      await inWork({ app: plan.name }, () => deps.git.cloneRepo(url, plan.home));
    } catch (error) {
      return { ok: false, reason: `Couldn't clone: ${error instanceof Error ? error.message : String(error)}`, cloned };
    }
    cloned = true;
    onCloned();
  }

  const defaultBranch = await inWork({ app: plan.name }, () => deps.discovery.defaultBranch(plan.home));
  const home: Home = { name: plan.name, path: plan.home, defaultBranch };
  if (!home.defaultBranch) {
    return {
      ok: false,
      reason:
        `Can't find ${plan.home}'s default branch (no origin/HEAD, main or master).\n` +
        `  If it has an origin, 'git -C ${plan.home} remote set-head origin --auto' records it.`,
      cloned,
    };
  }

  // The workspace's folder name is its branch name, as when `jade new` made it.
  const planned = await planStandaloneWorkspace(basename(plan.workspace.path), [home], {}, deps.fs);
  if (!planned.ok) return { ok: false, reason: planned.reason, cloned };
  if (planned.path !== plan.workspace.path) {
    return { ok: false, reason: `Expected to add to ${plan.workspace.path}, not ${planned.path}; nothing was added`, cloned };
  }

  const result = await createStandaloneWorkspace(planned, deps.git, deps.fs);
  const app = result.results[0];
  if (!app || app.status !== "added") {
    return { ok: false, reason: app?.status === "failed" ? app.error : `Nothing was added`, cloned };
  }
  return { ok: true, app, cloned };
}
