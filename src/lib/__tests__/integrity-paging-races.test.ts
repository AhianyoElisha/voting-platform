import { beforeEach, describe, expect, test, vi } from 'vitest'
import { UNIQUE_INDEXES, createFakeDatabases, type FakeDatabases } from './fake-appwrite'

let fake: FakeDatabases
vi.mock('../appwrite-server', () => ({
  createAdminClient: () => ({ databases: fake }),
  withRetry: <T>(fn: () => Promise<T>) => fn(),
}))

import { listAllTenantDocuments, type TenantContext } from '../db'
import { createEvent, setEventStatus } from '../events-server'
import { FreeVoteError, grantFreeVotes } from '../free-votes-server'
import { balanceFor } from '../ledger-server'
import { NomineeError, createCategory, createNominee } from '../nominees-server'
import { MockPaymentProvider } from '../payments/mock'
import type { CallbackResult } from '../payments/provider'
import { resetRateLimits } from '../rate-limit'
import { loadCumulativeReport } from '../report/data'
import { RoundError, createRound, openRound } from '../rounds-server'
import { confirmPayment, eventFigures, initiateVotePayment, tallyForRound } from '../votes-server'

/** Integrity review of src/lib, 2026-12-18: capped reads, round and payment races, suspension. */

const owner: TenantContext = { organizationId: 'org1', userId: 'u1', role: 'owner' }
const admin: TenantContext = { organizationId: 'org1', userId: 'u2', role: 'admin' }
const NOW = new Date('2026-11-10T12:00:00Z')
// Past the old 5,000-row cap, and across many pages.
const MANY = 5_001

const orgRow = (status = 'active') => ({
  $id: 'org1',
  name: 'Org 1',
  slug: 'org-1',
  status,
  commissionRate: null,
  moraleCandidatesEnabled: true,
  freeVotesEnabled: true,
})

async function seedLiveEvent(title = 'Faculty Awards') {
  const { event, round } = await createEvent(owner, {
    title,
    votePriceCedis: '1',
    startsAt: '2026-11-01T00:00:00Z',
    endsAt: '2026-11-30T00:00:00Z',
    resultsVisibility: 'count',
    freeVotesEnabled: true,
    moraleCandidatesEnabled: true,
  })
  const category = await createCategory(owner, event.$id, 'Most Influential')
  const { nominee, entry } = await createNominee(owner, { eventId: event.$id, categoryId: category.$id, name: 'Ama' })
  await setEventStatus(owner, event.$id, 'live')
  return { event, round, category, nominee, entry: entry! }
}

beforeEach(() => {
  process.env.APPWRITE_DATABASE_ID = 'voteapp'
  process.env.PLATFORM_COMMISSION_BPS = '1000'
  process.env.MOCK_PAYMENT_SECRET = 'test-secret'
  delete process.env.FREE_VOTES_ENABLED
  delete process.env.MORALE_CANDIDATES_ENABLED
  fake = createFakeDatabases(UNIQUE_INDEXES)
  fake.seed('organizations', orgRow())
  resetRateLimits()
})

describe('reads that feed sums are never capped', () => {
  test('listAllTenantDocuments pages through every row, and only the caller organization', async () => {
    for (let i = 0; i < MANY; i++)
      fake.seed('ledger_entries', { $id: `l${i}`, organizationId: 'org1', amount: 1, paymentId: `p${i}` })
    fake.seed('ledger_entries', { $id: 'l_other', organizationId: 'org2', amount: 1, paymentId: 'other' })
    const rows = await listAllTenantDocuments(owner, 'ledger_entries')
    expect(rows).toHaveLength(MANY)
    expect(new Set(rows.map((r) => r.$id)).size).toBe(MANY)
  })

  test('the wallet balance counts every ledger row, so a late payout debit is never left out', async () => {
    for (let i = 0; i < MANY; i++) {
      fake.seed('ledger_entries', {
        $id: `l${i}`,
        organizationId: 'org1',
        type: 'vote_credit',
        amount: 100,
        paymentId: `p${i}`,
      })
    }
    fake.seed('ledger_entries', {
      $id: 'l_debit',
      organizationId: 'org1',
      type: 'payout_debit',
      amount: -MANY * 100,
      paymentId: null,
    })
    const balance = await balanceFor(owner)
    expect(balance.credits).toBe(MANY * 100)
    expect(balance.available).toBe(0)
  })

  test('dashboard figures and the cumulative report count every vote', async () => {
    const { event, round, nominee } = await seedLiveEvent()
    for (let i = 0; i < MANY; i++) {
      fake.seed('payments', {
        $id: `pay${i}`,
        organizationId: 'org1',
        eventId: event.$id,
        roundId: round.$id,
        nomineeId: nominee.$id,
        purpose: 'vote',
        status: 'success',
        quantity: 2,
        amount: 200,
        providerFee: 0,
        platformFee: 20,
        organizerNet: 180,
        providerReference: `ref${i}`,
      })
      fake.seed('votes', {
        $id: `v_pay${i}`,
        organizationId: 'org1',
        eventId: event.$id,
        roundId: round.$id,
        nomineeId: nominee.$id,
        source: 'paid',
        quantity: 2,
        paymentId: `pay${i}`,
      })
    }
    const figures = await eventFigures(owner, event.$id)
    expect(figures.paidVotes).toBe(MANY * 2)
    expect(figures.gross).toBe(MANY * 200)
    const { report } = await loadCumulativeReport(owner, event.$id)
    expect(JSON.stringify(report)).toContain(String(MANY * 2))
  })

  test("the round tally keeps this event's nominees when the organization has many others", async () => {
    for (let i = 0; i < 600; i++) {
      fake.seed('nominees', {
        $id: `other${i}`,
        organizationId: 'org1',
        eventId: 'some_other_event',
        name: `Other ${i}`,
        status: 'active',
      })
    }
    const { round, nominee } = await seedLiveEvent()
    const tally = await tallyForRound(owner, round.$id)
    expect(tally.map((row) => row.nominee.$id)).toEqual([nominee.$id])
  })
})

