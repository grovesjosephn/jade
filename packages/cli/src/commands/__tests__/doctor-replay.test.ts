import { $ } from "bun";
import { expect, test } from "bun:test";
import { chmod, mkdir, rm } from "fs/promises";
import { basename, dirname, join } from "path";
import {
  readDoctorFixtures, scenarioKey, type DoctorCondition, type DoctorScenario,
} from "../../../../../verification/doctor-protocol.ts";
import { realFileSystemBackend, type FileSystemBackend } from "../../adapters/fs-backend.ts";
import { realGitBackend, type GitBackend } from "../../adapters/git/backend.ts";
import { writeConfig } from "../../core/config.ts";
import { readWorkspaceMeta } from "../../core/workspace-meta.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createBareClone, createLocalGitRepo, createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import type { DoctorEntry, DoctorReport } from "../../core/doctor.ts";
import { doctorEffect, makeDoctorCommand } from "../doctor.ts";

const apps = ["alpha", "beta"] as const;
type App = (typeof apps)[number];
const nested = "packages/api/.env";
const maskOf = (test: (app: App) => boolean) => apps.reduce((mask, app, i) => (test(app) ? mask | (1 << i) : mask), 0);
const read = (path: string) => realFileSystemBackend.readFile(path);

async function inTemp(run: (hub: string) => Promise<void>) {
  const temp = await createTempDir();
  try {
    await run(temp.path);
  } finally {
    await temp.cleanup();
  }
}

/** `jade doctor main --json`: its report and exit code. */
async function runDoctor(hub: string, git: GitBackend, fs: FileSystemBackend, mode: DoctorScenario["mode"]) {
  const originalExit = process.exit;
  let exit = 0;
  process.exit = ((code?: number) => {
    exit = code ?? 0;
    throw new Error("exit");
  }) as typeof process.exit;
  try {
    const out = await withCapturedConsole(async () => {
      const args = { name: "main", hub, json: true, dryRun: mode.startsWith("dry"), addMissing: mode.endsWith("add") };
      await makeDoctorCommand(git, fs).run!({ args } as never).catch((error: Error) => {
        if (error.message !== "exit") throw error;
      });
    });
    return { exit, entries: (JSON.parse(out.join("")) as DoctorReport).entries };
  } finally {
    process.exit = originalExit;
  }
}

const kinds: Partial<Record<DoctorCondition, DoctorEntry["kind"]>> = {
  drifted: "branch-drift", detached: "detached-head", orphaned: "detached-head", rebasing: "detached-head",
  held: "branch-drift", missing: "missing-worktree", taken: "missing-worktree", env: "missing-env", broken: "git-error",
};
const reasons: Partial<Record<DoctorCondition, string>> = {
  dirty: "uncommitted changes", orphaned: "2 commits are on no branch", rebasing: "rebase in progress",
  held: "is checked out at", taken: "is checked out at", broken: "inspect the worktree by hand",
};

