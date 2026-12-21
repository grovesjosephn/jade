import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Every command, run for real, from inside a Git checkout jade didn't make:
 * directly at workspace/<name>/, at main/, or beside a workspace's apps. Such a
 * checkout is never "the current workspace", nothing is nested in it, and its
 * source directories (here `api/` and `web/`, named like apps) are never apps.
 */
const entry = resolve(import.meta.dir, "../../../index.ts");
let home: string;
let env: Record<string, string>;
let tmuxLog: string;

function run(command: string[], cwd: string) {
  const r = Bun.spawnSync(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}
function ok(result: ReturnType<typeof run>) {
  if (result.exitCode !== 0) throw new Error(JSON.stringify(result));
  return result.stdout.trim();
}
const git = (cwd: string, ...args: string[]) => ok(run(["git", ...args], cwd));
const jade = (cwd: string, ...args: string[]) => run([process.execPath, entry, ...args], cwd);

/** What must not change: worktrees and branches of every app, and the checkouts' branch and work */
async function state(hub: string, ...checkouts: string[]) {
  const apps = (await readdir(join(hub, ".bare"))).sort();
  return {
    apps: apps.map((app) => {
      const bare = `--git-dir=${join(hub, ".bare", app)}`;
      return [app, git(hub, bare, "worktree", "list", "--porcelain"), git(hub, bare, "for-each-ref")];
    }),
    checkouts: checkouts.map((c) => [git(c, "status", "--porcelain", "--branch"), git(c, "stash", "list")]),
    workspaces: (await readdir(join(hub, "workspace"))).sort(),
  };
}

function refused(result: ReturnType<typeof run>, message: string) {
  expect(result).toMatchObject({ exitCode: 1 });
  expect(result.stdout + result.stderr).toContain(message);
}

let source: string;
beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "jade-unmanaged-")));
  tmuxLog = join(home, "tmux.log");
  const tmux = join(home, "tmux");
  // has-session fails, so `jade open` makes a session; every call is logged.
  await Bun.write(tmux, `#!/bin/sh\necho "$@" >> '${tmuxLog}'\n[ "$1" != has-session ]\n`);
  await chmod(tmux, 0o755);
  env = {
    PATH: process.env.PATH!, HOME: home, XDG_STATE_HOME: join(home, "state"), JADE_PLAIN: "1",
    GIT_CONFIG_NOSYSTEM: "1", TMUX_BIN_PATH: tmux, TMUX: "fake",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid",
  };
  source = join(home, "source");
  git(home, "init", "--initial-branch=main", source);
  for (const dir of ["api", "web"]) await Bun.write(join(source, dir, "file.txt"), dir);
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
});
afterAll(() => rm(home, { recursive: true, force: true }));

