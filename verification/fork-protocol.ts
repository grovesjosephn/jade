const faults = ["none", "inspect", "empty", "operation", "branch", "add", "add-after", "wrong-head", "stash", "apply", "restore", "drop"] as const
const indices = [0, 1] as const
const masks = [0, 1, 2, 3] as const
const workKinds = ["none", "clean", "moved", "restored", "stashed", "not-moved"] as const

export type ForkFault = (typeof faults)[number]
export type ForkIndex = (typeof indices)[number]
export type ForkScenario = { dirtyMask: number; fault: ForkFault; index: ForkIndex }
export type ForkWork = (typeof workKinds)[number]
export type ForkOutcome = {
  ok: boolean
  undone: boolean
  createdMask: number
  recordedMask: number
  sourceMask: number
  destMask: number
  stashMask: number
  work: [ForkWork, ForkWork]
}
export type ForkFixture = ForkScenario & ForkOutcome

export const forkFixturePath = new URL("./fork.json", import.meta.url)

const scenarios: ForkScenario[] = masks.flatMap((dirtyMask) =>
  faults.flatMap((fault) =>
    (fault === "none" ? ([0] as const) : indices).map((index) => ({ dirtyMask, fault, index })),
  ),
)

export function scenarioKey({ dirtyMask, fault, index }: ForkScenario): string {
  return `dirtyMask=${dirtyMask}, fault=${fault}, index=${index}`
}

export function parseForkFixtures(raw: string, source: string): ForkFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, ForkFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) {
      throw new Error(`${source} contains an invalid fork fixture at array index ${position}`)
    }
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    const { dirtyMask, fault, index, ok, undone, createdMask, recordedMask, sourceMask, destMask, stashMask, work } = row
    rows.set(key, { dirtyMask, fault, index, ok, undone, createdMask, recordedMask, sourceMask, destMask, stashMask, work })
  }

  return scenarios.map((scenario) => {
    const key = scenarioKey(scenario)
    const row = rows.get(key)
    if (!row) throw new Error(`${source} is missing scenario (${key})`)
    return row
  })
}

// Bit 0 is the first app, bit 1 the second app.
function isMask(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3
}

function isFixture(value: unknown): value is ForkFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 11) return false
  const row = value as Partial<ForkFixture>
  return (
    isMask(row.dirtyMask) &&
    row.fault !== undefined &&
    faults.includes(row.fault) &&
    row.index !== undefined &&
    indices.includes(row.index) &&
    (row.fault !== "none" || row.index === 0) &&
    typeof row.ok === "boolean" &&
    typeof row.undone === "boolean" &&
    isMask(row.createdMask) &&
    isMask(row.recordedMask) &&
    isMask(row.sourceMask) &&
    isMask(row.destMask) &&
    isMask(row.stashMask) &&
    Array.isArray(row.work) &&
    row.work.length === 2 &&
    row.work.every((kind) => workKinds.includes(kind))
  )
}

export async function readForkFixtures(): Promise<ForkFixture[]> {
  return parseForkFixtures(await Bun.file(forkFixturePath).text(), "verification/fork.json")
}
