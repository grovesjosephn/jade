import { describe, expect, test } from "bun:test";
import { planImport, toWorkspaceName } from "../import.ts";

describe("planImport", () => {
  test("a feature branch gets a workspace named after it", () => {
    expect(planImport({ branch: "login", dirty: true }, "main", undefined)).toEqual({
      workspace: "login",
      branch: "login",
      newBranch: false,
    });
    expect(planImport({ branch: "feature/login", dirty: false }, "main", undefined)).toEqual({
      workspace: "feature-login",
      branch: "feature/login",
      newBranch: false,
    });
  });

  test("--group renames the workspace but keeps a feature branch", () => {
    expect(planImport({ branch: "login", dirty: false }, "main", "auth")).toEqual({
      workspace: "auth",
      branch: "login",
      newBranch: false,
    });
  });

  test("work on the default branch or a detached HEAD needs --group, and goes on a new branch", () => {
    expect(planImport({ branch: "main", dirty: false }, "main", undefined)).toEqual({ workspace: null });
    expect(planImport({ branch: "main", dirty: true }, "main", undefined)).toHaveProperty("error");
    expect(planImport({ branch: null, dirty: true }, "main", undefined)).toHaveProperty("error");
    // A clean detached HEAD may still hold commits no branch has
    expect(planImport({ branch: null, dirty: false }, "main", undefined)).toHaveProperty("error");
    expect(planImport({ branch: null, dirty: false }, "main", "keep")).toEqual({
      workspace: "keep",
      branch: "keep",
      newBranch: true,
    });
    expect(planImport({ branch: "main", dirty: true }, "main", "wip")).toEqual({
      workspace: "wip",
      branch: "wip",
      newBranch: true,
    });
    expect(planImport({ branch: "main", dirty: true }, "main", "main")).toHaveProperty("error");
  });

  test("toWorkspaceName flattens slashes", () => {
    expect(toWorkspaceName("a/b/c")).toBe("a-b-c");
  });
});