describe("a checkout directly under workspace/, or beside a workspace's apps", () => {
  let hub: string;
  let spike: string;
  let scratch: string;

  beforeAll(async () => {
    hub = join(home, "hub");
    ok(jade(home, "init", hub));
    for (const app of ["api", "web"]) ok(jade(hub, "add", source, "--name", app));
    ok(jade(hub, "new", "feature", "--all"));
    spike = join(hub, "workspace", "spike");
    scratch = join(hub, "workspace", "feature", "scratch");
    git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", "spike", spike);
    git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", "scratch", scratch);
    for (const checkout of [spike, scratch]) await Bun.write(join(checkout, "api", "file.txt"), "uncommitted");
  }, 30_000);

  test("commands that act on the current workspace refuse to guess, and change nothing", async () => {
    const before = await state(hub, spike, scratch);
    for (const cwd of [spike, join(spike, "api"), scratch, join(scratch, "web")]) {
      const checkout = cwd.startsWith(spike) ? spike : scratch;
      const none = `${checkout} is a Git checkout jade doesn't manage`;
      refused(jade(cwd, "exec", "--", "touch", "ran-here"), none);
      refused(jade(cwd, "open"), none);
      refused(jade(cwd, "workspace", "update"), none);
      refused(jade(cwd, "fork", "forked", "--all"), none);
      refused(jade(cwd, "doctor"), none);
      refused(jade(cwd, "workspace", "add", "--repo", "web"), "Run this from inside a workspace");
      refused(jade(cwd, "add", source, "--name", "web"), "already exists in .bare/");
      expect(JSON.parse(ok(jade(cwd, "status", "--json")))).toMatchObject({ view: "hub", workspaces: ["main", "feature"] });
    }
    for (const checkout of [spike, scratch]) {
      // api/ is there, but as source: git run in it would switch the whole checkout.
      refused(jade(checkout, "checkout", "-c", "other", "--app", "api"), `${checkout} is a Git checkout, not a workspace`);
    }
    expect(await state(hub, spike, scratch)).toEqual(before);
    expect(await Bun.file(tmuxLog).exists()).toBe(false);
  }, 30_000);

  test("a clone at the hub's top level is no workspace either, and main isn't assumed", async () => {
    const notes = join(hub, "notes");
    git(hub, "clone", source, notes);
    for (const args of [["exec", "--", "touch", "ran-here"], ["open"], ["workspace", "update"], ["fork", "forked", "--all"], ["doctor"]]) {
      refused(jade(join(notes, "api"), ...args), `${notes} is a Git checkout jade doesn't manage`);
    }
    expect(ok(jade(notes, "exec", "-g", "main", "--apps", "web", "--", "pwd"))).toContain(join(hub, "main", "web"));
    await rm(notes, { recursive: true });
  }, 30_000);

  test("naming the checkout as a workspace is refused everywhere", async () => {
    const before = await state(hub, spike, scratch);
    const other = join(home, "other");
    git(home, "clone", source, other);
    git(other, "checkout", "-b", "spike");
    for (const args of [
      ["exec", "-g", "spike", "--", "true"], ["open", "spike"], ["workspace", "update", "spike"], ["doctor", "spike"],
      ["doctor", "spike", "--adopt"], ["workspace", "remove", "spike", "--force"], ["status", "spike"],
      ["create", "tool", "--groups", "spike"],
    ]) {
      const result = jade(hub, ...args);
      expect({ args, exitCode: result.exitCode }).toEqual({ args, exitCode: 1 });
      expect(result.stdout + result.stderr).toMatch(/not found|Unknown workspace/);
    }
    for (const args of [
      ["new", "spike", "--apps", "web"], ["workspace", "new", "spike", "--all"], ["review", "spike", "--no-gh"],
      ["import", other], ["import", other, "-g", "spike"],
    ]) {
      refused(jade(hub, ...args), "'spike' is a Git checkout, not a workspace");
    }
    refused(jade(join(hub, "main"), "fork", "spike", "--all"), "already exists");
    expect(await state(hub, spike, scratch)).toEqual(before);
  }, 30_000);

  test("workspaces, apps, repos inside apps and named targets work as before", async () => {
    const feature = join(hub, "workspace", "feature");
    const where = (cwd: string, ...args: string[]) => ok(jade(cwd, "exec", ...args, "--apps", "web", "--", "pwd"));
    for (const cwd of [feature, join(feature, "api"), join(feature, "api", "web")]) {
      expect(where(cwd)).toContain(join(feature, "web"));
    }
    // A repo inside an app is part of that app.
    const nested = join(feature, "api", "vendor");
    git(feature, "init", nested);
    expect(where(nested)).toContain(join(feature, "web"));
    await rm(nested, { recursive: true });
    // At the hub's top level the default is still main; a name works from anywhere.
    expect(where(hub)).toContain(join(hub, "main", "web"));
    expect(where(spike, "-g", "feature")).toContain(join(feature, "web"));
    expect(ok(jade(spike, "workspace", "update", "feature"))).toContain("up to date");
    ok(jade(spike, "open", "feature"));
    const windows = (await Bun.file(tmuxLog).text()).split("\n").filter((l) => /^new-(session|window)/.test(l));
    expect(windows).toEqual([
      `new-session -d -s feature -n feature -c ${feature}`,
      `new-window -t feature: -n api -c ${join(feature, "api")}`,
      `new-window -t feature: -n web -c ${join(feature, "web")}`,
    ]);
    // The checkouts are still places to go, and to switch branches in.
    expect(ok(jade(hub, "switch", "api@spike"))).toBe(spike);
    expect(ok(jade(hub, "switch", "api@scratch"))).toBe(scratch);
    expect(JSON.parse(ok(jade(join(scratch, "api"), "list", "--json"))).current).toBe("api@scratch");
    ok(jade(spike, "checkout", "-c", "spike-2"));
    expect(git(spike, "branch", "--show-current")).toBe("spike-2");
    git(spike, "checkout", "spike");
  }, 30_000);

  test("an app's worktree nested in a checkout is listed as unmanaged, not lost", async () => {
    const nested = join(spike, "web-copy", "api");
    const inside = join(spike, "lib");
    git(hub, "--git-dir=.bare/web", "worktree", "add", "-b", "inside", inside);
    // Exactly where an app of a workspace called spike would be.
    git(hub, "--git-dir=.bare/web", "worktree", "add", "-b", "shaped", nested);
    await rm(join(spike, "web"), { recursive: true });
    git(hub, "--git-dir=.bare/web", "worktree", "add", "-b", "as-app", join(spike, "web"));
    try {
      const { targets } = JSON.parse(ok(jade(hub, "list", "--json", "--app", "web")));
      expect(targets.filter((t: any) => t.kind === "unmanaged").map((t: any) => t.name).sort())
        .toEqual(["web@as-app", "web@inside", "web@shaped"]);
    } finally {
      for (const path of [nested, inside, join(spike, "web")]) git(hub, "--git-dir=.bare/web", "worktree", "remove", "--force", path);
      git(spike, "checkout", "--", "web");
    }
  }, 30_000);

  test("new apps made from inside a checkout go to main/ only", async () => {
    ok(jade(join(spike, "api"), "create", "tool"));
    ok(jade(scratch, "add", "--new", "tool2"));
    ok(jade(join(spike, "api"), "add", source, "--name", "lib"));
    for (const app of ["tool", "tool2", "lib"]) {
      expect(await Bun.file(join(hub, "main", app, ".git")).exists()).toBe(true);
      expect(git(hub, `--git-dir=.bare/${app}`, "worktree", "list").split("\n")).toHaveLength(2);
    }
  }, 30_000);

  test("remove names hand-made worktrees, detached ones too, before deleting them", async () => {
    const detached = join(home, "detached");
    git(hub, "--git-dir=.bare/lib", "worktree", "add", "--detach", detached);
    await Bun.write(join(detached, "note.txt"), "keep me");
    const result = jade(hub, "remove", "lib");
    refused(result, `a worktree made outside jade's layout: ${detached}`);
    expect(result.stdout + result.stderr).toContain(`uncommitted changes in ${detached}`);
    expect(result.stdout + result.stderr).not.toContain(join(hub, "main", "lib"));
    expect(await Bun.file(join(detached, "note.txt")).text()).toBe("keep me");
    git(hub, "--git-dir=.bare/lib", "worktree", "remove", "--force", detached);
    ok(jade(hub, "remove", "lib"));
    expect(await Bun.file(join(hub, "main", "lib", ".git")).exists()).toBe(false);
  }, 30_000);
});

