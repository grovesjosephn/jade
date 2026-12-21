import { describe, test, expect } from "bun:test";
import { join } from "path";
import { mkdtemp, rm, readFile, mkdir } from "fs/promises";
import { $ } from "bun";

/**
 * Spawning the compiled binary and running `skills install` creates `.cursor/`; some
 * sandboxes EPERM that in child processes. Run explicitly:
 *   `bun run test:embed`
 */
const runCompileEmbed = process.env.JADE_VERIFY_COMPILE_EMBED === "1";

/**
 * Ensures `bun build --compile` inlines text imports from `skills/` so the binary
 * does not need a sibling `skills/` directory at runtime. Built the way
 * `bun run build` builds the release binary (with `--bytecode`), and without
 * it, since both must embed the text.
 */
const pkg = await Bun.file(join(import.meta.dir, "../../../package.json")).json();
describe.skipIf(!runCompileEmbed)("skills embed (compile)", () => {
  test("the release build is a bytecode build", () => {
    expect(pkg.scripts.build).toContain("--bytecode");
  });

  test.each([["--bytecode"], [""]])(
    "compiled jade binary (%p) installs skills and shows its logo without the repo on disk",
    async (flag) => {
      const tmp = await mkdtemp(join(process.cwd(), "jade-compile-verify-"));
      const bin = join(tmp, "jade-bin");
      const out = join(tmp, "project");
      await mkdir(out, { recursive: true });
      try {
        const flags = flag ? [flag] : [];
        await $`bun build --compile ${flags} ./index.ts --outfile ${bin}`.cwd(process.cwd());
        await $`${bin} skills install --project ${out}`;
        const md = await readFile(join(out, ".cursor", "skills", "jade-workspace", "SKILL.md"), "utf8");
        expect(md).toContain("name: jade-workspace");
        const logo = await readFile(join(import.meta.dir, "../../../../../docs/brand/ascii/jade-lockup.txt"), "utf8");
        expect((await $`${bin}`.cwd(out).text()).startsWith(logo)).toBe(true);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );
});
