/** Names jade can use as a directory, a git remote path and a gh repo name (apps and workspaces). */
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isUsableName(name: string): boolean {
  return APP_NAME.test(name);
}

/**
 * Is a user-supplied value safe to hand git as a positional operand (a branch,
 * start point or URL)? Git reads a leading `-` as an option, and control
 * characters have no place in a ref or a URL.
 */
export function isSafeGitOperand(value: string): boolean {
  return value.length > 0 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/.test(value);
}
