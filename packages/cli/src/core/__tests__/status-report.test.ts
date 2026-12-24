import { describe, expect, test } from "bun:test";
import { resolveStatusTarget } from "../status-report.ts";

describe("resolveStatusTarget", () => {
  const root = "/ws";

  test("an explicit name selects that workspace", () => {
    expect(
      resolveStatusTarget({ hub: root, explicitName: "feat-x", summary: false, cwd: root })
    ).toEqual({ view: "workspace", name: "feat-x" });
  });

  test("an explicit name beats --root", () => {
    expect(
      resolveStatusTarget({ hub: root, explicitName: "feat-x", summary: true, cwd: root })
    ).toEqual({ view: "workspace", name: "feat-x" });
  });

  test("--root beats the current directory's workspace", () => {
    expect(
      resolveStatusTarget({ hub: root, summary: true, cwd: "/ws/workspace/feat-x/app1" })
    ).toEqual({ view: "hub" });
  });

  test("a cwd inside a named workspace selects it", () => {
    expect(
      resolveStatusTarget({ hub: root, summary: false, cwd: "/ws/workspace/feat-x/app1" })
    ).toEqual({ view: "workspace", name: "feat-x" });
  });

  test("a cwd inside main selects main", () => {
    expect(
      resolveStatusTarget({ hub: root, summary: false, cwd: "/ws/main/app1" })
    ).toEqual({ view: "workspace", name: "main" });
  });

  test("the hub itself falls back to the root view", () => {
    expect(resolveStatusTarget({ hub: root, summary: false, cwd: root })).toEqual({
      view: "hub",
    });
  });

  test("a cwd outside the workspace falls back to the root view", () => {
    expect(
      resolveStatusTarget({ hub: root, summary: false, cwd: "/somewhere/else" })
    ).toEqual({ view: "hub" });
  });
});
