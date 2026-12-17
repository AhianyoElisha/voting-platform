import { Query } from 'node-appwrite'
import crypto from 'node:crypto'
import { createAdminClient, withRetry } from './appwrite-server'
import { writeAuditLog } from './audit'
import { APPWRITE } from './constants'
import {
  createTenantDocument,
  databaseId,
  getOrganizationBySlug,
  getTenantDocument,
  listTenantDocuments,
  updateTenantDocument,
  type Doc,
  type TenantContext,
} from './db'
import {
  NominationError,
  groupNominations,
  validateNomination,
  type NominationGroup,
  type NominationInput,
} from './nominations'
import { NomineeError, createNominee } from './nominees-server'
import { maskPhone } from './phone'
import { isPublicEvent } from './public-events'
import { nextOpenRound } from './rounds-server'
import { assertCanManage, canManage } from './tenant'
import type { CategoryDoc, EventDoc, EventStatus, NominationDoc, NomineeDoc, RoundEntryDoc } from './types'

/**
 * Public nominations (PRD 5.2, decision #5, details 2026-11-13 and
 * 2026-12-17): the public nominates through a form while the organizer has
 * nominations open; the organizer approves or rejects each group of
 * nominations of the same name in a category. Approving creates the nominee
 * through `createNominee`, so codes, round entries and every nominee rule
 * apply unchanged.
 */

/** Nominations can be opened only before voting starts; going live closes them (`setEventStatus`). */
export const NOMINATION_OPEN_STATUSES: ReadonlySet<EventStatus> = new Set<EventStatus>(['draft', 'scheduled'])

export function canOpenNominations(event: Pick<EventDoc, 'status'>): boolean {
  return NOMINATION_OPEN_STATUSES.has(event.status)
}

/** Whether the public form takes submissions: open, public, and voting not started. */
export function acceptsNominations(event: Pick<EventDoc, 'status' | 'nominationsOpen'>): boolean {
  return event.nominationsOpen === true && canOpenNominations(event) && isPublicEvent(event)
}

export async function setNominationsOpen(ctx: TenantContext, eventId: string, open: boolean): Promise<EventDoc> {
  assertCanManage(ctx)
  const event = await getTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, eventId)
  if (open && !canOpenNominations(event)) throw new NominationError('cannotOpen')
  if ((event.nominationsOpen === true) === open) return event
  const updated = await updateTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, eventId, { nominationsOpen: open })
  await writeAuditLog({
    actorId: ctx.userId,
    organizationId: ctx.organizationId,
    action: open ? 'event.nominations_open' : 'event.nominations_close',
    target: `events/${eventId}`,
  })
  return updated
}

// ─── Public submission ─────────────────────────────────────────

export interface PublicNominationInput extends Partial<NominationInput> {
  orgSlug: string
  eventSlug: string
}

/**
 * Records a nomination from the public form. No session: the tenant comes
 * from the organization's slug, and only an active organization's public
 * event with nominations open accepts one. The same phone nominating the
 * same name in the same category again is recorded once.
 */
export async function submitNomination(
  input: PublicNominationInput
): Promise<{ nomination: NominationDoc; duplicate: boolean }> {
  const valid = validateNomination(input)

  const organization = await getOrganizationBySlug(String(input.orgSlug ?? ''))
  if (!organization || organization.status !== 'active') throw new NominationError('notFound')
  const ctx: TenantContext = { organizationId: organization.$id, userId: 'public', role: 'scanner' }

  const events = await listTenantDocuments<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, [
    Query.equal('slug', [String(input.eventSlug ?? '')]),
    Query.limit(1),
  ])
  const event = events.documents[0]
  if (!event || !isPublicEvent(event)) throw new NominationError('notFound')
  if (!acceptsNominations(event)) throw new NominationError('nominationsClosed')

  let category: CategoryDoc
  try {
    category = await getTenantDocument<CategoryDoc>(ctx, APPWRITE.TABLES.CATEGORIES, valid.categoryId)
  } catch {
    throw new NominationError('categoryNotInEvent')
  }
  if (category.eventId !== event.$id) throw new NominationError('categoryNotInEvent')

  const same = await listTenantDocuments<NominationDoc>(ctx, APPWRITE.TABLES.NOMINATIONS, [
    Query.equal('eventId', [event.$id]),
    Query.equal('categoryId', [category.$id]),
    Query.equal('nameKey', [valid.nameKey]),
    Query.limit(500),
  ])
  const mine = same.documents.find((n) => n.nominatorPhone === valid.nominatorPhone)
  if (mine) return { nomination: mine, duplicate: true }

  const nomination = await createTenantDocument<NominationDoc>(ctx, APPWRITE.TABLES.NOMINATIONS, {
    eventId: event.$id,
    categoryId: category.$id,
    nomineeName: valid.nomineeName,
    nameKey: valid.nameKey,
    reason: valid.reason,
    nominatorName: valid.nominatorName,
    nominatorPhone: valid.nominatorPhone,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    nomineeId: null,
  })
  return { nomination, duplicate: false }
}

