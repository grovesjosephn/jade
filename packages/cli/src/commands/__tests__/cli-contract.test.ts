import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const entry = resolve(import.meta.dir, "../../../index.ts");
let cwd: string;
let hub: string;
let env: Record<string, string | undefined>;

function run(command: string[], from: string, extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync(command, {
    cwd: from,
    env: { ...env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function jade(args: string[], from = hub, extraEnv?: Record<string, string>) {
  return run([process.execPath, entry, ...args], from, extraEnv);
}

function success(result: ReturnType<typeof run>) {
  if (result.exitCode !== 0) throw new Error(JSON.stringify(result));
  return result.stdout;
}

beforeAll(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), "jade-cli-contract-")));
  hub = join(cwd, "sample hub");
  env = {
    PATH: process.env.PATH,
    HOME: cwd,
    XDG_STATE_HOME: join(cwd, "state"),
    JADE_PLAIN: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(cwd, "api");
  success(run(["git", "init", "--initial-branch=main", repo], cwd));
  success(run([
    "git", "-C", repo, "-c", "user.name=Jade Test", "-c", "user.email=jade@invalid",
    "commit", "--allow-empty", "-m", "Initial commit",
  ], cwd));
  success(jade(["init", hub], cwd));
  success(jade(["add", repo]));
  success(jade(["new", "feature", "--all"]));
});

afterAll(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

test("Herdr can read the legacy summary flag, named workspace and workspace list", () => {
  const inside = join(hub, "workspace", "feature", "api");
  const legacy = jade(["status", "--json", "--root"], inside);
  const summary = jade(["status", "--summary", "--json"], inside);
  expect(legacy.stderr).toContain("--root is deprecated");
  expect(summary.stderr).toBe("");
  const status = JSON.parse(success(legacy));
  expect(JSON.parse(success(summary))).toEqual(status);
  expect(status).toMatchObject({ view: "hub", stage: "hub", hub, root: hub });
  expect(status.workspaces).toEqual(expect.arrayContaining(["main", "feature"]));
  expect(status.groups).toEqual(status.workspaces);

  const workspace = JSON.parse(success(jade(["status", "feature", "--json"])));
  expect(workspace).toMatchObject({
    view: "workspace",
    hub,
    workspace: "feature",
    path: join(hub, "workspace", "feature"),
    apps: [expect.objectContaining({ name: "api", branch: "feature" })],
    attention: expect.any(Array),
  });

  const listing = JSON.parse(success(jade(["workspace", "list", "--json"])));
  expect(listing.groups).toEqual(listing.workspaces);
  expect(listing.workspaces).toContainEqual({ name: "feature", apps: [{ name: "api", branch: "feature" }] });
  const navigation = JSON.parse(success(jade(["list", "--json"])));
  expect(navigation).toMatchObject({ stage: "hub", scope: hub, hub });
  expect(navigation.targets).toContainEqual(expect.objectContaining({ name: "feature", kind: "workspace" }));
});

test("a JSON command failure leaves stdout empty and writes a JSON error to stderr", () => {
  const failure = jade(["workspace", "list", "--json"], cwd);
  expect(failure.exitCode).toBe(1);
  expect(failure.stdout).toBe("");
  expect(JSON.parse(failure.stderr)).toMatchObject({ error: { message: expect.stringContaining("Not in a jade hub") } });
});

test("nested workspace new and deprecated workspace add remain callable", () => {
  success(jade(["workspace", "new", "nested", "--all"]));
  const deprecated = jade(["workspace", "add", "legacy", "--all"]);
  expect(success(deprecated)).not.toContain("deprecated");
  expect(deprecated.stderr).toContain("jade workspace add <name> is deprecated");

  for (const name of ["nested", "legacy"]) {
    const workspace = JSON.parse(success(jade(["status", name, "--json"])));
    expect(workspace.apps).toEqual([expect.objectContaining({ name: "api", branch: name })]);
  }
});

test("switch preserves the shell path and file protocols", async () => {
  const target = join(hub, "workspace", "feature", "api");
  const standalone = jade(["switch", "feature/api"]);
  expect(success(standalone)).toBe(`${target}\n`);
  expect(standalone.stderr).toContain("jade shell install");

  const cdFile = join(cwd, "cd-file");
  const wrapped = jade(["switch", "feature/api"], hub, { JADE_CD_FILE: cdFile });
  expect(success(wrapped)).toBe("");
  expect(wrapped.stderr).toBe("");
  expect(await Bun.file(cdFile).text()).toBe(`${target}\n`);
});

test("Bash can source shell init stdout and switch its own directory", async () => {
  const bash = jade(["shell", "init", "bash"]);
  const wrapper = success(bash);
  expect(bash.stderr).toBe("");
  const launcher = join(cwd, "jade");
  await Bun.write(launcher, '#!/bin/bash\nexec "$JADE_TEST_BUN" "$JADE_TEST_ENTRY" "$@"\n');
  await chmod(launcher, 0o755);
  const switched = run(
    ["bash", "--noprofile", "--norc", "-ec", `${wrapper}\njade switch feature/api\npwd`],
    hub,
    { PATH: `${cwd}:${env.PATH}`, JADE_TEST_BUN: process.execPath, JADE_TEST_ENTRY: entry, TMPDIR: cwd },
  );
  expect(success(switched)).toBe(`${join(hub, "workspace", "feature", "api")}\n`);
  expect(switched.stderr).toBe("");
  const zsh = jade(["shell", "init", "zsh"]);
  expect(success(zsh)).toBe(wrapper);
  expect(zsh.stderr).toBe("");
  const fish = jade(["shell", "init", "fish"]);
  expect(success(fish)).toContain("\nfunction jade\n");
  expect(fish.stderr).toBe("");
});

test("the logo shows for bare jade and, in a terminal, for root help only", async () => {
  const brand = resolve(import.meta.dir, "../../../../../docs/brand");
  const ascii = await Bun.file(join(brand, "ascii/jade-lockup.txt")).text();
  const color = await Bun.file(join(brand, "unicode/jade-lockup.ans")).text();
  const help = success(jade(["--help"]));
  expect(Bun.stripANSI(help)).toStartWith("Multi-repo hubs");
  expect(success(jade(["-h"]))).toBe(help);
  expect(success(jade([]))).toBe(`${ascii}\n${help}`);

  const terminal = async (args: string[], extra: Record<string, string> = {}) => {
    let output = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn([process.execPath, entry, ...args], {
      cwd: hub,
      env: { ...env, JADE_PLAIN: undefined, TERM: "xterm-256color", LANG: "en_US.UTF-8", COLORTERM: "truecolor", ...extra },
      terminal: { cols: 100, rows: 40, data: (_, chunk) => void (output += decoder.decode(chunk, { stream: true })) },
    });
    const exitCode = await child.exited;
    await Bun.sleep(50);
    child.terminal?.close();
    if (exitCode !== 0) throw new Error(output);
    return output.replaceAll("\r\n", "\n");
  };
  for (const args of [[], ["--help"], ["-h"]]) expect(await terminal(args)).toStartWith(color);
  expect(await terminal([], { NO_COLOR: "1" })).toStartWith(ascii);
  for (const args of [["--version"], ["status", "--json"], ["list", "--help"]]) {
    const output = await terminal(args);
    expect(output).not.toContain(color.split("\n")[3]!);
    expect(output).not.toContain(ascii.split("\n")[3]!);
  }
});
