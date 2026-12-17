import { normalizeGhanaPhone } from './phone'
import type { NominationDoc, NominationStatus } from './types'

/**
 * Public nominations, the pure part (PRD 5.2, decision #5): input checks,
 * the name key that groups repeated nominations, and the grouping itself.
 * Server code is in `nominations-server.ts`.
 */

export const NOMINEE_NAME_MIN = 2
export const NOMINEE_NAME_MAX = 120
export const REASON_MIN = 3
export const REASON_MAX = 500
export const NOMINATOR_NAME_MIN = 2
export const NOMINATOR_NAME_MAX = 120

export type NominationProblem =
  | 'notFound'
  | 'nominationsClosed'
  | 'categoryNotInEvent'
  | 'nameTooShort'
  | 'nameTooLong'
  | 'reasonTooShort'
  | 'reasonTooLong'
  | 'nominatorNameInvalid'
  | 'phoneInvalid'
  | 'cannotOpen'
  | 'groupNotFound'
  | 'eventClosed'

export class NominationError extends Error {
  constructor(public readonly problem: NominationProblem) {
    super(`Nomination error: ${problem}`)
    this.name = 'NominationError'
  }
}

const collapse = (s: string) => s.trim().replace(/\s+/g, ' ')

/**
 * The grouping key for a nominee's name: accents, case, punctuation and
 * spacing ignored, so "Ama  Owusu." and "ama owusu" are one group. Spelling
 * differences ("Owusu" / "Owusuh") stay separate; the organizer sees both.
 */
export function nominationNameKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export interface NominationInput {
  categoryId: string
  nomineeName: string
  reason: string
  nominatorName: string
  nominatorPhone: string
}

export interface ValidNomination {
  categoryId: string
  nomineeName: string
  nameKey: string
  reason: string
  nominatorName: string
  nominatorPhone: string
}

/** Checks and normalizes a public submission; throws `NominationError`. */
export function validateNomination(input: Partial<NominationInput>): ValidNomination {
  const nomineeName = collapse(String(input.nomineeName ?? ''))
  const nameKey = nominationNameKey(nomineeName)
  if (nomineeName.length < NOMINEE_NAME_MIN || nameKey.length < NOMINEE_NAME_MIN)
    throw new NominationError('nameTooShort')
  if (nomineeName.length > NOMINEE_NAME_MAX) throw new NominationError('nameTooLong')

  const reason = String(input.reason ?? '').trim()
  if (reason.length < REASON_MIN) throw new NominationError('reasonTooShort')
  if (reason.length > REASON_MAX) throw new NominationError('reasonTooLong')

  const nominatorName = collapse(String(input.nominatorName ?? ''))
  if (nominatorName.length < NOMINATOR_NAME_MIN || nominatorName.length > NOMINATOR_NAME_MAX)
    throw new NominationError('nominatorNameInvalid')

  const nominatorPhone = normalizeGhanaPhone(String(input.nominatorPhone ?? ''))
  if (!nominatorPhone) throw new NominationError('phoneInvalid')

  const categoryId = String(input.categoryId ?? '')
  if (!categoryId) throw new NominationError('categoryNotInEvent')

  return { categoryId, nomineeName, nameKey, reason, nominatorName, nominatorPhone }
}

export interface NominationGroup {
  categoryId: string
  nameKey: string
  status: NominationStatus
  /** The spelling most nominators used; the earliest one on a tie. */
  displayName: string
  count: number
  nominations: Pick<
    NominationDoc,
    '$id' | '$createdAt' | 'nomineeName' | 'reason' | 'nominatorName' | 'nominatorPhone'
  >[]
  nomineeId: string | null
  decidedAt: string | null
}

/**
 * Groups nominations by category, name key and status: pending groups are
 * what the organizer decides on; decided ones are history. Ordered by count,
 * largest first, then by name, pending before decided.
 */
export function groupNominations(rows: NominationDoc[]): NominationGroup[] {
  const groups = new Map<string, NominationGroup>()
  const sorted = [...rows].sort((a, b) => a.$createdAt.localeCompare(b.$createdAt))
  for (const row of sorted) {
    const key = `${row.categoryId}\u0000${row.nameKey}\u0000${row.status}`
    let group = groups.get(key)
    if (!group) {
      group = {
        categoryId: row.categoryId,
        nameKey: row.nameKey,
        status: row.status,
        displayName: row.nomineeName,
        count: 0,
        nominations: [],
        nomineeId: null,
        decidedAt: null,
      }
      groups.set(key, group)
    }
    group.count += 1
    group.nominations.push({
      $id: row.$id,
      $createdAt: row.$createdAt,
      nomineeName: row.nomineeName,
      reason: row.reason,
      nominatorName: row.nominatorName,
      nominatorPhone: row.nominatorPhone,
    })
    if (row.nomineeId) group.nomineeId = row.nomineeId
    if (row.decidedAt && (!group.decidedAt || row.decidedAt > group.decidedAt)) group.decidedAt = row.decidedAt
  }
  for (const group of groups.values())
    group.displayName = mostCommonSpelling(group.nominations.map((n) => n.nomineeName))
  const statusOrder: Record<NominationStatus, number> = { pending: 0, approved: 1, rejected: 2 }
  return [...groups.values()].sort(
    (a, b) =>
      b.count - a.count || a.displayName.localeCompare(b.displayName) || statusOrder[a.status] - statusOrder[b.status]
  )
}

function mostCommonSpelling(names: string[]): string {
  const counts = new Map<string, number>()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  let best = names[0]
  for (const n of names) if ((counts.get(n) ?? 0) > (counts.get(best) ?? 0)) best = n
  return best
}
