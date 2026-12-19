import type { Models } from 'node-appwrite'
import { createAdminClient } from './appwrite-server'
import { APPWRITE } from './constants'
import { databaseId } from './db'

/**
 * A short-lived mutex row. A transaction is not a lock: two writers can both
 * read the state before either commits. The lock row's id is the lock's key,
 * so a second holder collides on creation (409). An expired lock (a crashed
 * holder) is reclaimed once; work that must not outlive the lock calls
 * `lease.assertHeld()` right before its protected write. Rows live in the `payout_locks` table, which
 * holds every kind of lock: payouts use the organization id as the key,
 * round changes `round_<eventId>`.
 */
export class LockBusyError extends Error {
  constructor(public readonly key: string) {
    super(`Lock busy: ${key}`)
    this.name = 'LockBusyError'
  }
}

/**
 * How long a lock is held before another caller may reclaim it. Long enough
 * for a payout's full balance read on a large organization; a crashed holder
 * blocks others for at most this long.
 */
export const LOCK_TTL_MS = 120_000
/** `assertHeld` refuses this close to expiry, so the write it guards lands before a reclaim can. */
export const LOCK_SAFETY_MARGIN_MS = 10_000

/** Handed to the locked work: call `assertHeld` just before the write the lock protects. */
export interface LockLease {
  /**
   * Throws `LockBusyError` if the lease is near expiry or the row is no longer
   * this holder's (it expired and someone else reclaimed it).
   */
  assertHeld(): Promise<void>
}

export async function withLock<T>(
  key: string,
  organizationId: string,
  holder: string,
  fn: (lease: LockLease) => Promise<T>,
  now = new Date(),
  clock: () => number = Date.now
): Promise<T> {
  const { databases } = createAdminClient()
  const table = APPWRITE.TABLES.PAYOUT_LOCKS
  const startedAt = clock()
  // The expiry this acquisition writes doubles as its token: a reclaim writes a later one.
  const expiresAt = new Date(now.getTime() + LOCK_TTL_MS)
  const acquire = async (): Promise<boolean> => {
    try {
      await databases.createDocument(databaseId(), table, key, {
        organizationId,
        holder,
        expiresAt: expiresAt.toISOString(),
      })
      return true
    } catch (err) {
      if ((err as { code?: number })?.code !== 409) throw err
      return false
    }
  }
  if (!(await acquire())) {
    const held = await databases
      .getDocument<{ expiresAt: string } & Models.Document>(databaseId(), table, key)
      .catch(() => null)
    if (!held || new Date(held.expiresAt) >= now) throw new LockBusyError(key)
    await databases.deleteDocument(databaseId(), table, key).catch(() => {})
    if (!(await acquire())) throw new LockBusyError(key)
  }
  let lost = false
  const lease: LockLease = {
    async assertHeld() {
      const elapsed = clock() - startedAt
      if (now.getTime() + elapsed >= expiresAt.getTime() - LOCK_SAFETY_MARGIN_MS) {
        lost = true
        throw new LockBusyError(key)
      }
      const row = await databases
        .getDocument<{ expiresAt: string } & Models.Document>(databaseId(), table, key)
        .catch(() => null)
      if (!row || new Date(row.expiresAt).getTime() !== expiresAt.getTime()) {
        lost = true
        throw new LockBusyError(key)
      }
    },
  }
  try {
    return await fn(lease)
  } finally {
    // Never delete a lock someone else now holds.
    if (!lost) await databases.deleteDocument(databaseId(), table, key).catch(() => {})
  }
}
