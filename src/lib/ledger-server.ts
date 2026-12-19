import { Query } from 'node-appwrite'
import { APPWRITE } from './constants'
import { listAllTenantDocuments, listTenantDocuments, type TenantContext } from './db'
import { assertCanManage } from './tenant'
import type { LedgerEntryDoc, PayoutDoc } from './types'

/**
 * The organizer's wallet (DATA_MODEL.md "Money out"). Nothing is stored as a
 * balance: credits come from confirmed vote and ticket payments, debits from
 * paid payouts, and payouts still in flight reserve their amount. All
 * integers in pesewas. Readable by owners and admins only (decided 2026-12-19).
 */
export interface Balance {
  credits: number
  debits: number
  /** Payouts requested or approved but not yet paid. */
  reserved: number
  /** credits + debits (debits are negative) - reserved. */
  available: number
}

export const RESERVING_STATUSES: PayoutDoc['status'][] = ['requested', 'approved']

export function computeBalance(
  entries: Pick<LedgerEntryDoc, 'amount'>[],
  reserving: Pick<PayoutDoc, 'amount'>[]
): Balance {
  let credits = 0
  let debits = 0
  for (const e of entries) {
    if (e.amount >= 0) credits += e.amount
    else debits += e.amount
  }
  const reserved = reserving.reduce((sum, p) => sum + p.amount, 0)
  return { credits, debits, reserved, available: credits + debits - reserved }
}

export async function listLedger(ctx: TenantContext): Promise<LedgerEntryDoc[]> {
  assertCanManage(ctx)
  const res = await listTenantDocuments<LedgerEntryDoc>(ctx, APPWRITE.TABLES.LEDGER_ENTRIES, [
    Query.orderDesc('$createdAt'),
    Query.limit(5000),
  ])
  return res.documents
}

export async function balanceFor(ctx: TenantContext): Promise<Balance> {
  assertCanManage(ctx)
  const [entries, payouts] = await Promise.all([
    // Every row: a capped read would drop entries and overstate what can be paid out.
    listAllTenantDocuments<LedgerEntryDoc>(ctx, APPWRITE.TABLES.LEDGER_ENTRIES),
    listAllTenantDocuments<PayoutDoc>(ctx, APPWRITE.TABLES.PAYOUTS, [Query.equal('status', RESERVING_STATUSES)]),
  ])
  return computeBalance(entries, payouts)
}
