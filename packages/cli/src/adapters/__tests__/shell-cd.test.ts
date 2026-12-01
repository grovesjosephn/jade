import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { readFileSync, existsSync } from "fs";
import { requestCd, CD_FILE_ENV } from "../shell-cd.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("requestCd", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("with JADE_CD_FILE set, writes the path there and prints nothing", async () => {
    tempDir = await createTempDir();
    const file = join(tempDir.path, "cd");
    const out: string[] = [];
    const err: string[] = [];

    const how = requestCd("/hub/workspace/feat", {
      env: { [CD_FILE_ENV]: file },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });

    expect(how).toBe("file");
    expect(readFileSync(file, "utf8")).toBe("/hub/workspace/feat\n");
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });

  test("a second request replaces the first, so the last one wins", async () => {
    tempDir = await createTempDir();
    const file = join(tempDir.path, "cd");
    requestCd("/a", { env: { [CD_FILE_ENV]: file } });
    requestCd("/b", { env: { [CD_FILE_ENV]: file } });
    expect(readFileSync(file, "utf8")).toBe("/b\n");
  });

  test("without JADE_CD_FILE, prints the path on stdout and a hint on stderr", async () => {
    tempDir = await createTempDir();
    const out: string[] = [];
    const err: string[] = [];

    const how = requestCd("/hub/main", { env: {}, out: (l) => out.push(l), err: (l) => err.push(l) });

    expect(how).toBe("printed");
    expect(out).toEqual(["/hub/main"]);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("jade shell install");
    expect(existsSync(join(tempDir.path, "cd"))).toBe(false);
  });

  test("an empty JADE_CD_FILE counts as unset", () => {
    const out: string[] = [];
    expect(requestCd("/x", { env: { [CD_FILE_ENV]: "" }, out: (l) => out.push(l), err: () => {} })).toBe("printed");
    expect(out).toEqual(["/x"]);
  });
});
