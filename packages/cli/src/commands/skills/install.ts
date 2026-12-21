import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../../runtime/errors.ts";
import { attempt } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { Files } from "../../runtime/services.ts";
import { resolve } from "path";
import { homedir } from "os";
import { bundledSkillPackages } from "../../bundled-skills/registry.ts";
import {
  installBundledSkillPackages,
  resolveSkillsInstallTargets,
  SKILLS_INSTALL_DEST_SEGMENTS,
  type SkillsInstallTargetArg,
} from "../../bundled-skills/install.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";

const VALID_TARGETS = new Set<SkillsInstallTargetArg>(["cursor", "claude", "all"]);
const VALID_SCOPES = new Set(["project", "user"]);

const skillsInstallEffect = Effect.fn("jade.skills.install")(function* (args: {
  project?: string;
  scope?: string;
  target?: string;
}) {
  const projectArg = args.project;
  const scopeArg = args.scope ?? "project";
  const targetArg = args.target;
  const refuse = (message: string) => new CommandFailed({ message, raw: true });

  if (!VALID_SCOPES.has(scopeArg)) {
    return yield* refuse(`jade skills install: invalid --scope "${scopeArg}" (expected project or user)`);
  }
  if (targetArg !== undefined && !VALID_TARGETS.has(targetArg as SkillsInstallTargetArg)) {
    return yield* refuse(`jade skills install: invalid --target "${targetArg}" (expected cursor, claude, or all)`);
  }
  if (scopeArg === "user" && projectArg !== undefined) {
    return yield* refuse(`jade skills install: --project cannot be combined with --scope user`);
  }

  const destRoot = scopeArg === "user" ? homedir() : resolve(projectArg ?? process.cwd());
  const files = yield* Files;

  yield* attempt("installSkills", async () => {
    const fs = files.backend;
    const targets = await resolveSkillsInstallTargets(targetArg as SkillsInstallTargetArg | undefined, destRoot, fs);

    for (const target of targets) {
      const destSegments = SKILLS_INSTALL_DEST_SEGMENTS[target];
      const names = await installBundledSkillPackages(bundledSkillPackages, destRoot, { destSegments }, fs);
      const dest = resolve(destRoot, ...destSegments);
      if (names.length === 0) {
        console.log(`jade skills install: created ${dest} (no bundled skill packages)`);
        continue;
      }
      for (const name of names) {
        console.log(`installed: ${dest}/${name}`);
      }
    }
  }).pipe(Effect.mapError((e) => refuse(`jade skills install: ${e.cause}`)));
});

export function makeSkillsInstallCommand(fs?: FileSystemBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "install",
        description:
          "Copy bundled agent skills into .cursor/skills/ and/or .claude/skills/, project-local or user-global",
      },
      args: {
        project: {
          type: "string",
          description: "Project root directory (default: current working directory; invalid with --scope user)",
        },
        scope: {
          type: "string",
          description: "Install scope: project (default) or user (installs to the home dir, e.g. ~/.claude/skills)",
        },
        target: {
          type: "string",
          description: "Install target: cursor, claude, or all (default: auto-detect from destination root)",
        },
      },
      async run({ args }) {
        await runCommand(
          skillsInstallEffect({
            project: args.project as string | undefined,
            scope: args.scope as string | undefined,
            target: args.target as string | undefined,
          }),
          { name: "skills install", backends: { fs } }
        );
      },
    })
  );
}
