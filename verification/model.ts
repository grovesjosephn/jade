import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import * as doctor from "./doctor-protocol.ts"
import * as workspaceFork from "./fork-protocol.ts"
import * as workspaceNew from "./new-protocol.ts"
import * as workspaceRemove from "./remove-protocol.ts"
import * as mainUpdate from "./update-protocol.ts"
import * as workspaceUpdate from "./workspace-update-protocol.ts"

type Model<Fixture> = {
  directory: string
  fixturePath: URL
  parse: (raw: string, source: string) => Fixture[]
  read: () => Promise<Fixture[]>
  scenarioKey: (fixture: Fixture) => string
}

async function main(mode: string | undefined): Promise<void> {
  if (mode !== "generate" && mode !== "compare") {
    throw new Error("Usage: bun verification/model.ts <generate|compare>")
  }

  const blood = Bun.which(process.env.BLOOD_BIN || "blood")
  if (!blood) throw new Error("Blood is required. Install Blood v0.0.22 on PATH or set BLOOD_BIN.")

  await verifyModel(blood, mode, {
    directory: "./blood/",
    fixturePath: workspaceRemove.removeFixturePath,
    parse: workspaceRemove.parseRemoveFixtures,
    read: workspaceRemove.readRemoveFixtures,
    scenarioKey: workspaceRemove.scenarioKey,
  })
  await verifyModel(blood, mode, {
    directory: "./blood-new/",
    fixturePath: workspaceNew.newFixturePath,
    parse: workspaceNew.parseNewFixtures,
    read: workspaceNew.readNewFixtures,
    scenarioKey: workspaceNew.scenarioKey,
  })
  await verifyModel(blood, mode, {
    directory: "./blood-fork/",
    fixturePath: workspaceFork.forkFixturePath,
    parse: workspaceFork.parseForkFixtures,
    read: workspaceFork.readForkFixtures,
    scenarioKey: workspaceFork.scenarioKey,
  })
  await verifyModel(blood, mode, {
    directory: "./blood-update/",
    fixturePath: mainUpdate.updateFixturePath,
    parse: mainUpdate.parseUpdateFixtures,
    read: mainUpdate.readUpdateFixtures,
    scenarioKey: mainUpdate.scenarioKey,
  })
  await verifyModel(blood, mode, {
    directory: "./blood-workspace-update/",
    fixturePath: workspaceUpdate.workspaceUpdateFixturePath,
    parse: workspaceUpdate.parseWorkspaceUpdateFixtures,
    read: workspaceUpdate.readWorkspaceUpdateFixtures,
    scenarioKey: workspaceUpdate.scenarioKey,
  })
  await verifyModel(blood, mode, {
    directory: "./blood-doctor/",
    fixturePath: doctor.doctorFixturePath,
    parse: doctor.parseDoctorFixtures,
    read: doctor.readDoctorFixtures,
    scenarioKey: doctor.scenarioKey,
  })
}

async function verifyModel<Fixture>(blood: string, mode: "generate" | "compare", model: Model<Fixture>): Promise<void> {
  const cwd = fileURLToPath(new URL(model.directory, import.meta.url))
  const fixtureName = `verification/${basename(fileURLToPath(model.fixturePath))}`
  const tests = Bun.spawnSync([blood, "test"], { cwd, stdout: "inherit", stderr: "inherit" })
  if (!tests.success) throw new Error(`Blood tests for ${fixtureName} exited with status ${tests.exitCode}`)

  const result = Bun.spawnSync([blood, "run"], {
    cwd,
    stdout: "pipe",
    stderr: "inherit",
  })
  if (!result.success) throw new Error(`Blood model for ${fixtureName} exited with status ${result.exitCode}`)

  const modeled = model.parse(result.stdout.toString(), `Blood output for ${fixtureName}`)
  if (mode === "generate") {
    await Bun.write(model.fixturePath, `${JSON.stringify(modeled, null, 2)}\n`)
    console.log(`Wrote ${modeled.length} fixtures to ${fixtureName}`)
    return
  }

  const checkedIn = await model.read()
  const mismatches = modeled.flatMap((row, index) => {
    const fixture = checkedIn[index]
    if (JSON.stringify(row) === JSON.stringify(fixture)) return []
    return [`${model.scenarioKey(row)}\n  Blood: ${JSON.stringify(row)}\n  Fixture: ${JSON.stringify(fixture)}`]
  })
  if (mismatches.length > 0) {
    throw new Error(`Blood output differs from ${fixtureName}:\n${mismatches.join("\n")}`)
  }
  console.log(`Blood matches all ${modeled.length} fixtures in ${fixtureName}`)
}

try {
  await main(process.argv[2])
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