// ─── Organizer side ────────────────────────────────────────────

const PAGE = 500

async function allForEvent(ctx: TenantContext, eventId: string, extra: string[] = []): Promise<Doc<NominationDoc>[]> {
  const out: Doc<NominationDoc>[] = []
  let cursor: string | null = null
  for (;;) {
    const page: { documents: Doc<NominationDoc>[] } = await listTenantDocuments<NominationDoc>(
      ctx,
      APPWRITE.TABLES.NOMINATIONS,
      [
        Query.equal('eventId', [eventId]),
        ...extra,
        Query.orderAsc('$id'),
        Query.limit(PAGE),
        ...(cursor ? [Query.cursorAfter(cursor)] : []),
      ]
    )
    out.push(...page.documents)
    if (page.documents.length < PAGE) return out
    cursor = page.documents[page.documents.length - 1].$id
  }
}

/**
 * The event's nominations, grouped. Every member can read them; nominator
 * phone numbers are shown in full to owners and admins only (#28).
 */
export async function listNominationGroups(ctx: TenantContext, eventId: string): Promise<NominationGroup[]> {
  await getTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, eventId)
  const groups = groupNominations(await allForEvent(ctx, eventId))
  if (canManage(ctx.role)) return groups
  return groups.map((g) => ({
    ...g,
    nominations: g.nominations.map((n) => ({ ...n, nominatorPhone: maskPhone(n.nominatorPhone) || null })),
  }))
}

export interface GroupRef {
  eventId: string
  categoryId: string
  nameKey: string
}

async function pendingGroup(ctx: TenantContext, ref: GroupRef): Promise<{ event: EventDoc; rows: NominationDoc[] }> {
  assertCanManage(ctx)
  const event = await getTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, ref.eventId)
  if (event.status === 'closed') throw new NominationError('eventClosed')
  const rows = await allForEvent(ctx, ref.eventId, [
    Query.equal('categoryId', [ref.categoryId]),
    Query.equal('nameKey', [ref.nameKey]),
    Query.equal('status', ['pending']),
  ])
  if (rows.length === 0) throw new NominationError('groupNotFound')
  return { event, rows }
}