for (const row of await readDoctorFixtures()) {
  test(`doctor replay: ${scenarioKey(row)}`, () => inTemp(async (hub) => {
    const bare = (app: string) => join(hub, ".bare", app);
    const tree = (app: string) => join(hub, "main", app);
    const elsewhere = (app: string) => join(hub, "elsewhere", app);
    const mock = createMockGitBackend();
    await mkdir(join(hub, "main"), { recursive: true });
    await writeConfig(hub, { apps: [...apps] });
    for (const [i, app] of apps.entries()) {
      const state = row[app];
      await mkdir(bare(app), { recursive: true });
      await Bun.write(join(hub, ".env", app, ".env"), "stored\n");
      await Bun.write(join(hub, ".env", app, nested), "stored\n");
      const worktrees = new Map<string, string>();
      if (state === "held" || state === "taken") worktrees.set(elsewhere(app), "main");
      if (state !== "missing" && state !== "taken") {
        const detached = state === "detached" || state === "orphaned" || state === "rebasing" || (state === "dirty" && i === 0);
        const onMain = state === "healthy" || state === "env" || state === "broken";
        worktrees.set(tree(app), detached ? "HEAD" : onMain ? "main" : "side");
        await Bun.write(join(tree(app), nested), "edited\n");
        if (state !== "env") await Bun.write(join(tree(app), ".env"), "edited\n");
      }
      mock.seedState(bare(app), {
        branches: new Set(["main", "side"]),
        worktrees,
        statuses: new Map(state === "dirty" ? [[tree(app), { staged: 0, unstaged: 1, untracked: 0 }]] : []),
        checkoutHazards: new Map([[tree(app), {
          operation: state === "rebasing" ? "rebase" : null,
          unreachable: state === "orphaned" ? 2 : 0,
        }]]),
      });
    }

    // Each fault fires once, on the first matching call for its app.
    let armed: string = row.fault;
    const hit = (fault: string, path: string) => {
      if (armed !== fault || !path.split("/").includes(row.faultApp)) return false;
      armed = "none";
      return true;
    };
    const git: GitBackend = {
      ...mock.git,
      async status(path) {
        if (path.startsWith(join(hub, "main")) && row[basename(path) as App] === "broken") throw new Error("broken");
        return mock.git.status(path);
      },
      async worktreeList(repo) {
        if (hit("list", repo)) throw new Error("list");
        return mock.git.worktreeList(repo);
      },
      async checkout(path, branch, create) {
        if (hit("checkout-before", path)) throw new Error("checkout");
        await mock.git.checkout(path, branch, create);
        if (hit("checkout-after", path)) throw new Error("checkout");
      },
      async worktreeAdd(repo, path, branch, options) {
        if (hit("add-before", path)) throw new Error("add");
        const actual = await mock.git.worktreeAdd(repo, path, branch, options);
        if (hit("add-after", path)) throw new Error("add");
        return actual;
      },
    };
    const fs: FileSystemBackend = {
      ...realFileSystemBackend,
      async copyFile(source, dest) {
        if (hit("env-before", dest)) throw new Error("copy");
        // The root .env is the one health checks look at: cut that copy short.
        if (apps.some((app) => dest === join(tree(app), ".env")) && hit("env-after", dest)) {
          await Bun.write(dest, "st");
          throw new Error("copy");
        }
        await realFileSystemBackend.copyFile(source, dest);
      },
    };

    const snapshot = async (app: App) => ({
      present: await realFileSystemBackend.pathExists(tree(app)),
      worktrees: [...mock.getState(bare(app))!.worktrees],
      branches: [...mock.getState(bare(app))!.branches],
      env: await read(join(tree(app), ".env")),
      nested: await read(join(tree(app), nested)),
    });
    const observe = async () => ({ alpha: await snapshot(apps[0]), beta: await snapshot(apps[1]) });
    const healthy = (now: Awaited<ReturnType<typeof observe>>) => maskOf((app) => {
      const was = row[app];
      const { present, worktrees, env, nested: inner } = now[app];
      return was !== "broken" && present && new Map(worktrees).get(tree(app)) === "main" &&
        // A file that was there keeps its local edits; only an absent one is copied.
        env === (was === "missing" || was === "env" ? "stored\n" : "edited\n") &&
        inner === (was === "missing" ? "stored\n" : "edited\n");
    });
    const reported = (entries: DoctorEntry[], status: string) =>
      maskOf((app) => entries.some((e) => e.app === app && e.outcome.status === status));

    const before = await observe();
    const first = await runDoctor(hub, git, fs, row.mode);
    const after = await observe();
    expect(armed).toBe("none");
    expect({
      fixedMask: reported(first.entries, "fixed"),
      wouldMask: reported(first.entries, "would-fix"),
      unresolvedMask: reported(first.entries, "skipped"),
      changedMask: maskOf((app) => !Bun.deepEquals(before[app], after[app])),
      healthyMask: healthy(after),
      exit: first.exit,
    }).toEqual({
      fixedMask: row.fixedMask,
      wouldMask: row.wouldMask,
      unresolvedMask: row.unresolvedMask,
      changedMask: row.changedMask,
      healthyMask: row.healthyMask,
      exit: row.exit,
    });
    expect(first.entries.map((e) => e.app)).toEqual(apps.filter((app) => row[app] !== "healthy"));
    for (const { app, kind, outcome } of first.entries) {
      const state = row[app as App];
      expect(kind).toBe(state === "dirty" ? (app === "alpha" ? "detached-head" : "branch-drift") : kinds[state]!);
      const reason = state === "taken" && !row.mode.endsWith("add") ? "pass --add-missing" : reasons[state];
      if (reason) expect(outcome.detail).toContain(reason);
      if (state === "missing" && app === row.faultApp && row.fault.startsWith("env")) {
        expect(outcome.detail).toContain("added worktree on main, but could not copy .env");
      }
    }
    for (const app of apps) {
      if (before[app].present) expect(after[app].nested).toBe("edited\n");
      // Nothing is taken from another worktree.
      expect(new Map(after[app].worktrees).get(elsewhere(app))).toBe(new Map(before[app].worktrees).get(elsewhere(app)));
    }
    if (row.mode.startsWith("dry")) expect(mock.calls.filter((c) => c.method === "checkout" || c.method === "worktreeAdd")).toEqual([]);

    const rerun = await runDoctor(hub, git, fs, row.mode.endsWith("add") ? "add" : "fix");
    expect({
      rerunFixedMask: reported(rerun.entries, "fixed"),
      rerunHealthyMask: healthy(await observe()),
      rerunExit: rerun.exit,
    }).toEqual({
      rerunFixedMask: row.rerunFixedMask,
      rerunHealthyMask: row.rerunHealthyMask,
      rerunExit: row.rerunExit,
    });
  }));
}

