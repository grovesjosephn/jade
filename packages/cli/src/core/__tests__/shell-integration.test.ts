import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import {
  RC_MARKER_BEGIN,
  RC_MARKER_END,
  detectShell,
  isShell,
  rcBlock,
  rcPathFor,
  wrapperScript,
} from "../shell-integration.ts";
import { runProcess } from "../../adapters/process.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("wrapperScript", () => {
  test("zsh and bash get the same function, defined as `jade`, calling the real binary with JADE_CD_FILE", () => {
    expect(wrapperScript("zsh")).toBe(wrapperScript("bash"));
    expect(wrapperScript("bash")).toBe(`# jade shell integration: lets 'jade switch' change this shell's directory.
jade() {
  local cd_file exit_code target
  cd_file="$(mktemp "\${TMPDIR:-/tmp}/jade-cd.XXXXXX")" || { command jade "$@"; return $?; }
  JADE_CD_FILE="$cd_file" command jade "$@"
  exit_code=$?
  if [ -s "$cd_file" ]; then
    target="$(cat "$cd_file")"
    if [ -n "$target" ] && [ -d "$target" ]; then
      builtin cd -- "$target"
    fi
  fi
  rm -f "$cd_file"
  return $exit_code
}
`);
  });

  test("fish gets a function, with the same protocol", () => {
    expect(wrapperScript("fish")).toBe(`# jade shell integration: lets 'jade switch' change this shell's directory.
function jade
    set -l tmp_dir /tmp
    if set -q TMPDIR; and test -n "$TMPDIR"
        set tmp_dir $TMPDIR
    end
    set -l cd_file (mktemp "$tmp_dir/jade-cd.XXXXXX")
    or begin
        command jade $argv
        return $status
    end
    env JADE_CD_FILE=$cd_file jade $argv
    set -l exit_code $status
    if test -s "$cd_file"
        set -l target (cat "$cd_file")
        if test -n "$target"; and test -d "$target"
            cd -- "$target"
        end
    end
    rm -f "$cd_file"
    return $exit_code
end
`);
  });
});

describe("rcBlock", () => {
  test("posix shells eval the output of `jade shell init`, only when jade is installed", () => {
    expect(rcBlock("zsh")).toBe(
      [
        "# >>> jade shell integration >>>",
        "if command -v jade >/dev/null 2>&1; then",
        '  eval "$(command jade shell init zsh)"',
        "fi",
        "# <<< jade shell integration <<<",
      ].join("\n")
    );
    expect(rcBlock("bash")).toContain("jade shell init bash");
  });

  test("fish sources it", () => {
    expect(rcBlock("fish")).toBe(
      [
        RC_MARKER_BEGIN,
        "if type -q jade",
        "    command jade shell init fish | source",
        "end",
        RC_MARKER_END,
      ].join("\n")
    );
  });
});

describe("rcPathFor", () => {
  const base = { home: "/home/u", exists: () => false };

  test("zsh honours ZDOTDIR", () => {
    expect(rcPathFor("zsh", base)).toBe("/home/u/.zshrc");
    expect(rcPathFor("zsh", { ...base, zdotdir: "/z" })).toBe("/z/.zshrc");
  });

  test("fish honours XDG_CONFIG_HOME", () => {
    expect(rcPathFor("fish", base)).toBe("/home/u/.config/fish/config.fish");
    expect(rcPathFor("fish", { ...base, xdgConfigHome: "/x" })).toBe("/x/fish/config.fish");
  });

  test("bash uses .bashrc, except on macOS where only .bash_profile exists", () => {
    expect(rcPathFor("bash", base)).toBe("/home/u/.bashrc");
    expect(rcPathFor("bash", { ...base, platform: "darwin", exists: (p) => p.endsWith(".bash_profile") })).toBe(
      "/home/u/.bash_profile"
    );
    expect(rcPathFor("bash", { ...base, platform: "darwin", exists: () => true })).toBe("/home/u/.bashrc");
    expect(rcPathFor("bash", { ...base, platform: "linux", exists: (p) => p.endsWith(".bash_profile") })).toBe(
      "/home/u/.bashrc"
    );
  });
});

