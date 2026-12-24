import { describe, expect, test } from "bun:test";
import { matchApp, matchesTicket, parsePicks, planReview } from "../review.ts";

describe("matchesTicket", () => {
  test("matches case-insensitively inside branch names", () => {
    expect(matchesTicket("feature/JADE-7-login", "JADE-7")).toBe(true);
    expect(matchesTicket("jade-7", "JADE-7")).toBe(true);
    expect(matchesTicket("fix(JADE-7): title", "jade-7")).toBe(true);
  });

  test("does not match a longer id or a prefixed one", () => {
    expect(matchesTicket("JADE-77", "JADE-7")).toBe(false);
    expect(matchesTicket("XJADE-7", "JADE-7")).toBe(false);
  });

  test("escapes regex characters in the ticket", () => {
    expect(matchesTicket("feat/a.b", "a.b")).toBe(true);
    expect(matchesTicket("feat/axb", "a.b")).toBe(false);
  });
});

describe("parsePicks", () => {
  test("parses app=branch pairs and ignores malformed ones", () => {
    const picks = parsePicks("api=feat/JADE-1-b, web=JADE-1,bogus,=x");
    expect([...picks]).toEqual([
      ["api", "feat/JADE-1-b"],
      ["web", "JADE-1"],
    ]);
  });
});

describe("planReview", () => {
  const pr = (number: number, branch: string) => ({ number, title: "JADE-1", branch });
  const matches = [
    matchApp("api", "JADE-1", ["main", "feat/JADE-1"], [pr(8, "gone"), pr(9, "feat/JADE-1")]),
    matchApp("web", "JADE-1", ["JADE-1-b", "JADE-1-a"], []),
    matchApp("lib", "JADE-1", ["main", "fix"], [pr(7, "fix")]),
    matchApp("docs", "JADE-1", ["main", "JADE-12"], []),
  ];

  test("an app needs exactly one branch, from its name or its PR", () => {
    const plan = planReview(matches, new Map(), new Set(["lib"]));
    expect(plan.matched).toEqual([
      { app: "api", branch: "feat/JADE-1", pr: 9, present: false },
      { app: "lib", branch: "fix", pr: 7, present: true },
    ]);
    expect(plan.ambiguous.map((m) => [m.app, m.branches])).toEqual([["web", ["JADE-1-a", "JADE-1-b"]]]);
    expect(plan.none).toEqual(["docs"]);
    expect(matches[0]!.unreachable).toEqual(["gone"]);
  });

  test("a pick settles an ambiguous app; one that isn't a candidate is ignored", () => {
    const plan = planReview(matches, parsePicks("web=JADE-1-b,api=nope,docs=x"), new Set());
    expect(plan.matched.map((m) => `${m.app}=${m.branch}`)).toEqual(["api=feat/JADE-1", "web=JADE-1-b", "lib=fix"]);
    expect(plan.rejectedPicks).toEqual([
      { app: "api", picked: "nope", candidates: ["feat/JADE-1"] },
      { app: "docs", picked: "x", candidates: [] },
    ]);
  });
});
