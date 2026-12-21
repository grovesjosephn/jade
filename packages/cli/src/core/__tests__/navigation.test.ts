import { describe, test, expect } from "bun:test";
import {
  type NavigationApp,
  type NavigationTarget,
  isManagedWorktreePath,
  locateTarget,
  resolveTarget,
  unmanagedTargetName,
} from "../navigation.ts";

const app = (name: string, path: string): NavigationApp => ({ name, path, branch: "main", detached: false, dirty: false });

const targets: NavigationTarget[] = [
  { name: "main", path: "/hub/main", kind: "default", apps: [app("api", "/hub/main/api"), app("web", "/hub/main/web")] },
  { name: "feat", path: "/hub/workspace/feat", kind: "workspace", apps: [app("api", "/hub/workspace/feat/api")] },
  { name: "api@hotfix/x", path: "/elsewhere/api-hotfix", kind: "unmanaged", apps: [app("api", "/elsewhere/api-hotfix")] },
];

describe("resolveTarget", () => {
  test("a workspace name resolves to the workspace folder", () => {
    const r = resolveTarget(targets, "feat");
    expect(r).toEqual({ ok: true, target: targets[1]!, app: null, path: "/hub/workspace/feat" });
  });

  test("main resolves by name like any workspace", () => {
    const r = resolveTarget(targets, "main");
    expect(r.ok && r.path).toBe("/hub/main");
  });

  test("name/app lands inside the app's worktree", () => {
    const r = resolveTarget(targets, "feat/api");
    expect(r.ok && r.path).toBe("/hub/workspace/feat/api");
    expect(r.ok && r.app?.name).toBe("api");
  });

  test("^ is the default checkout, and takes an app", () => {
    expect(resolveTarget(targets, "^")).toMatchObject({ ok: true, path: "/hub/main" });
    expect(resolveTarget(targets, "^/web")).toMatchObject({ ok: true, path: "/hub/main/web" });
  });

  test("- is the previous target, and takes an app", () => {
    expect(resolveTarget(targets, "-", "feat")).toMatchObject({ ok: true, path: "/hub/workspace/feat" });
    expect(resolveTarget(targets, "-/api", "feat")).toMatchObject({ ok: true, path: "/hub/workspace/feat/api" });
  });

  test("- without a previous target is an error naming the targets", () => {
    const r = resolveTarget(targets, "-", null);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("no previous target");
    expect(!r.ok && r.error).toContain("main, feat");
  });

  test("- whose previous target is gone is an error", () => {
    const r = resolveTarget(targets, "-", "deleted");
    expect(!r.ok && r.error).toContain("'deleted' no longer exists");
  });

  test("^ with no default checkout is an error", () => {
    const r = resolveTarget([targets[1]!], "^");
    expect(!r.ok && r.error).toContain("no default checkout");
  });

  test("an unknown name lists the targets", () => {
    const r = resolveTarget(targets, "nope");
    expect(!r.ok && r.error).toBe("No target named 'nope'. Targets: main, feat, api@hotfix/x");
  });

  test("an unknown app lists the target's apps", () => {
    const r = resolveTarget(targets, "feat/web");
    expect(!r.ok && r.error).toBe("'feat' has no app named 'web'. Apps: api");
  });

  test("an unmanaged target whose name has a slash resolves by exact name before splitting", () => {
    const r = resolveTarget(targets, "api@hotfix/x");
    expect(r).toMatchObject({ ok: true, path: "/elsewhere/api-hotfix" });
  });

  test("a trailing or leading slash is not a name/app", () => {
    expect(resolveTarget(targets, "feat/").ok).toBe(false);
    expect(resolveTarget(targets, "/api").ok).toBe(false);
  });
});

describe("locateTarget", () => {
  test("finds the workspace and app a directory is inside", () => {
    expect(locateTarget(targets, "/hub/workspace/feat/api/src")).toMatchObject({
      target: { name: "feat" },
      app: { name: "api" },
    });
  });

  test("a workspace's own folder has no app", () => {
    expect(locateTarget(targets, "/hub/workspace/feat")).toMatchObject({ target: { name: "feat" }, app: null });
  });

  test("outside every target is null, and a sibling with a shared prefix doesn't match", () => {
    expect(locateTarget(targets, "/hub")).toBeNull();
    expect(locateTarget(targets, "/hub/workspace/feature")).toBeNull();
  });
});

describe("isManagedWorktreePath", () => {
  const hubs = ["/hub", "/real/hub"];

  test("main/<app> and workspace/<name>/<app> are managed, under either spelling of the hub", () => {
    expect(isManagedWorktreePath(hubs, "api", "/hub/main/api", ["main", "feat"])).toBe(true);
    expect(isManagedWorktreePath(hubs, "api", "/real/hub/workspace/feat/api", ["main", "feat"])).toBe(true);
  });

  test("other places, even inside the hub, are not", () => {
    expect(isManagedWorktreePath(hubs, "api", "/hub/workspace/feat/api-hotfix", ["main", "feat"])).toBe(false);
    expect(isManagedWorktreePath(hubs, "api", "/hub/main/web", ["main", "feat"])).toBe(false);
    expect(isManagedWorktreePath(hubs, "api", "/hub/main/api/nested", ["main", "feat"])).toBe(false);
    expect(isManagedWorktreePath(hubs, "api", "/hub/.bare/api", ["main", "feat"])).toBe(false);
    expect(isManagedWorktreePath(hubs, "api", "/tmp/api", ["main", "feat"])).toBe(false);
    // workspace/feat and main are themselves checkouts, so they aren't listed as workspaces.
    expect(isManagedWorktreePath(hubs, "api", "/hub/workspace/feat/api", ["main"])).toBe(false);
    expect(isManagedWorktreePath(hubs, "api", "/hub/main/api", ["feat"])).toBe(false);
  });
});

describe("unmanagedTargetName", () => {
  test("branch, or short hash when detached", () => {
    expect(unmanagedTargetName("api", { branch: "hotfix" })).toBe("api@hotfix");
    expect(unmanagedTargetName("api", { head: "abcdef0123456789" })).toBe("api@abcdef0");
    expect(unmanagedTargetName("api", {})).toBe("api@detached");
  });
});
