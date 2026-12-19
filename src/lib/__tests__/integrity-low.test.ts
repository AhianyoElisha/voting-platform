import { beforeEach, describe, expect, test, vi } from 'vitest'
import { UNIQUE_INDEXES, createFakeDatabases, type FakeDatabases } from './fake-appwrite'

let fake: FakeDatabases
vi.mock('../appwrite-server', () => ({
  createAdminClient: () => ({ databases: fake }),
  withRetry: <T>(fn: () => Promise<T>) => fn(),
}))

import type { TenantContext } from '../db'
import { createEvent } from '../events-server'
import { LOCK_SAFETY_MARGIN_MS, LOCK_TTL_MS, LockBusyError, withLock } from '../locks-server'
import { createCategory, createNominee } from '../nominees-server'
import type { PaymentProvider, ProviderStatus } from '../payments/provider'
import { resetRateLimits } from '../rate-limit'
import { loadCumulativeReport } from '../report/data'
import { ForbiddenError } from '../tenant'
import { reconcilePendingPayments } from '../votes-server'

/** Low-severity findings of the src/lib integrity review, 2026-12-18. */

const owner: TenantContext = { organizationId: 'org1', userId: 'u1', role: 'owner' }

beforeEach(() => {
  process.env.APPWRITE_DATABASE_ID = 'voteapp'
  delete process.env.MORALE_CANDIDATES_ENABLED
  fake = createFakeDatabases(UNIQUE_INDEXES)
  fake.seed('organizations', {
    $id: 'org1',
    name: 'Org 1',
    slug: 'org-1',
    status: 'active',
    commissionRate: null,
    moraleCandidatesEnabled: true,
    freeVotesEnabled: true,
  })
  resetRateLimits()
})

describe('reconciliation never stalls behind payments the provider still calls pending', () => {
  function seedPending(id: string, createdAt: string) {
    fake.seed('payments', {
      $id: id,
      $createdAt: createdAt,
      organizationId: 'org1',
      provider: 'mock',
      providerReference: `ref_${id}`,
      status: 'pending',
      purpose: 'vote',
      amount: 100,
      rawCallback: null,
    })
  }
  function providerWith(verdicts: Record<string, ProviderStatus>): PaymentProvider {
    return {
      name: 'mock',
      initiate: async () => ({ providerReference: 'x' }),
      verifyCallback: async () => null,
      checkStatus: vi.fn(async ({ clientReference }) => verdicts[clientReference] ?? 'pending'),
    }
  }
  const STUCK = 150

  beforeEach(() => {
    for (let i = 0; i < STUCK; i++) {
      seedPending(`stuck${String(i).padStart(3, '0')}`, new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString())
    }
    seedPending('settled', '2026-11-05T00:00:00.000Z')
  })

  test('the newest stale payment is checked first, even with a pile of older stuck ones', async () => {
    const provider = providerWith({ settled: 'failed' })
    const totals = await reconcilePendingPayments({ provider, olderThanMs: -60_000, limit: 100 })
    expect(totals).toMatchObject({ checked: 100, failed: 1 })
    expect((await fake.getDocument('voteapp', 'payments', 'settled')).status).toBe('failed')
  })

  test('every stale payment is reached, page after page, up to the per-run cap', async () => {
    const provider = providerWith({ settled: 'failed', stuck000: 'failed' })
    const totals = await reconcilePendingPayments({ provider, olderThanMs: -60_000 })
    expect(totals).toMatchObject({ checked: STUCK + 1, failed: 2, skipped: STUCK - 1 })
    expect((await fake.getDocument('voteapp', 'payments', 'stuck000')).status).toBe('failed')
  })

  test('a run stops starting new checks once its time budget is spent', async () => {
    const provider = providerWith({})
    let t = 0
    const clock = () => (t += 1_000)
    const totals = await reconcilePendingPayments({ provider, olderThanMs: -60_000, timeBudgetMs: 10_500, clock })
    expect(totals.checked).toBe(10)
  })
})