describe("shell detection", () => {
  test("from $SHELL", () => {
    expect(detectShell("/bin/zsh")).toBe("zsh");
    expect(detectShell("/usr/local/bin/fish")).toBe("fish");
    expect(detectShell("/bin/tcsh")).toBeNull();
    expect(detectShell(undefined)).toBeNull();
  });

  test("isShell", () => {
    expect(isShell("bash")).toBe(true);
    expect(isShell("powershell")).toBe(false);
  });
});

/**
 * Run the wrapper in a real shell against a stand-in `jade` binary, to check
 * that it actually changes directory and passes the exit code through.
 */
describe("wrapper in a real shell", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  async function setup() {
    tempDir = await createTempDir();
    const bin = join(tempDir.path, "bin");
    const dest = join(tempDir.path, "dest");
    mkdirSync(bin);
    mkdirSync(dest);
    // Stand-in binary: `jade go` asks for a cd; `jade fail` exits 3 after asking; anything else asks for nothing.
    const stub = `#!/bin/sh
case "$1" in
  go) printf '%s\\n' "${dest}" > "$JADE_CD_FILE"; exit 0 ;;
  fail) printf '%s\\n' "${dest}" > "$JADE_CD_FILE"; exit 3 ;;
  missing) printf '%s\\n' "${dest}/nope" > "$JADE_CD_FILE"; exit 0 ;;
  *) echo "args: $*"; exit 0 ;;
esac
`;
    writeFileSync(join(bin, "jade"), stub);
    chmodSync(join(bin, "jade"), 0o755);
    return { bin, dest };
  }

  for (const shell of ["bash", "zsh"] as const) {
    const available = Bun.which(shell) !== null;
    const run = available ? test : test.skip;

    run(`${shell}: cds to the requested path and keeps the exit code`, async () => {
      const { bin, dest } = await setup();
      const script = `${wrapperScript(shell)}\ncd /\njade go; code=$?; echo "pwd=$PWD code=$code"\njade fail; code=$?; echo "pwd=$PWD code=$code"`;
      const r = await runProcess(Bun.which(shell)!, ["-c", script], {
        env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir.path },
      });
      expect(r.stdout.trim().split("\n")).toEqual([`pwd=${dest} code=0`, `pwd=${dest} code=3`]);
    });

    run(`${shell}: stays put when nothing was requested, passes arguments through, ignores a missing folder`, async () => {
      const { bin, dest } = await setup();
      const script = `${wrapperScript(shell)}\ncd /\njade list --json; echo "pwd=$PWD"\njade missing; echo "pwd=$PWD"`;
      const r = await runProcess(Bun.which(shell)!, ["-c", script], {
        env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir.path },
      });
      expect(r.stdout.trim().split("\n")).toEqual(["args: list --json", "pwd=/", "pwd=/"]);
      expect(dest).toBeTruthy();
    });

    run(`${shell}: the install block loads the wrapper from \`jade shell init\``, async () => {
      const { bin, dest } = await setup();
      // The stand-in's `shell init` prints a wrapper for this shell, as the real binary would.
      writeFileSync(
        join(bin, "jade-real"),
        `#!/bin/sh\ncat <<'EOF'\n${wrapperScript(shell)}EOF\n`
      );
      chmodSync(join(bin, "jade-real"), 0o755);
      writeFileSync(
        join(bin, "jade"),
        `#!/bin/sh\nif [ "$1" = shell ]; then exec "$(dirname "$0")/jade-real"; fi\nprintf '%s\\n' "${dest}" > "$JADE_CD_FILE"\n`
      );
      chmodSync(join(bin, "jade"), 0o755);
      const r = await runProcess(Bun.which(shell)!, ["-c", `${rcBlock(shell)}\ncd /\njade go\necho "pwd=$PWD"`], {
        env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir.path },
      });
      expect(r.stdout.trim()).toBe(`pwd=${dest}`);
    });
  }
});
