import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import * as Effect from "effect/Effect";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { realGitBackend } from "../../adapters/git/backend.ts";
import { gitCloneBare } from "../../adapters/git/worktrees.ts";
import { classifyRepo } from "../../adapters/git/discovery.ts";
import { createLocalGitRepo, createTempDir, type TempDir } from "../../test/helpers.ts";
import { collectApps, type AppReport } from "../health.ts";
import { resolveNavigation } from "../navigation-hub.ts";
import type { ResolvedWorkspace } from "../workspace.ts";
import { loggingLayer } from "../../runtime/observability.ts";
import { fromPromise, runJade } from "../../runtime/runtime.ts";

/** Real git throughout: these hold jade to few git processes without changing a single answer. */

let temp: TempDir;
let hub: string;
let source: string;

const git = (cwd: string, ...args: string[]) =>
  $`git -c user.name=T -c user.email=t@t -c commit.gpgsign=false ${args}`.cwd(cwd).env({ ...process.env, LC_ALL: "C" }).quiet();
const bare = (app: string) => join(hub, ".bare", app);
const main = (app: string) => join(hub, "main", app);

/** An app cloned from `source`, its default branch checked out in main/ */
async function addApp(app: string) {
  await gitCloneBare(source, bare(app));
  await git(bare(app), "worktree", "add", "-q", main(app), "trunk");
}

beforeAll(async () => {
  temp = await createTempDir();
  hub = join(temp.path, "hub");
  source = await createLocalGitRepo(join(temp.path, "source"));
  await git(source, "branch", "-M", "trunk");
  await mkdir(join(hub, ".bare"), { recursive: true });
  await Bun.write(join(hub, "jade.json"), JSON.stringify({ version: "1", apps: [] }));
});
afterAll(() => temp.cleanup());

async function report(app: string, workspaceName = "main", detailed = true, present = true, defaultBranch?: string): Promise<AppReport> {
  const path = join(hub, workspaceName === "main" ? "main" : `workspace/${workspaceName}`, app);
  const workspace: ResolvedWorkspace = {
    name: workspaceName,
    path: join(path, ".."),
    isMain: workspaceName === "main",
    exists: true,
    apps: [{ name: app, path, present, repoPath: bare(app) }],
  };
  return (await collectApps(hub, workspace, realGitBackend, realFileSystemBackend, { version: "1", apps: defaultBranch ? [{ name: app, defaultBranch }] : [] }, null, detailed))[0]!;
}

/** The git subcommands `fn` starts */
async function gitCalls(fn: () => Promise<unknown>): Promise<string[]> {
  const spawn = spyOn(Bun, "spawn");
  try {
    await fn();
    // Skipping `-c <setting>`, which discovery's calls start with.
    return spawn.mock.calls
      .map((call) => (call as unknown as [string[]])[0].slice(1).find((a, i, all) => a !== "-c" && all[i - 1] !== "-c")!)
      .sort();
  } finally {
    spawn.mockRestore();
  }
}

/** The report's git facts, each asked with the one plain call that answers it */
async function expectSameAsSeparateCalls(app: string, workspaceName = "main") {
  const found = await report(app, workspaceName);
  const branch = await realGitBackend.currentBranch(found.path).catch((e) => ({ error: String(e) }));
  const defaultBranch = await realGitBackend.getDefaultBranch(bare(app)).catch(() => "main");
  if (typeof branch === "object") {
    expect(found).toMatchObject({ branch: null, tree: null, error: branch.error });
  } else {
    expect(found).toMatchObject({ branch, detached: branch === "HEAD", error: null });
    expect(found.tree).toMatchObject(await realGitBackend.status(found.path));
  }
  expect(found.defaultBranch).toBe(defaultBranch);
  expect(found.published).toBe(await realGitBackend.hasOrigin(bare(app)));
  expect(found.base).toEqual(await realGitBackend.compareToBase(found.path, defaultBranch));
  return found;
}

/** The app's entry in main/, as `jade list` has it */
async function listedInMain(app: string) {
  const targets = await (await resolveNavigation({ hub }, { apps: [app] }))!.listTargets();
  return targets.find((t) => t.name === "main")!.apps[0]!;
}

describe("git processes per app", () => {
  beforeAll(() => addApp("count"));

  test("status --json takes four, the text view three", async () => {
    expect(await gitCalls(() => report("count"))).toEqual(["config", "rev-list", "rev-parse", "status"]);
    expect(await gitCalls(() => report("count", "main", false))).toEqual(["rev-list", "rev-parse", "rev-parse"]);
  });

  test("an app missing from main takes one", async () => {
    expect(await gitCalls(() => report("count", "main", true, false))).toEqual(["rev-parse"]);
  });

  test("a local-only app takes six", async () => {
    await addApp("count-local");
    await git(bare("count-local"), "remote", "remove", "origin");
    expect(await gitCalls(() => report("count-local"))).toEqual([
      "config", "rev-list", "rev-list", "rev-parse", "show-ref", "status",
    ]);
  });

  test("naming the default branch in jade.json saves one", async () => {
    expect(await gitCalls(() => report("count", "main", true, true, "trunk"))).toEqual(["config", "rev-list", "status"]);
  });

  test("list takes one per worktree and one per app", async () => {
    await git(bare("count"), "worktree", "add", "-q", "-b", "feat", join(hub, "workspace", "feat", "count"));
    await git(bare("count"), "worktree", "add", "-q", "--detach", join(temp.path, "elsewhere"));
    const provider = (await resolveNavigation({ hub }, { apps: ["count"] }))!;
    expect(await gitCalls(() => provider.listTargets())).toEqual(["status", "status", "status", "worktree"]);
  });

  test("working out what a clone is takes one", async () => {
    expect(await gitCalls(() => classifyRepo(source))).toEqual(["rev-parse"]);
  });
});

