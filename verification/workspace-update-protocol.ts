const checkouts = ["absent", "local", "inspect", "lookup", "offline", "current", "behind", "diverged", "conflict", "dirty"] as const

export type WorkspaceUpdateCheckout = (typeof checkouts)[number]
export type WorkspaceUpdateScenario = { alpha: WorkspaceUpdateCheckout; beta: WorkspaceUpdateCheckout }
export type WorkspaceUpdateOutcome = {
  lookupMask: number
  fetchMask: number
  mergeMask: number
  mergedMask: number
  currentMask: number
  failedMask: number
  localMask: number
}
export type WorkspaceUpdateFixture = WorkspaceUpdateScenario & WorkspaceUpdateOutcome

export const workspaceUpdateFixturePath = new URL("./workspace-update.json", import.meta.url)

const scenarios: WorkspaceUpdateScenario[] = checkouts.flatMap((alpha) => checkouts.map((beta) => ({ alpha, beta })))

export function scenarioKey({ alpha, beta }: WorkspaceUpdateScenario): string {
  return `alpha=${alpha}, beta=${beta}`
}

export function parseWorkspaceUpdateFixtures(raw: string, source: string): WorkspaceUpdateFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, WorkspaceUpdateFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) {
      throw new Error(`${source} contains an invalid workspace update fixture at array index ${position}`)
    }
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    const { alpha, beta, lookupMask, fetchMask, mergeMask, mergedMask, currentMask, failedMask, localMask } = row
    rows.set(key, { alpha, beta, lookupMask, fetchMask, mergeMask, mergedMask, currentMask, failedMask, localMask })
  }

  return scenarios.map((scenario) => {
    const key = scenarioKey(scenario)
    const row = rows.get(key)
    if (!row) throw new Error(`${source} is missing scenario (${key})`)
    return row
  })
}

// Bit 0 is alpha and bit 1 is beta.
function isMask(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3
}

function isFixture(value: unknown): value is WorkspaceUpdateFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 9) return false
  const row = value as Partial<WorkspaceUpdateFixture>
  return (
    row.alpha !== undefined && checkouts.includes(row.alpha) &&
    row.beta !== undefined && checkouts.includes(row.beta) &&
    isMask(row.lookupMask) &&
    isMask(row.fetchMask) &&
    isMask(row.mergeMask) &&
    isMask(row.mergedMask) &&
    isMask(row.currentMask) &&
    isMask(row.failedMask) &&
    isMask(row.localMask)
  )
}

export async function readWorkspaceUpdateFixtures(): Promise<WorkspaceUpdateFixture[]> {
  return parseWorkspaceUpdateFixtures(await Bun.file(workspaceUpdateFixturePath).text(), "verification/workspace-update.json")
}
