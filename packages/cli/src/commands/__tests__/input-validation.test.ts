import { describe, test, expect, afterEach } from "bun:test";
import { existsSync } from "fs";
import { join } from "path";
import { makeAddCommand } from "../add.ts";
import { makeCheckoutCommand } from "../checkout.ts";
import { makeReviewCommand } from "../review.ts";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import { makeWorkspaceRemoveCommand } from "../workspace/remove.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { realConfigBackend } from "../../core/config-backend.ts";
import { GitError } from "../../adapters/git-process.ts";
import { isSafeGitOperand } from "../../core/layout.ts";
import { redactUrls } from "../../core/redact.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { expectsExit } from "../../test/helpers.ts";

/**
 * Names and URLs typed on the command line end up as paths that are deleted,
 * and as operands git would read as options. Each must be refused up front.
 */
describe("command input validation", () => {
  let fx: HubFixture;
  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
  });

  test("workspace remove refuses names that resolve outside workspace/", async () => {
    fx = await createHubFixture(["api"]);
    const remove = makeWorkspaceRemoveCommand(fx.mock.git, realFileSystemBackend);

    // '..' resolves to the hub itself, an absolute path to anywhere
    for (const name of ["..", "../main", fx.tempDir.path, "a/b"]) {
      await expectsExit(() => remove.run!({ args: { name, hub: fx.root } } as any));
    }
    expect(existsSync(join(fx.root, "jade.json"))).toBe(true);
    expect(existsSync(fx.appPath("main", "api"))).toBe(true);
    expect(existsSync(fx.tempDir.path)).toBe(true);
  });

  test("workspace new refuses unusable names and option-like --from values", async () => {
    fx = await createHubFixture(["api"]);
    const add = makeWorkspaceNewCommand(fx.mock.git, async (apps) => apps, realFileSystemBackend);

    await expectsExit(() => add.run!({ args: { name: "-f", hub: fx.root, all: true } } as any));
    await expectsExit(() => add.run!({ args: { name: "../x", hub: fx.root, all: true } } as any));
    await expectsExit(() => add.run!({ args: { name: "feat-x", from: "--detach", hub: fx.root, all: true } } as any));
    expect(existsSync(join(fx.root, "workspace", "-f"))).toBe(false);
  });

  test("add refuses option-like input, and app names that aren't plain", async () => {
    fx = await createHubFixture([]);
    const add = makeAddCommand(fx.mock.git);

    await expectsExit(() =>
      add.run!({ args: { repoNameOrUrl: "--config=core.sshCommand=evil://x", hub: fx.root } } as any)
    );
    await expectsExit(() =>
      add.run!({ args: { repoNameOrUrl: "https://github.com/org/app", name: "../escape", hub: fx.root } } as any)
    );
    expect(fx.mock.calls.filter((c) => c.method === "cloneBare")).toEqual([]);
  });

  test("checkout refuses a branch git would read as an option", async () => {
    fx = await createHubFixture(["api"]);
    const checkout = makeCheckoutCommand(fx.mock.git, realFileSystemBackend);

    await expectsExit(() => checkout.run!({ args: { branch: "--detach", hub: fx.root } } as any));
    expect(fx.mock.calls.filter((c) => c.method === "checkout")).toEqual([]);
  });

  test("review refuses a ticket that isn't a plain id", async () => {
    fx = await createHubFixture(["api"]);
    const gh = async () => ({ ok: true, output: "[]" });
    const review = makeReviewCommand(fx.mock.git, realFileSystemBackend, realConfigBackend, gh);

    for (const ticket of ["-x", "repo:evil/other", "a b"]) {
      await expectsExit(() => review.run!({ args: { ticket, hub: fx.root, gh: true } } as any));
    }
  });
});

describe("isSafeGitOperand", () => {
  test("allows ordinary refs and URLs, refuses options and control characters", () => {
    for (const ok of ["main", "feature/JADE-7", "origin/main~2", "v1.2.3", "https://github.com/org/app", "git@github.com:org/app.git"]) {
      expect(isSafeGitOperand(ok)).toBe(true);
    }
    for (const bad of ["", "-f", "--detach", "a\nb", "a\0b"]) expect(isSafeGitOperand(bad)).toBe(false);
  });
});

describe("redactUrls", () => {
  test("hides credentials embedded in URLs and leaves everything else alone", () => {
    expect(redactUrls("clone https://user:tok3n@github.com/org/app failed")).toBe("clone https://***@github.com/org/app failed");
    expect(redactUrls("ssh://deploy@host/repo.git and https://github.com/org/app")).toBe("ssh://***@host/repo.git and https://github.com/org/app");
    expect(redactUrls("git@github.com:org/app.git")).toBe("git@github.com:org/app.git");
  });

  test("a git failure message never carries the credential", () => {
    const err = new GitError(["clone", "--bare", "https://u:secret@h/x", "/dest"], undefined, 128, "fatal: unable to access 'https://u:secret@h/x/'");
    expect(err.message).not.toContain("secret");
    expect(err.message).toContain("https://***@h/x");
  });
});
