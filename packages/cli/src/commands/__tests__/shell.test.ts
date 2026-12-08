import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { makeShellInitCommand } from "../shell/init.ts";
import { makeShellInstallCommand } from "../shell/install.ts";
import { createTempDir, expectsExit, withCapturedConsole } from "../../test/helpers.ts";
import { rcBlock, wrapperScript } from "../../core/shell-integration.ts";

describe("jade shell init", () => {
  async function capture(args: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
    let out = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await makeShellInitCommand(env).run!({ args } as any);
    } finally {
      process.stdout.write = orig;
    }
    return out;
  }

  test("prints the wrapper for each shell, and nothing else", async () => {
    for (const shell of ["zsh", "bash", "fish"] as const) {
      expect(await capture({ shell })).toBe(wrapperScript(shell));
    }
  });

  test("with no argument it uses $SHELL", async () => {
    expect(await capture({}, { SHELL: "/usr/bin/fish" })).toBe(wrapperScript("fish"));
  });

  test("an unsupported shell, or no way to tell, is an error", async () => {
    await expectsExit(async () => void (await capture({ shell: "nushell" })));
    await expectsExit(async () => void (await capture({}, { SHELL: "/bin/tcsh" })));
  });
});

describe("jade shell install", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("creates the rc file with the init block", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, ".zshrc");
    await makeShellInstallCommand({ rcPath: rc, env: {} }).run!({ args: { shell: "zsh" } } as any);
    expect(readFileSync(rc, "utf8")).toBe(`${rcBlock("zsh")}\n`);
  });

  test("appends after what's there without changing it", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, ".bashrc");
    writeFileSync(rc, "export FOO=1\n");
    await makeShellInstallCommand({ rcPath: rc, env: {} }).run!({ args: { shell: "bash" } } as any);
    expect(readFileSync(rc, "utf8")).toBe(`export FOO=1\n\n${rcBlock("bash")}\n`);
  });

  test("running it again changes nothing", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, ".zshrc");
    writeFileSync(rc, "alias a=b");
    const cmd = makeShellInstallCommand({ rcPath: rc, env: {} });
    await cmd.run!({ args: { shell: "zsh" } } as any);
    const once = readFileSync(rc, "utf8");
    await cmd.run!({ args: { shell: "zsh" } } as any);
    await cmd.run!({ args: { shell: "zsh" } } as any);
    expect(readFileSync(rc, "utf8")).toBe(once);
    expect(once.split("jade shell init").length - 1).toBe(1);
  });

  test("a hand-written init line counts as already installed", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, ".zshrc");
    writeFileSync(rc, 'eval "$(jade shell init zsh)"\n');
    await makeShellInstallCommand({ rcPath: rc, env: {} }).run!({ args: { shell: "zsh" } } as any);
    expect(readFileSync(rc, "utf8")).toBe('eval "$(jade shell init zsh)"\n');
  });

  test("reports what it changed, and that a second run changed nothing", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, ".zshrc");
    const cmd = makeShellInstallCommand({ rcPath: rc, env: {} });
    const prev = process.env.JADE_PLAIN;
    process.env.JADE_PLAIN = "1";
    try {
      const first = (await withCapturedConsole(() => cmd.run!({ args: { shell: "zsh" } } as any))).join("\n");
      expect(first).toContain(`Added the jade shell integration to ${rc}`);
      expect(first).toContain("jade shell init zsh");
      const second = (await withCapturedConsole(() => cmd.run!({ args: { shell: "zsh" } } as any))).join("\n");
      expect(second).toContain("nothing changed");
    } finally {
      if (prev === undefined) delete process.env.JADE_PLAIN;
      else process.env.JADE_PLAIN = prev;
    }
  });

  test("finds the rc file from the home folder and shell, and makes fish's folder", async () => {
    tempDir = await createTempDir();
    await makeShellInstallCommand({ home: tempDir.path, env: { SHELL: "/usr/bin/fish" }, platform: "linux" }).run!({
      args: {},
    } as any);
    const fishConfig = join(tempDir.path, ".config", "fish", "config.fish");
    expect(readFileSync(fishConfig, "utf8")).toBe(`${rcBlock("fish")}\n`);

    await makeShellInstallCommand({ home: tempDir.path, env: { ZDOTDIR: join(tempDir.path, "z") } }).run!({
      args: { shell: "zsh" },
    } as any);
    expect(existsSync(join(tempDir.path, "z", ".zshrc"))).toBe(true);
  });

  test("an unsupported shell is an error and writes nothing", async () => {
    tempDir = await createTempDir();
    const rc = join(tempDir.path, "rc");
    await expectsExit(() => makeShellInstallCommand({ rcPath: rc, env: {} }).run!({ args: { shell: "csh" } } as any));
    await expectsExit(() => makeShellInstallCommand({ rcPath: rc, env: { SHELL: "/bin/csh" } }).run!({ args: {} } as any));
    expect(existsSync(rc)).toBe(false);
  });
});