test("a nested .env that fails to copy is picked up by the next run", () =>
  inTemp(async (hub) => {
    const mock = createMockGitBackend();
    await writeConfig(hub, { apps: ["alpha"] });
    const tree = join(hub, "main", "alpha");
    await mkdir(join(hub, ".bare", "alpha"), { recursive: true });
    await mkdir(tree, { recursive: true });
    mock.seedState(join(hub, ".bare", "alpha"), { worktrees: new Map([[tree, "main"]]) });
    for (const path of [".env", nested]) await Bun.write(join(hub, ".env", "alpha", path), "stored\n");
    let failing = true;
    const fs: FileSystemBackend = {
      ...realFileSystemBackend,
      async copyFile(source, dest) {
        if (failing && dest.endsWith(nested)) throw new Error("copy");
        await realFileSystemBackend.copyFile(source, dest);
      },
    };
    expect((await runDoctor(hub, mock.git, fs, "fix")).exit).toBe(1);
    failing = false;
    const rerun = await runDoctor(hub, mock.git, fs, "fix");
    expect(rerun.entries.map((e) => e.outcome.status)).toEqual(["fixed"]);
    for (const path of [".env", nested]) expect(await read(join(tree, path))).toBe("stored\n");
  }));

test("a workspace whose adoption can't be recorded is reported and the rest are still repaired", () =>
  inTemp(async (hub) => {
    const mock = createMockGitBackend();
    await writeConfig(hub, { apps: [...apps] });
    const tree = (workspace: string) => join(hub, "workspace", workspace, "alpha");
    for (const app of apps) await mkdir(join(hub, ".bare", app), { recursive: true });
    for (const name of ["blocked", "landed", "other"]) await mkdir(tree(name), { recursive: true });
    mock.seedState(join(hub, ".bare", "alpha"), {
      branches: new Set(["main", "blocked", "landed", "other"]),
      worktrees: new Map([[tree("blocked"), "HEAD"], [tree("landed"), "landed"], [tree("other"), "other"]]),
    });
    const fs: FileSystemBackend = {
      ...realFileSystemBackend,
      async writeFile(path, contents, flag) {
        if (path.includes("/blocked/")) throw new Error("disk full");
        await realFileSystemBackend.writeFile(path, contents, flag);
        if (path.includes("/landed/")) throw new Error("late");
      },
    };
    const args = { hub, adopt: true, addMissing: true };
    const report = await runJade(doctorEffect(args), { backends: { git: mock.git, fs, cwd: hub } });
    const outcomes = report.entries.map((e) => [e.workspace, e.kind, e.outcome.status]);
    expect(outcomes.sort()).toEqual([
      ["blocked", "adopt", "skipped"],
      ["blocked", "detached-head", "fixed"],
      ["landed", "adopt", "fixed"],
      ["other", "adopt", "fixed"],
    ]);
    expect(await readWorkspaceMeta(dirname(tree("blocked")))).toBeNull();
    for (const name of ["landed", "other"]) {
      expect(await readWorkspaceMeta(dirname(tree(name)))).toEqual({ kind: "subset", branches: { alpha: name } });
    }
    // --add-missing leaves out what the user asked to leave out, even when that couldn't be recorded.
    expect(mock.calls.filter((c) => c.method === "worktreeAdd")).toEqual([]);
  }));

