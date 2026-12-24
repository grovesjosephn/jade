const faults = ["none", "fail-before", "fail-after", "cancel-before", "cancel-after"] as const
const indices = [0, 1, 2] as const

export type NewFault = (typeof faults)[number]
export type NewIndex = (typeof indices)[number]
export type NewScenario = { existingBranch: boolean; fault: NewFault; index: NewIndex }
export type NewOutcome = { createdMask: number; recordedMask: number; retryCompletes: boolean }
export type NewFixture = NewScenario & NewOutcome

export const newFixturePath = new URL("./new.json", import.meta.url)

const scenarios: NewScenario[] = [false, true].flatMap((existingBranch) =>
  faults.flatMap((fault) =>
    (fault === "none" ? ([0] as const) : indices).map((index) => ({ existingBranch, fault, index })),
  ),
)

export function scenarioKey({ existingBranch, fault, index }: NewScenario): string {
  return `existingBranch=${existingBranch}, fault=${fault}, index=${index}`
}

export function parseNewFixtures(raw: string, source: string): NewFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, NewFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) {
      throw new Error(`${source} contains an invalid new fixture at array index ${position}`)
    }
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    const { existingBranch, fault, index, createdMask, recordedMask, retryCompletes } = row
    rows.set(key, { existingBranch, fault, index, createdMask, recordedMask, retryCompletes })
  }

  const missing = scenarios.map(scenarioKey).filter((key) => !rows.has(key))
  if (missing.length > 0) {
    throw new Error(`${source} is missing scenarios:\n${missing.join("\n")}`)
  }
  return [...rows.values()].sort((a, b) =>
    Number(a.existingBranch) - Number(b.existingBranch) || faults.indexOf(a.fault) - faults.indexOf(b.fault) || a.index - b.index,
  )
}

// Bit 0 is alpha, bit 1 beta, bit 2 gamma.
function isMask(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 7
}

function isFixture(value: unknown): value is NewFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 6) return false
  const row = value as Partial<NewFixture>
  return (
    typeof row.existingBranch === "boolean" &&
    row.fault !== undefined &&
    faults.includes(row.fault) &&
    row.index !== undefined &&
    indices.includes(row.index) &&
    (row.fault !== "none" || row.index === 0) &&
    isMask(row.createdMask) &&
    isMask(row.recordedMask) &&
    typeof row.retryCompletes === "boolean"
  )
}

export async function readNewFixtures(): Promise<NewFixture[]> {
  return parseNewFixtures(await Bun.file(newFixturePath).text(), "verification/new.json")
}