describe('a failed result racing a success', () => {
  test('never overwrites a success committed after the payment was read', async () => {
    const { nominee } = await seedLiveEvent()
    const provider = new MockPaymentProvider()
    const { payment } = await initiateVotePayment(
      { code: nominee.code, quantity: 3, phone: '0241234567' },
      { provider, now: NOW }
    )
    const ok: CallbackResult = { providerReference: payment.providerReference, status: 'success', raw: {} }
    await confirmPayment(ok)

    // Reconciliation read the payment while it was still pending.
    const stale = { ...(await fake.getDocument('voteapp', 'payments', payment.$id)), status: 'pending' }
    fake.listDocuments.mockImplementationOnce(async () => ({ total: 1, documents: [stale] }))
    const { outcome, payment: after } = await confirmPayment({ ...ok, status: 'failed' })

    expect(outcome).toBe('ignored')
    expect(after?.status).toBe('success')
    expect((await fake.getDocument('voteapp', 'payments', payment.$id)).status).toBe('success')
    expect(fake.dump('votes')).toHaveLength(1)
  })
})

describe('round changes are serialized per event', () => {
  test('two admins opening different rounds at once leave exactly one live round', async () => {
    const { event, round } = await seedLiveEvent()
    await fake.updateDocument('voteapp', 'rounds', round.$id, { status: 'closed' })
    const second = await createRound(owner, event.$id)
    const third = await createRound(owner, event.$id)

    const results = await Promise.allSettled([openRound(owner, second.$id), openRound(admin, third.$id)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const live = fake.dump('rounds').filter((r) => r.eventId === event.$id && r.status === 'live')
    expect(live).toHaveLength(1)
    // The lock is released afterwards, so the event's rounds can change again.
    expect(fake.dump('payout_locks')).toHaveLength(0)
  })

  test('a held lock refuses the change as busy and leaves the round alone', async () => {
    const { event, round } = await seedLiveEvent()
    await fake.updateDocument('voteapp', 'rounds', round.$id, { status: 'closed' })
    const next = await createRound(owner, event.$id)
    fake.seed('payout_locks', {
      $id: `round_${event.$id}`,
      organizationId: 'org1',
      holder: 'u2',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    const attempt = openRound(owner, next.$id)
    await expect(attempt).rejects.toBeInstanceOf(RoundError)
    await expect(openRound(owner, next.$id)).rejects.toThrow(/busy/)
    expect((await fake.getDocument('voteapp', 'rounds', next.$id)).status).toBe('pending')
  })

  test('a round closed while another request waited is never reopened', async () => {
    const { round } = await seedLiveEvent()
    await fake.updateDocument('voteapp', 'rounds', round.$id, { status: 'closed' })
    await expect(openRound(owner, round.$id)).rejects.toThrow(/badTransition/)
    expect((await fake.getDocument('voteapp', 'rounds', round.$id)).status).toBe('closed')
  })
})

describe('a suspended organization (PRD 5.7)', () => {
  test('cannot grant free votes', async () => {
    const { nominee } = await seedLiveEvent()
    await fake.updateDocument('voteapp', 'organizations', 'org1', { status: 'suspended' })
    const attempt = grantFreeVotes(owner, {
      nomineeId: nominee.$id,
      quantity: 50,
      reason: 'Launch boost',
      idempotencyKey: 'key_0123456789',
    })
    await expect(attempt).rejects.toBeInstanceOf(FreeVoteError)
    await expect(attempt).rejects.toThrow(/organizationInactive/)
    expect(fake.dump('votes')).toHaveLength(0)
  })

  test('cannot add a morale candidate, but ordinary nominees are unaffected', async () => {
    const { event, category } = await seedLiveEvent()
    await fake.updateDocument('voteapp', 'organizations', 'org1', { status: 'suspended' })
    const morale = createNominee(owner, {
      eventId: event.$id,
      categoryId: category.$id,
      name: 'Planted',
      isMorale: true,
    })
    await expect(morale).rejects.toBeInstanceOf(NomineeError)
    await expect(morale).rejects.toThrow(/organizationInactive/)
    await expect(
      createNominee(owner, { eventId: event.$id, categoryId: category.$id, name: 'Kofi Mensah' })
    ).resolves.toBeTruthy()
  })
})
