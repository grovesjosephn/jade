const checkouts = ["absent", "local", "current", "behind", "dirty", "diverged", "offline", "inspect"] as const

export type UpdateCheckout = (typeof checkouts)[number]
export type UpdateScenario = { alpha: UpdateCheckout; beta: UpdateCheckout }
export type UpdateOutcome = {
  pullMask: number
  updatedMask: number
  failedMask: number
  localMask: number
  advancedMask: number
}
export type UpdateFixture = UpdateScenario & UpdateOutcome

export const updateFixturePath = new URL("./update.json", import.meta.url)

const scenarios: UpdateScenario[] = checkouts.flatMap((alpha) => checkouts.map((beta) => ({ alpha, beta })))

export function scenarioKey({ alpha, beta }: UpdateScenario): string {
  return `alpha=${alpha}, beta=${beta}`
}

export function parseUpdateFixtures(raw: string, source: string): UpdateFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, UpdateFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) {
      throw new Error(`${source} contains an invalid update fixture at array index ${position}`)
    }
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    const { alpha, beta, pullMask, updatedMask, failedMask, localMask, advancedMask } = row
    rows.set(key, { alpha, beta, pullMask, updatedMask, failedMask, localMask, advancedMask })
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

function isFixture(value: unknown): value is UpdateFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 7) return false
  const row = value as Partial<UpdateFixture>
  return (
    row.alpha !== undefined && checkouts.includes(row.alpha) &&
    row.beta !== undefined && checkouts.includes(row.beta) &&
    isMask(row.pullMask) &&
    isMask(row.updatedMask) &&
    isMask(row.failedMask) &&
    isMask(row.localMask) &&
    isMask(row.advancedMask)
  )
}

export async function readUpdateFixtures(): Promise<UpdateFixture[]> {
  return parseUpdateFixtures(await Bun.file(updateFixturePath).text(), "verification/update.json")
}
