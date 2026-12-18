import type { Models } from 'node-appwrite'
import { createAdminClient } from './appwrite-server'
import { APPWRITE } from './constants'
import { databaseId } from './db'

/**
 * A short-lived mutex row. A transaction is not a lock: two writers can both
 * read the state before either commits. The lock row's id is the lock's key,
 * so a second holder collides on creation (409). An expired lock (a crashed
 * holder) is reclaimed once. Rows live in the `payout_locks` table, which
 * holds every kind of lock: payouts use the organization id as the key,
 * round changes `round_<eventId>`.
 */
export class LockBusyError extends Error {
  constructor(public readonly key: string) {
    super(`Lock busy: ${key}`)
    this.name = 'LockBusyError'
  }
}

export const LOCK_TTL_MS = 30_000

export async function withLock<T>(
  key: string,
  organizationId: string,
  holder: string,
  fn: () => Promise<T>,
  now = new Date()
): Promise<T> {
  const { databases } = createAdminClient()
  const table = APPWRITE.TABLES.PAYOUT_LOCKS
  const acquire = async (): Promise<boolean> => {
    try {
      await databases.createDocument(databaseId(), table, key, {
        organizationId,
        holder,
        expiresAt: new Date(now.getTime() + LOCK_TTL_MS).toISOString(),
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
  try {
    return await fn()
  } finally {
    await databases.deleteDocument(databaseId(), table, key).catch(() => {})
  }
}
