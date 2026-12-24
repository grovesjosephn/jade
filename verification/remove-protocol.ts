const faults = ["none", "fail-before", "fail-after", "cancel-before", "cancel-after"] as const
const indices = [0, 1, 2] as const

export type RemoveFault = (typeof faults)[number]
export type RemoveIndex = (typeof indices)[number]
export type RemoveScenario = { dirty: boolean; fault: RemoveFault; index: RemoveIndex }
export type RemoveOutcome = { removed: number; branchesPreserved: boolean; retryCompletes: boolean }
export type RemoveFixture = RemoveScenario & RemoveOutcome

export const removeFixturePath = new URL("./remove.json", import.meta.url)

const scenarios: RemoveScenario[] = [false, true].flatMap((dirty) =>
  faults.flatMap((fault) =>
    (fault === "none" ? ([0] as const) : indices).map((index) => ({ dirty, fault, index })),
  ),
)

export function scenarioKey({ dirty, fault, index }: RemoveScenario): string {
  return `dirty=${dirty}, fault=${fault}, index=${index}`
}

export function parseRemoveFixtures(raw: string, source: string): RemoveFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, RemoveFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) {
      throw new Error(`${source} contains an invalid remove fixture at array index ${position}`)
    }
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    const { dirty, fault, index, removed, branchesPreserved, retryCompletes } = row
    rows.set(key, { dirty, fault, index, removed, branchesPreserved, retryCompletes })
  }

  const missing = scenarios.map(scenarioKey).filter((key) => !rows.has(key))
  if (missing.length > 0) {
    throw new Error(`${source} is missing scenarios:\n${missing.join("\n")}`)
  }
  return [...rows.values()].sort((a, b) =>
    Number(a.dirty) - Number(b.dirty) || faults.indexOf(a.fault) - faults.indexOf(b.fault) || a.index - b.index,
  )
}

function isFixture(value: unknown): value is RemoveFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 6) return false
  const row = value as Partial<RemoveFixture>
  return (
    typeof row.dirty === "boolean" &&
    row.fault !== undefined &&
    faults.includes(row.fault) &&
    row.index !== undefined &&
    indices.includes(row.index) &&
    (row.fault !== "none" || row.index === 0) &&
    typeof row.removed === "number" &&
    Number.isInteger(row.removed) &&
    row.removed >= 0 &&
    row.removed <= 3 &&
    typeof row.branchesPreserved === "boolean" &&
    typeof row.retryCompletes === "boolean"
  )
}

export async function readRemoveFixtures(): Promise<RemoveFixture[]> {
  return parseRemoveFixtures(await Bun.file(removeFixturePath).text(), "verification/remove.json")
}
