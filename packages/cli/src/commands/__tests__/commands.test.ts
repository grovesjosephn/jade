import { describe, expect, test } from "bun:test";
import { type CommandDef, defineCommand, renderUsage, runCommand } from "citty";
import { commandMeta, main } from "../../../commands.ts";
import { lazyCommand } from "../../runtime/command-tree.ts";

/** A value or a function returning one, as citty allows */
const resolve = async (v: unknown) => (typeof v === "function" ? await v() : await v);

describe("the command registry", () => {
  test("every top-level command's meta copy matches the command's own", async () => {
    const subCommands = (await resolve(main.subCommands)) as Record<string, CommandDef<any>>;
    expect(Object.keys(subCommands).sort()).toEqual(Object.keys(commandMeta).sort());
    for (const [name, stub] of Object.entries(subCommands)) {
      // Resolving args loads the real command; meta then comes from it.
      await resolve(stub.args);
      const loaded = await resolve(stub.meta);
      expect({ name, meta: loaded }).toEqual({ name, meta: commandMeta[name as keyof typeof commandMeta] });
    }
  });
});

describe("lazyCommand", () => {
  function fixture() {
    const loads: string[] = [];
    const ran: unknown[] = [];
    const leafDef = defineCommand({
      meta: { name: "leaf", description: "A leaf" },
      args: { flag: { type: "boolean", description: "A flag" } },
      run: ({ args }) => void ran.push(["leaf", args.flag]),
    });
    const groupDef = defineCommand({
      meta: { name: "group", description: "A group" },
      subCommands: {
        child: defineCommand({ meta: { name: "child", description: "A child" }, run: () => void ran.push("child") }),
      },
    });
    const leaf = lazyCommand({ name: "leaf", description: "A leaf" }, async () => (loads.push("leaf"), leafDef as CommandDef<any>));
    const group = lazyCommand({ name: "group", description: "A group" }, async () => (loads.push("group"), groupDef));
    const root = defineCommand({ meta: { name: "root", description: "Root" }, subCommands: { leaf, group } });
    return { loads, ran, root, leaf, group, leafDef, groupDef };
  }

  test("top-level usage lists commands without loading any", async () => {
    const { loads, root } = fixture();
    const usage = await renderUsage(root);
    expect(usage).toContain("A leaf");
    expect(usage).toContain("A group");
    expect(usage).toContain("leaf|group");
    expect(loads).toEqual([]);
  });

  test("running a command loads only that one, once", async () => {
    const { loads, ran, root } = fixture();
    await runCommand(root, { rawArgs: ["leaf", "--flag"] });
    await runCommand(root, { rawArgs: ["leaf", "--no-flag"] });
    expect(loads).toEqual(["leaf"]);
    expect(ran).toEqual([
      ["leaf", true],
      ["leaf", false],
    ]);
  });

  test("a group's subcommands resolve through the stub", async () => {
    const { loads, ran, root } = fixture();
    await runCommand(root, { rawArgs: ["group", "child"] });
    expect(loads).toEqual(["group"]);
    expect(ran).toEqual(["child"]);
  });

  test("a command's own usage is exactly the loaded command's", async () => {
    const { root, leaf, group, leafDef, groupDef } = fixture();
    expect(await renderUsage(leaf, root)).toBe(await renderUsage(leafDef as CommandDef<any>, root));
    expect(await renderUsage(group, root)).toBe(await renderUsage(groupDef, root));
    expect(await renderUsage(group, root)).toContain("A child");
  });
});
