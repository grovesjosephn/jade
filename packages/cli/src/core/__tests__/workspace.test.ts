import { describe, test, expect, afterEach } from "bun:test";
import { resolveWorkspace } from "../workspace.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";

describe("resolveWorkspace", () => {
  let fx: HubFixture | undefined;
  afterEach(async () => {
    await fx?.tempDir.cleanup();
    fx = undefined;
  });

  test("each app carries its home: .bare/<app> in a hub, present or not", async () => {
    fx = await createHubFixture(["api", "web"]);
    const main = await resolveWorkspace(fx.root, "main");
    expect(main.apps.map((a) => [a.name, a.repoPath, a.present])).toEqual([
      ["api", fx.barePath("api"), true],
      ["web", fx.barePath("web"), true],
    ]);
    const missing = await resolveWorkspace(fx.root, "nope");
    expect(missing.apps.map((a) => [a.repoPath, a.present])).toEqual([
      [fx.barePath("api"), false],
      [fx.barePath("web"), false],
    ]);
  });
});
