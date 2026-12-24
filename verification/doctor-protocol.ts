const conditions = [
  "healthy", "drifted", "detached", "dirty", "orphaned", "rebasing", "held", "missing", "taken", "env", "broken",
] as const
const modes = ["fix", "add", "dry", "dry-add"] as const
const faults = ["none", "list", "checkout-before", "checkout-after", "add-before", "add-after", "env-before", "env-after"] as const
const faultApps = ["none", "alpha", "beta"] as const

export type DoctorCondition = (typeof conditions)[number]
export type DoctorScenario = {
  alpha: DoctorCondition
  beta: DoctorCondition
  mode: (typeof modes)[number]
  fault: (typeof faults)[number]
  faultApp: (typeof faultApps)[number]
}
type DoctorOutcome = {
  fixedMask: number
  wouldMask: number
  unresolvedMask: number
  changedMask: number
  healthyMask: number
  exit: number
  rerunFixedMask: number
  rerunHealthyMask: number
  rerunExit: number
}
export type DoctorFixture = DoctorScenario & DoctorOutcome

export const doctorFixturePath = new URL("./doctor.json", import.meta.url)

const faultsFor = {
  drifted: ["list", "checkout-before", "checkout-after"],
  missing: ["list", "add-before", "add-after", "env-before", "env-after"],
  env: ["env-before", "env-after"],
} as const

const scenarios: DoctorScenario[] = [
  ...conditions.flatMap((alpha) =>
    conditions.map((beta) => ({ alpha, beta, mode: "add", fault: "none", faultApp: "none" }) as const)
  ),
  ...(["fix", "dry", "dry-add"] as const).flatMap((mode) =>
    conditions.map((alpha) => ({ alpha, beta: "drifted", mode, fault: "none", faultApp: "none" }) as const)
  ),
  ...(["drifted", "missing", "env"] as const).flatMap((state) =>
    faultsFor[state].flatMap((fault) =>
      (["healthy", "drifted", "missing"] as const).flatMap((other) => [
        { alpha: state, beta: other, mode: "add", fault, faultApp: "alpha" } as const,
        { alpha: other, beta: state, mode: "add", fault, faultApp: "beta" } as const,
      ])
    )
  ),
]

export function scenarioKey({ alpha, beta, mode, fault, faultApp }: DoctorScenario): string {
  return `alpha=${alpha}, beta=${beta}, mode=${mode}, fault=${fault}, faultApp=${faultApp}`
}

export function parseDoctorFixtures(raw: string, source: string): DoctorFixture[] {
  const decoded: unknown = JSON.parse(raw)
  if (!Array.isArray(decoded)) throw new Error(`${source} must contain a JSON array`)

  const rows = new Map<string, DoctorFixture>()
  for (const [position, row] of decoded.entries()) {
    if (!isFixture(row)) throw new Error(`${source} contains an invalid doctor fixture at array index ${position}`)
    const key = scenarioKey(row)
    if (rows.has(key)) throw new Error(`${source} contains a duplicate scenario (${key})`)
    rows.set(key, row)
  }
  if (rows.size !== scenarios.length) throw new Error(`${source} must contain ${scenarios.length} scenarios, not ${rows.size}`)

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

function isFixture(value: unknown): value is DoctorFixture {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 14) return false
  const row = value as Partial<DoctorFixture>
  return (
    row.alpha !== undefined && conditions.includes(row.alpha) &&
    row.beta !== undefined && conditions.includes(row.beta) &&
    row.mode !== undefined && modes.includes(row.mode) &&
    row.fault !== undefined && faults.includes(row.fault) &&
    row.faultApp !== undefined && faultApps.includes(row.faultApp) &&
    isMask(row.fixedMask) &&
    isMask(row.wouldMask) &&
    isMask(row.unresolvedMask) &&
    isMask(row.changedMask) &&
    isMask(row.healthyMask) &&
    isMask(row.rerunFixedMask) &&
    isMask(row.rerunHealthyMask) &&
    (row.exit === 0 || row.exit === 1) &&
    (row.rerunExit === 0 || row.rerunExit === 1)
  )
}

export async function readDoctorFixtures(): Promise<DoctorFixture[]> {
  return parseDoctorFixtures(await Bun.file(doctorFixturePath).text(), "verification/doctor.json")
}