test("nothing is put in, or run through, main/ when it's a checkout itself", async () => {
  const hub = join(home, "direct-main");
  ok(jade(home, "init", hub));
  ok(jade(hub, "add", source, "--name", "api"));
  ok(jade(hub, "new", "feature", "--all"));
  git(hub, "--git-dir=.bare/api", "worktree", "remove", "main/api");
  await rm(join(hub, "main"), { recursive: true });
  const main = join(hub, "main");
  git(hub, "clone", source, main);
  git(main, "branch", "feature");
  const other = join(home, "other2");
  git(home, "clone", source, other);
  const before = await state(hub, main);
  const config = await Bun.file(join(hub, "jade.json")).text();

  for (const args of [
    ["add", source, "--name", "web"], ["create", "tool"], ["add", "--new", "tool"], ["import", other], ["update"],
  ]) {
    refused(jade(hub, ...args), "'main' is a Git checkout, not a workspace");
  }
  refused(jade(hub, "exec", "--", "touch", "ran-here"), "Workspace 'main' not found");
  refused(jade(hub, "open"), "Workspace 'main' not found");
  expect(await state(hub, main)).toEqual(before);
  expect(await Bun.file(join(hub, "jade.json")).text()).toBe(config);

  // main/api is a source directory: `git branch -d` run in it would delete the clone's branch.
  const removed = jade(hub, "workspace", "remove", "feature", "--delete-branches", "--force");
  expect(removed.exitCode).toBe(0);
  expect(removed.stdout + removed.stderr).toContain("Kept every branch");
  expect(git(main, "branch", "--list", "feature")).toContain("feature");
}, 60_000);