describe('a morale candidate and its audit row commit together', () => {
  async function moraleSetup() {
    const { event } = await createEvent(owner, {
      title: 'Faculty Awards',
      votePriceCedis: '1',
      startsAt: '2026-11-01T00:00:00Z',
      endsAt: '2026-11-30T00:00:00Z',
      resultsVisibility: 'count',
      freeVotesEnabled: true,
      moraleCandidatesEnabled: true,
    })
    const category = await createCategory(owner, event.$id, 'Most Influential')
    return { event, category }
  }

  test('both rows are written, and the audit names the nominee', async () => {
    const { event, category } = await moraleSetup()
    const { nominee } = await createNominee(owner, {
      eventId: event.$id,
      categoryId: category.$id,
      name: 'Kofi',
      isMorale: true,
    })
    expect(nominee).toMatchObject({ isMorale: true, organizationId: 'org1', name: 'Kofi' })
    const audit = fake.dump('audit_logs').filter((l) => l.action === 'nominee.create_morale')
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ target: `nominees/${nominee.$id}`, actorId: 'u1', organizationId: 'org1' })
  })

  test('if the audit row cannot be written, no morale candidate exists', async () => {
    const { event, category } = await moraleSetup()
    const original = fake.createDocument.getMockImplementation()!
    fake.createDocument.mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[1] === 'audit_logs') throw new Error('audit write failed')
      return original(...args)
    })
    await expect(
      createNominee(owner, { eventId: event.$id, categoryId: category.$id, name: 'Kofi', isMorale: true })
    ).rejects.toThrow(/audit write failed/)
    expect(fake.dump('nominees').filter((n) => n.isMorale)).toHaveLength(0)
  })
})

describe('a lock that lapses mid-work is never trusted', () => {
  const NOW = new Date('2026-12-18T10:00:00Z')

  test('assertHeld passes while the lease is fresh', async () => {
    const out = await withLock(
      'k1',
      'org1',
      'a',
      async (lease) => {
        await lease.assertHeld()
        return 'ok'
      },
      NOW
    )
    expect(out).toBe('ok')
    expect(fake.dump('payout_locks')).toHaveLength(0)
  })

  test('assertHeld refuses near expiry, by the clock', async () => {
    let t = 0
    const clock = () => t
    await expect(
      withLock(
        'k1',
        'org1',
        'a',
        async (lease) => {
          t = LOCK_TTL_MS - LOCK_SAFETY_MARGIN_MS
          await lease.assertHeld()
        },
        NOW,
        clock
      )
    ).rejects.toBeInstanceOf(LockBusyError)
  })

  test('a lock reclaimed by someone else is detected, and the new holder keeps it', async () => {
    const theirs = new Date(NOW.getTime() + 2 * LOCK_TTL_MS).toISOString()
    await expect(
      withLock(
        'k1',
        'org1',
        'a',
        async (lease) => {
          // Our lease lapsed and another caller reclaimed the row.
          await fake.deleteDocument('voteapp', 'payout_locks', 'k1')
          await fake.createDocument('voteapp', 'payout_locks', 'k1', {
            organizationId: 'org1',
            holder: 'b',
            expiresAt: theirs,
          })
          await lease.assertHeld()
        },
        NOW
      )
    ).rejects.toBeInstanceOf(LockBusyError)
    const rows = fake.dump('payout_locks')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ holder: 'b', expiresAt: theirs })
  })
})

describe('the cumulative report is for owners and admins only (decided 2026-12-19)', () => {
  test('owners and admins can load it; staff, scanners and designers cannot', async () => {
    const { event } = await createEvent(owner, {
      title: 'Faculty Awards',
      votePriceCedis: '1',
      startsAt: '2026-11-01T00:00:00Z',
      endsAt: '2026-11-30T00:00:00Z',
      resultsVisibility: 'count',
    })
    for (const role of ['owner', 'admin'] as const) {
      expect((await loadCumulativeReport({ ...owner, role }, event.$id)).event.$id).toBe(event.$id)
    }
    for (const role of ['staff', 'scanner', 'designer'] as const) {
      await expect(loadCumulativeReport({ ...owner, role }, event.$id)).rejects.toBeInstanceOf(ForbiddenError)
    }
  })
})