const gitText = async (cwd: string, ...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).text().trimEnd();

/** A real hub with each app in `main`, whose history has a docs/ directory. */
async function seedHub(hub: string, names: readonly string[]) {
  const remote = await createLocalGitRepo(join(hub, "remote"));
  await Bun.write(join(remote, "docs", "guide.md"), "guide\n");
  await gitText(remote, "add", ".");
  await gitText(remote, "commit", "-m", "docs");
  const branch = await gitText(remote, "branch", "--show-current");
  await writeConfig(hub, { apps: names.map((name) => ({ name, defaultBranch: branch })) });
  const bare = (name: string) => join(hub, ".bare", name);
  const tree = (name: string, workspace = "main") =>
    workspace === "main" ? join(hub, "main", name) : join(hub, "workspace", workspace, name);
  for (const name of names) {
    await createBareClone(remote, bare(name));
    await gitText(bare(name), "config", "user.name", "Test");
    await gitText(bare(name), "config", "user.email", "test@example.com");
    await gitText(bare(name), "worktree", "add", tree(name), branch);
  }
  const doctor = async (args: Record<string, unknown> = {}) =>
    (await runJade(doctorEffect({ hub, name: "main", ...args }))).entries.map((e) => ({
      app: e.app, status: e.outcome.status, detail: e.outcome.detail,
    }));
  return { branch, bare, tree, doctor };
}