/** The nominee row id an approval of this name in this category uses, so a retry finds it. */
export function approvedNomineeId(organizationId: string, ref: GroupRef): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${organizationId}:${ref.eventId}:${ref.categoryId}:${ref.nameKey}`)
    .digest('base64url')
    .slice(0, 28)
  return `nn_${digest}`
}

async function findNominee(ctx: TenantContext, id: string): Promise<NomineeDoc | null> {
  const { databases } = createAdminClient()
  try {
    const doc = await withRetry(() =>
      databases.getDocument<Doc<NomineeDoc>>(databaseId(), APPWRITE.TABLES.NOMINEES, id)
    )
    return doc.organizationId === ctx.organizationId ? doc : null
  } catch (err) {
    if ((err as { code?: number })?.code === 404) return null
    throw err
  }
}

/**
 * `createNominee` writes the nominee and then its round entry; a failure
 * between the two leaves a nominee nobody can vote for (`notInRound`). When an
 * approval reuses a nominee that has no entry in any round, it gets the entry
 * `createNominee` would have made. A nominee with any entry is left alone, so
 * the organizer's picks for later rounds are never overridden (decision #30).
 */
async function ensureRoundEntry(ctx: TenantContext, nominee: NomineeDoc): Promise<boolean> {
  const entries = await listTenantDocuments<RoundEntryDoc>(ctx, APPWRITE.TABLES.ROUND_ENTRIES, [
    Query.equal('nomineeId', [nominee.$id]),
    Query.limit(1),
  ])
  if (entries.documents[0]) return false
  const round = await nextOpenRound(ctx, nominee.eventId)
  if (!round) return false
  try {
    await createTenantDocument<RoundEntryDoc>(ctx, APPWRITE.TABLES.ROUND_ENTRIES, {
      eventId: nominee.eventId,
      roundId: round.$id,
      nomineeId: nominee.$id,
      voteCount: 0,
    })
  } catch (err) {
    // A concurrent approval restored it first: (roundId, nomineeId) is unique.
    if ((err as { code?: number })?.code !== 409) throw err
    return false
  }
  return true
}

/**
 * Approves every pending nomination of one name in one category. The first
 * approval of a name creates the nominee (under a fixed id, with the most
 * common spelling unless the organizer gives another); a retry after a
 * failure halfway, or a later group of the same name, links to that nominee
 * instead of creating a second one. Not a morale candidate, ever.
 */
export async function approveNominationGroup(
  ctx: TenantContext,
  ref: GroupRef,
  opts: { name?: string } = {}
): Promise<{ nominee: NomineeDoc; created: boolean; approved: number }> {
  const { rows } = await pendingGroup(ctx, ref)
  const nomineeId = approvedNomineeId(ctx.organizationId, ref)
  const name = (opts.name ?? '').trim() || groupNominations(rows)[0].displayName

  let nominee = await findNominee(ctx, nomineeId)
  let created = false
  let entryRestored = false
  if (nominee) entryRestored = await ensureRoundEntry(ctx, nominee)
  else {
    try {
      nominee = (
        await createNominee(ctx, {
          eventId: ref.eventId,
          categoryId: ref.categoryId,
          name,
          isMorale: false,
          documentId: nomineeId,
        })
      ).nominee
      created = true
    } catch (err) {
      // A concurrent approval made it first: its id collides on every attempt.
      const existing =
        err instanceof NomineeError && err.problem === 'codeExhausted' ? await findNominee(ctx, nomineeId) : null
      if (!existing) throw err
      nominee = existing
      entryRestored = await ensureRoundEntry(ctx, nominee)
    }
  }

  const decidedAt = new Date().toISOString()
  for (const row of rows) {
    await updateTenantDocument<NominationDoc>(ctx, APPWRITE.TABLES.NOMINATIONS, row.$id, {
      status: 'approved',
      decidedBy: ctx.userId,
      decidedAt,
      nomineeId: nominee.$id,
    })
  }
  await writeAuditLog({
    actorId: ctx.userId,
    organizationId: ctx.organizationId,
    action: 'nomination.approve',
    target: `nominees/${nominee.$id}`,
    metadata: {
      eventId: ref.eventId,
      categoryId: ref.categoryId,
      nominations: rows.length,
      created,
      ...(entryRestored ? { entryRestored: true } : {}),
    },
  })
  return { nominee, created, approved: rows.length }
}

/** Rejects every pending nomination of one name in one category. Final; the name can still be added by hand. */
export async function rejectNominationGroup(ctx: TenantContext, ref: GroupRef): Promise<{ rejected: number }> {
  const { rows } = await pendingGroup(ctx, ref)
  const decidedAt = new Date().toISOString()
  for (const row of rows) {
    await updateTenantDocument<NominationDoc>(ctx, APPWRITE.TABLES.NOMINATIONS, row.$id, {
      status: 'rejected',
      decidedBy: ctx.userId,
      decidedAt,
    })
  }
  await writeAuditLog({
    actorId: ctx.userId,
    organizationId: ctx.organizationId,
    action: 'nomination.reject',
    target: `events/${ref.eventId}`,
    metadata: { categoryId: ref.categoryId, name: rows[0].nomineeName, nominations: rows.length },
  })
  return { rejected: rows.length }
}
