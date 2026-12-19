import { Query } from 'node-appwrite'
import { APPWRITE } from '../constants'
import {
  getOrganization,
  getTenantDocument,
  listAllTenantDocuments,
  listTenantDocuments,
  type TenantContext,
} from '../db'
import { assertCanManage } from '../tenant'
import type { CategoryDoc, EventDoc, NomineeDoc, OrganizationDoc, RoundDoc, RoundEntryDoc, VoteDoc } from '../types'
import { buildCumulativeReport, type CumulativeReport } from './model'

/**
 * Loads everything the report needs through the scoped helpers and builds it.
 * Owners and admins only (decided 2026-12-19); other roles get `ForbiddenError`.
 */
export async function loadCumulativeReport(
  ctx: TenantContext,
  eventId: string
): Promise<{ report: CumulativeReport; event: EventDoc; organization: OrganizationDoc | null }> {
  assertCanManage(ctx)
  const event = await getTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, eventId)
  const byEvent = [Query.equal('eventId', [eventId])]
  const [rounds, categories, nominees, votes, entries, organization] = await Promise.all([
    listTenantDocuments<RoundDoc>(ctx, APPWRITE.TABLES.ROUNDS, [...byEvent, Query.limit(100)]),
    listTenantDocuments<CategoryDoc>(ctx, APPWRITE.TABLES.CATEGORIES, [...byEvent, Query.limit(100)]),
    listAllTenantDocuments<NomineeDoc>(ctx, APPWRITE.TABLES.NOMINEES, byEvent),
    listAllTenantDocuments<VoteDoc>(ctx, APPWRITE.TABLES.VOTES, byEvent),
    listAllTenantDocuments<RoundEntryDoc>(ctx, APPWRITE.TABLES.ROUND_ENTRIES, byEvent),
    getOrganization(ctx.organizationId),
  ])
  const report = buildCumulativeReport({
    event,
    rounds: rounds.documents,
    categories: categories.documents,
    nominees,
    votes,
    entries: new Set(entries.map((e) => `${e.roundId}:${e.nomineeId}`)),
  })
  return { report, event, organization }
}