test("doctor leaves commits on no branch and unfinished git operations where they are", () =>
  inTemp(async (hub) => {
    const { branch, tree, doctor } = await seedHub(hub, ["orphan", "rebase", "merge", "plain"]);
    await gitText(tree("orphan"), "checkout", "--detach");
    await gitText(tree("orphan"), "commit", "--allow-empty", "-m", "only here");
    const commit = await gitText(tree("orphan"), "rev-parse", "HEAD");

    await $`git rebase -i --root`.cwd(tree("rebase")).env({ ...process.env, GIT_SEQUENCE_EDITOR: "sed -i.bak 1s/pick/edit/" }).quiet();
    const rebaseHead = await gitText(tree("rebase"), "rev-parse", "HEAD");
    expect(await gitText(tree("rebase"), "status", "--porcelain")).toBe("");

    await gitText(tree("merge"), "checkout", "-b", "side", "HEAD~1");
    await gitText(tree("merge"), "commit", "--allow-empty", "-m", "side");
    await gitText(tree("merge"), "checkout", "-b", "other");
    await gitText(tree("merge"), "commit", "--allow-empty", "-m", "other");
    await gitText(tree("merge"), "checkout", "side");
    await gitText(tree("merge"), "commit", "--allow-empty", "-m", "more");
    await gitText(tree("merge"), "merge", "--no-ff", "--no-commit", "other");
    expect(await gitText(tree("merge"), "status", "--porcelain")).toBe("");
    await gitText(tree("plain"), "checkout", "--detach");

    const preview = await doctor({ dryRun: true });
    const entries = await doctor();
    expect(entries.map(({ app, status }) => [app, status])).toEqual([
      ["orphan", "skipped"], ["rebase", "skipped"], ["merge", "skipped"], ["plain", "fixed"],
    ]);
    expect(preview.slice(0, 3)).toEqual(entries.slice(0, 3));
    expect(preview[3]!.status).toBe("would-fix");
    expect(entries[1]!.detail).toContain("rebase in progress");
    expect(entries[2]!.detail).toContain("merge in progress");
    expect(await gitText(tree("orphan"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await gitText(tree("orphan"), "rev-parse", "HEAD")).toBe(commit);
    expect(await gitText(tree("rebase"), "rev-parse", "HEAD")).toBe(rebaseHead);
    await gitText(tree("rebase"), "rebase", "--abort");
    expect(await gitText(tree("rebase"), "branch", "--show-current")).toBe(branch);
    expect(await gitText(tree("merge"), "rev-parse", "MERGE_HEAD")).toBe(await gitText(tree("merge"), "rev-parse", "other"));

    // Following the advice keeps the commit, and doctor can then go ahead.
    expect(entries[0]!.detail).toContain(`git -C ${tree("orphan")} branch <name>`);
    await gitText(tree("orphan"), "branch", "kept");
    await gitText(tree("merge"), "merge", "--abort");
    expect((await doctor()).map(({ app, status }) => [app, status])).toEqual([["orphan", "fixed"], ["merge", "fixed"]]);
    expect(await gitText(tree("orphan"), "rev-parse", "kept")).toBe(commit);
    expect(await gitText(tree("orphan"), "branch", "--show-current")).toBe(branch);
    expect(await doctor()).toEqual([]);
  }));

test("doctor believes the worktree, not git's exit status, when a post-checkout hook fails", () =>
  inTemp(async (hub) => {
    const { branch, bare, tree, doctor } = await seedHub(hub, apps);
    await gitText(tree("alpha"), "checkout", "--detach");
    await gitText(bare("beta"), "worktree", "remove", tree("beta"));
    for (const app of apps) {
      const hook = join(bare(app), "hooks", "post-checkout");
      await Bun.write(hook, "#!/bin/sh\nexit 3\n");
      await chmod(hook, 0o755);
    }
    expect((await doctor({ addMissing: true })).map(({ app, status }) => [app, status])).toEqual([["alpha", "fixed"], ["beta", "fixed"]]);
    for (const app of apps) {
      expect(await gitText(tree(app), "branch", "--show-current")).toBe(branch);
      expect(await gitText(tree(app), "status", "--porcelain")).toBe("");
    }
    expect(await doctor({ addMissing: true })).toEqual([]);
  }));

test("doctor doesn't claim fixes git can't make", () =>
  inTemp(async (hub) => {
    const { branch, bare, tree, doctor } = await seedHub(hub, ["gone", "named"]);
    // Deleted by hand, so git still has it registered.
    await gitText(bare("gone"), "worktree", "add", "-b", "docs", tree("gone", "docs"));
    await rm(tree("gone", "docs"), { recursive: true });
    // `git checkout docs` succeeds by taking the docs/ directory when there's no such branch.
    await gitText(bare("named"), "worktree", "add", "--detach", tree("named", "docs"), branch);
    const branches = await gitText(bare("gone"), "branch", "--list");

    const args = { name: "docs", addMissing: true };
    const entries = await doctor(args);
    expect(entries.map(({ status }) => status)).toEqual(["skipped", "skipped"]);
    expect(await doctor({ ...args, dryRun: true })).toEqual(entries);
    expect(entries[0]!.detail).toContain(`git -C ${bare("gone")} worktree prune`);
    expect(entries[1]!.detail).toContain(`git -C ${tree("named", "docs")} switch -c docs`);
    expect(await gitText(bare("gone"), "branch", "--list")).toBe(branches);

    await gitText(bare("gone"), "worktree", "prune");
    await gitText(tree("named", "docs"), "switch", "-c", "docs");
    expect((await doctor(args)).map(({ app, status }) => [app, status])).toEqual([["gone", "fixed"]]);
    expect(await doctor(args)).toEqual([]);
  }));

test("a tag named like the default branch isn't drift", () =>
  inTemp(async (hub) => {
    const { branch, bare, doctor } = await seedHub(hub, ["alpha"]);
    await gitText(bare("alpha"), "tag", branch);
    expect(await doctor()).toEqual([]);
  }));

test("cancelling doctor lets the started checkout finish and leaves the next app alone", () =>
  inTemp(async (hub) => {
    const { branch, tree } = await seedHub(hub, apps);
    for (const app of apps) await gitText(tree(app), "checkout", "--detach");
    const controller = new AbortController();
    const started: string[] = [];
    const finished: string[] = [];
    const git: GitBackend = {
      ...realGitBackend,
      async checkout(path, target) {
        started.push(basename(path));
        controller.abort();
        await realGitBackend.checkout(path, target);
        finished.push(basename(path));
      },
    };
    await expect(runJade(doctorEffect({ hub, name: "main" }), { backends: { git }, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(finished).toEqual(["alpha"]);
    await Bun.sleep(100);
    expect(started).toEqual(["alpha"]);
    expect(await gitText(tree("alpha"), "branch", "--show-current")).toBe(branch);
    expect(await gitText(tree("beta"), "branch", "--show-current")).toBe("");
  }));
