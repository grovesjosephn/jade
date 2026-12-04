import { join } from "path";

/**
 * Shell integration: the wrapper function that makes `jade switch` able to
 * change the shell's directory, and the init line `jade shell install` puts in
 * an rc file. Pure: it builds text and picks paths, nothing here touches disk.
 * The cd protocol itself (JADE_CD_FILE) is in adapters/shell-cd.ts.
 */

export const SHELLS = ["zsh", "bash", "fish"] as const;
export type Shell = (typeof SHELLS)[number];

export function isShell(value: string): value is Shell {
  return (SHELLS as readonly string[]).includes(value);
}

/** The shell named by $SHELL (`/bin/zsh` -> zsh), when it's one jade supports */
export function detectShell(shellEnv: string | undefined): Shell | null {
  const name = (shellEnv ?? "").split("/").pop() ?? "";
  return isShell(name) ? name : null;
}

/**
 * The wrapper: a function named `jade` that runs the real binary with
 * JADE_CD_FILE pointing at a temp file, and after it exits `cd`s to the path
 * found there, if any. The binary's exit code is passed through.
 */
export function wrapperScript(shell: Shell): string {
  if (shell === "fish") return FISH_WRAPPER;
  return POSIX_WRAPPER;
}

// bash and zsh share one body: `local`, `command`, `builtin cd` and `[ ]` mean the same in both.
const POSIX_WRAPPER = `# jade shell integration: lets 'jade switch' change this shell's directory.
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
`;

const FISH_WRAPPER = `# jade shell integration: lets 'jade switch' change this shell's directory.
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
`;

export const RC_MARKER_BEGIN = "# >>> jade shell integration >>>";
export const RC_MARKER_END = "# <<< jade shell integration <<<";

/**
 * What `jade shell install` appends: the wrapper is loaded from the binary
 * itself on every shell start, so upgrading jade upgrades the wrapper, and a
 * machine without jade on PATH just skips it.
 */
export function rcBlock(shell: Shell): string {
  const body =
    shell === "fish"
      ? `if type -q jade\n    command jade shell init fish | source\nend`
      : `if command -v jade >/dev/null 2>&1; then\n  eval "$(command jade shell init ${shell})"\nfi`;
  return `${RC_MARKER_BEGIN}\n${body}\n${RC_MARKER_END}`;
}

export interface RcEnv {
  home: string;
  /** $ZDOTDIR, for zsh */
  zdotdir?: string;
  /** $XDG_CONFIG_HOME, for fish */
  xdgConfigHome?: string;
  platform?: string;
  /** Whether a file exists; decides between .bashrc and .bash_profile on macOS */
  exists: (path: string) => boolean;
}

/**
 * The rc file an init line belongs in. bash on macOS opens login shells, which
 * read .bash_profile and not .bashrc, so use it when it's the only one there.
 */
export function rcPathFor(shell: Shell, env: RcEnv): string {
  if (shell === "zsh") return join(env.zdotdir || env.home, ".zshrc");
  if (shell === "fish") return join(env.xdgConfigHome || join(env.home, ".config"), "fish", "config.fish");
  const bashrc = join(env.home, ".bashrc");
  const profile = join(env.home, ".bash_profile");
  if (env.platform === "darwin" && !env.exists(bashrc) && env.exists(profile)) return profile;
  return bashrc;
}
