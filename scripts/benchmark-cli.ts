import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(process.argv[2] ?? "packages/cli/index.ts");
const samples = Number(process.argv[3] ?? 30);
if (!Number.isSafeInteger(samples) || samples < 1) {
  throw new Error("Sample count must be a positive integer.");
}

// Each compiled build: `default` is plain `bun build --compile`, `bytecode` adds
// `--bytecode` (what `bun run build` ships since the startup work).
const builds = { default: [], bytecode: ["--bytecode"] } as const;

const cwd = await mkdtemp(join(tmpdir(), "jade-benchmark-"));
const binaryOf = (build: string) => join(cwd, `jade-${build}${process.platform === "win32" ? ".exe" : ""}`);
const hub = join(cwd, "sample hub");
const source = [process.execPath, cli];

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { cwd, stderr: "pipe", stdout: "ignore" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}`);
  }
}

function measure(command: string[]) {
  for (let index = 0; index < 3; index++) run(command);

  const timings = Array.from({ length: samples }, () => {
    const start = performance.now();
    run(command);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  const percentile = (fraction: number) =>
    Number(timings[Math.ceil(samples * fraction) - 1]!.toFixed(2));

  return { p50: percentile(0.5), p95: percentile(0.95) };
}

try {
  for (const [build, flags] of Object.entries(builds)) {
    run([process.execPath, "build", "--compile", ...flags, cli, "--outfile", binaryOf(build)]);
  }
  run([binaryOf("default"), "init", hub]);

  const scenarios = {
    help: ["--help"],
    version: ["--version"],
    statusJson: ["status", "--json", "--root", "--hub", hub],
    listJson: ["list", "--json", "--hub", hub],
  };
  const startupMs = Object.fromEntries(
    Object.entries(scenarios).map(([name, args]) => [
      name,
      {
        source: measure([...source, ...args]),
        ...Object.fromEntries(Object.keys(builds).map((build) => [build, measure([binaryOf(build), ...args])])),
      },
    ]),
  );
  console.log(JSON.stringify({
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    samples,
    compiledBytes: Object.fromEntries(
      await Promise.all(Object.keys(builds).map(async (build) => [build, (await stat(binaryOf(build))).size])),
    ),
    startupMs,
  }, null, 2));
} finally {
  await rm(cwd, { recursive: true, force: true });
}