describe("answers match the separate calls", () => {
  test("clean, on a default branch that isn't main", async () => {
    await addApp("clean");
    expect(await expectSameAsSeparateCalls("clean")).toMatchObject({
      branch: "trunk", defaultBranch: "trunk", drift: false, published: true, originUrl: source,
      tree: { staged: 0, unstaged: 0, untracked: 0, clean: true },
      base: { ref: "origin/trunk", behind: 0, ahead: 0, related: true },
    });
  });

  test("detached HEAD", async () => {
    await addApp("detached");
    await git(main("detached"), "checkout", "-q", "--detach");
    expect(await expectSameAsSeparateCalls("detached")).toMatchObject({ branch: "HEAD", detached: true, drift: false });
  });

  test("a branch with no commits reports rev-parse's own error", async () => {
    await addApp("unborn");
    await git(main("unborn"), "checkout", "-q", "--orphan", "fresh");
    const found = await expectSameAsSeparateCalls("unborn");
    expect(found.error).toStartWith("GitError: git rev-parse --abbrev-ref HEAD failed (128)");
    expect(found.base).toBeNull();
  });

  test("a bare repo with no commits at all", async () => {
    await git(temp.path, "init", "-q", "--bare", "-b", "empty-default", bare("empty"));
    await git(temp.path, "init", "-q", main("empty"));
    expect((await expectSameAsSeparateCalls("empty")).defaultBranch).toBe("empty-default");
  });

  test("a branch sharing its name with a tag keeps its own name", async () => {
    await addApp("tagged");
    await git(bare("tagged"), "tag", "trunk", "refs/heads/trunk");
    expect(await expectSameAsSeparateCalls("tagged")).toMatchObject({
      branch: "trunk", defaultBranch: "trunk", drift: false,
    });
    expect((await listedInMain("tagged")).branch).toBe("trunk");
    // Git then abbreviates to refs/heads/trunk.
    await git(bare("tagged"), "tag", "heads/trunk", "refs/heads/trunk");
    expect((await expectSameAsSeparateCalls("tagged")).branch).toBe("trunk");
  });

  test("no origin, and a detached bare HEAD", async () => {
    await addApp("local");
    await git(bare("local"), "remote", "remove", "origin");
    await git(bare("local"), "branch", "main", "trunk");
    await git(bare("local"), "update-ref", "--no-deref", "HEAD", "refs/heads/trunk");
    await git(main("local"), "commit", "-q", "--allow-empty", "-m", "mine");
    expect(await expectSameAsSeparateCalls("local")).toMatchObject({
      published: false, originUrl: null, defaultBranch: "main", drift: true, base: { ref: "main", ahead: 1 },
    });
  });

  test("an unrelated history", async () => {
    await addApp("unrelated");
    await git(main("unrelated"), "checkout", "-q", "--orphan", "other");
    await git(main("unrelated"), "commit", "-q", "-m", "other root");
    expect(await expectSameAsSeparateCalls("unrelated")).toMatchObject({ drift: true, base: { related: false } });
  });

  test("renamed, conflicted, partly staged and oddly named files", async () => {
    await addApp("dirty");
    const path = main("dirty");
    for (const f of ["old", "both", "partly", "gone", "unstaged"]) await Bun.write(join(path, f), `${f}\n`.repeat(9));
    await git(path, "add", ".");
    await git(path, "commit", "-q", "-m", "files");
    await git(path, "branch", "theirs");
    await Bun.write(join(path, "both"), "ours\n");
    await git(path, "commit", "-qam", "ours");
    await git(path, "checkout", "-q", "theirs");
    await Bun.write(join(path, "both"), "theirs\n");
    await git(path, "commit", "-qam", "theirs");
    await git(path, "checkout", "-q", "trunk");
    await git(path, "merge", "theirs").nothrow();
    await git(path, "mv", "old", "re named\tto -> \n? this");
    await Bun.write(join(path, "partly"), "1\n");
    await git(path, "add", "partly");
    await Bun.write(join(path, "partly"), "2\n");
    await rm(join(path, "gone"));
    await Bun.write(join(path, "# branch.head x\n1 M"), "");
    await Bun.write(join(path, "intended"), "");
    await git(path, "add", "-N", "intended");
    const found = await expectSameAsSeparateCalls("dirty");
    expect(found).toMatchObject({ branch: "trunk", tree: { staged: 3, unstaged: 4, untracked: 1, clean: false } });
  });

  test("the user's status settings", async () => {
    await addApp("configured");
    const path = main("configured");
    await mkdir(join(path, "dir"));
    await Bun.write(join(path, "dir", "a"), "");
    await Bun.write(join(path, "dir", "b"), "");
    for (const [show, untracked] of [["no", 0], ["normal", 1], ["all", 2]] as const) {
      await git(bare("configured"), "config", "status.showUntrackedFiles", show);
      expect((await expectSameAsSeparateCalls("configured")).tree!.untracked).toBe(untracked);
    }
    for (const setting of ["status.short", "status.branch", "status.showStash"]) await git(bare("configured"), "config", setting, "true");
    await expectSameAsSeparateCalls("configured");
  });

  test("changes inside a submodule", async () => {
    await addApp("sub");
    const path = main("sub");
    await git(path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "lib");
    await git(path, "commit", "-qm", "lib");
    await Bun.write(join(path, "lib", "new"), "");
    expect((await expectSameAsSeparateCalls("sub")).tree).toMatchObject({ unstaged: 1, untracked: 0 });
  });

  test("a worktree that isn't the bare repo's own, or is broken, keeps its own answers and errors", async () => {
    await addApp("foreign");
    await git(bare("foreign"), "worktree", "remove", main("foreign"));
    await git(temp.path, "clone", "-q", source, main("foreign"));
    await git(main("foreign"), "checkout", "-q", "-b", "only-here");
    expect((await expectSameAsSeparateCalls("foreign")).branch).toBe("only-here");

    await addApp("broken");
    await Bun.write(join(main("broken"), ".git"), "gitdir: /no/such/repo\n");
    expect((await expectSameAsSeparateCalls("broken")).error).toContain("git rev-parse --abbrev-ref HEAD failed");
  });

  test("a separate clone's branch keeps its own name, whichever repo has the tag", async () => {
    for (const [app, tagged] of [["tag-in-bare", bare], ["tag-in-clone", main]] as const) {
      await addApp(app);
      await git(bare(app), "worktree", "remove", main(app));
      await git(temp.path, "clone", "-q", source, main(app));
      await git(tagged(app), "tag", "trunk", "refs/heads/trunk");
      expect(await expectSameAsSeparateCalls(app)).toMatchObject({ branch: "trunk", defaultBranch: "trunk" });
      expect(await listedInMain(app)).toMatchObject({ branch: "trunk", detached: false });
    }
  });

  test("branches named like a detached HEAD or a ref of the worktree's own", async () => {
    for (const [app, branch, ownRef] of [
      ["parens", "(detached)", null],
      ["orig", "ORIG_HEAD", "ORIG_HEAD"],
      ["bisect", "bisect/x", "refs/bisect/x"],
    ] as const) {
      await addApp(app);
      await git(main(app), "checkout", "-q", "-b", branch);
      if (ownRef) await git(main(app), "update-ref", ownRef, "HEAD");
      expect(await expectSameAsSeparateCalls(app)).toMatchObject({ branch, detached: false });
      expect(await listedInMain(app)).toMatchObject({ branch, detached: false });
    }
  });

  test("a corrupt index fails with status's own error", async () => {
    await addApp("corrupt");
    const index = (await git(main("corrupt"), "rev-parse", "--git-path", "index").text()).trim();
    await Bun.write(index, "garbage");
    const failure = await realGitBackend.status(main("corrupt")).catch(String);
    expect(failure).toContain("git status --porcelain failed");
    expect(await report("corrupt")).toMatchObject({ branch: null, error: failure as string, defaultBranch: "trunk" });
  });
});

