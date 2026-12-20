// Import as text so the standalone executable includes the approved artwork.
import color from "../../../../docs/brand/unicode/jade-lockup.ans" with { type: "text" };
import colorIcon from "../../../../docs/brand/unicode/kite-small.ans" with { type: "text" };
import ascii from "../../../../docs/brand/ascii/jade-lockup.txt" with { type: "text" };
import asciiIcon from "../../../../docs/brand/ascii/kite-small.txt" with { type: "text" };

export function welcomeLogo(
  args: string[],
  tty: boolean,
  columns: number,
  env: Record<string, string | undefined>,
): string {
  const rootHelp = args.length === 1 && (args[0] === "-h" || args[0] === "--help");
  if (args.length && !(tty && rootHelp)) return "";

  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  const useColor =
    tty && env.JADE_PLAIN !== "1" && !env.NO_COLOR && env.TERM !== "dumb" &&
    /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") && /utf-?8/i.test(locale);

  const variants = useColor ? [color, ascii, colorIcon, asciiIcon] : [ascii, asciiIcon];
  return variants.find((art) =>
    art.split("\n").every((line) => Bun.stringWidth(line) <= columns)
  ) ?? "";
}
