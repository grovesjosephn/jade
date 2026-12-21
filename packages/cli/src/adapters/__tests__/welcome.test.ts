import { expect, test } from "bun:test";
import { welcomeLogo } from "../welcome.ts";

const env = { LANG: "en_US.UTF-8", COLORTERM: "truecolor" };

test("root help uses the color lockup on UTF-8 truecolor terminals", () => {
  const logo = welcomeLogo([], true, 68, env);
  expect(logo).toContain("\x1b[");
  expect(logo.trimEnd().split("\n")).toHaveLength(13);
  for (const flag of ["--help", "-h"]) {
    expect(welcomeLogo([flag], true, 80, env)).toBe(logo);
    expect(welcomeLogo([flag], false, 80, env)).toBe("");
  }
});

test("plain and unsupported terminals use ASCII", () => {
  const plain = welcomeLogo([], false, 80, env);
  expect(plain).toMatch(/^[ -~\n]+$/);
  for (const overrides of [
    { NO_COLOR: "1" }, { JADE_PLAIN: "1" }, { TERM: "dumb" },
    { LC_ALL: "C" }, { COLORTERM: "" },
  ]) {
    expect(welcomeLogo([], true, 80, { ...env, ...overrides })).toBe(plain);
  }
});

test("small terminals get a fitting icon or no logo", () => {
  const icon = welcomeLogo([], true, 16, env);
  expect(icon).toContain("\x1b[");
  expect(icon.split("\n").every(line => Bun.stringWidth(line) <= 16)).toBe(true);
  expect(welcomeLogo([], true, 13, env)).toBe("");
});

test("commands and version never get a logo", () => {
  for (const args of [["--version"], ["status", "--json"], ["list", "--help"]]) {
    expect(welcomeLogo(args, true, 80, env)).toBe("");
  }
});