test("unrelated histories don't warn", async () => {
  await addApp("strangers");
  await git(main("strangers"), "checkout", "-q", "--orphan", "other");
  await git(main("strangers"), "commit", "-q", "-m", "other root");
  const lines: string[] = [];
  const read = fromPromise(() => report("strangers"));
  const found = await runJade(read.pipe(Effect.provide(loggingLayer("Warn", (line) => void lines.push(line)))));
  expect(found.base).toMatchObject({ related: false });
  expect(lines).toEqual([]);
});

test("ordinary answers don't warn: local-only, detached, a default branch that's gone", async () => {
  await addApp("quiet");
  await git(bare("quiet"), "remote", "remove", "origin");
  await git(main("quiet"), "checkout", "-q", "--detach");
  await git(bare("quiet"), "symbolic-ref", "HEAD", "refs/heads/gone");
  await git(bare("quiet"), "worktree", "add", "-q", "-b", "on-branch", join(hub, "workspace", "ws", "quiet"), "trunk");
  const lines: string[] = [];
  const read = Effect.gen(function* () {
    yield* fromPromise(() => report("quiet"));
    return yield* fromPromise(() => report("quiet", "ws"));
  }).pipe(Effect.provide(loggingLayer("Warn", (line) => void lines.push(line))));
  expect(await runJade(read)).toMatchObject({ branch: "on-branch", defaultBranch: "gone", base: null });
  expect(lines).toEqual([]);
});
