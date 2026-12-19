import { ID, Query } from 'node-appwrite'
import { createAdminClient, withRetry } from './appwrite-server'
import { writeAuditLog } from './audit'
import { APPWRITE } from './constants'
import {
  databaseId,
  getOrganization,
  getTenantDocument,
  runInTransaction,
  updateTenantDocument,
  type TenantContext,
} from './db'
import { getEmailProvider, type EmailProvider } from './email'
import { checkInviteToken, generateInviteToken, hashInviteToken } from './invite-token'
import { assertCanManage } from './tenant'
import type { EventDoc, NomineeDoc } from './types'

/**
 * Nominee invites (PRD 5.2a). The organizer invites a nominee; the nominee
 * receives a one-time link by email and nothing else grants portal access
 * (decided 2026-12-19). Signup does not verify addresses, so an account with
 * the right email proves nothing: only the link in the inbox does. It is
 * therefore never returned to the organizer, even when sending fails.
 *
 * - `claim`: no account had the address, so the invite made one. The link
 *   sets its password.
 * - `existing`: an account already had the address. The row stays unlinked
 *   (`userId` null) until the nominee opens the link while signed in to that
 *   account. Its password is never touched: someone who registered the
 *   address first is shut out by the nominee's own password reset.
 */
export type InviteProblem = 'noEmail' | 'alreadyClaimed' | 'eventClosed' | 'wrongEvent'
export type ClaimProblem = 'invalid' | 'expired' | 'used' | 'passwordTooShort' | 'signInRequired' | 'wrongAccount'

export class InviteError extends Error {
  constructor(public readonly problem: InviteProblem) {
    super(`Invite: ${problem}`)
    this.name = 'InviteError'
  }
}

export class ClaimError extends Error {
  constructor(public readonly problem: ClaimProblem) {
    super(`Claim: ${problem}`)
    this.name = 'ClaimError'
  }
}

export const PASSWORD_MIN = 8

function appUrl(baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'): string {
  return baseUrl.replace(/\/$/, '')
}

export function claimUrl(token: string, baseUrl?: string): string {
  return `${appUrl(baseUrl)}/portal/claim/${token}`
}

/** Finds the account for an email, or creates one with a random password that only a claim link can replace. */
async function resolveAuthUser(email: string, name: string): Promise<{ userId: string; created: boolean }> {
  const { users } = createAdminClient()
  const existing = await withRetry(() => users.list([Query.equal('email', [email]), Query.limit(1)]))
  if (existing.users[0]) return { userId: existing.users[0].$id, created: false }
  const password = ID.unique() + ID.unique()
  const created = await withRetry(() => users.create(ID.unique(), email, undefined, password, name))
  return { userId: created.$id, created: true }
}

/**
 * Deletes the Auth account an invite created for an address the organizer has
 * since replaced (OPEN_QUESTIONS #28: don't keep personal data nobody uses).
 * Called only for an unclaimed nominee, whose account came from our own
 * invite with a random password nobody knows. Still, it is deleted only when
 * nothing else uses it: no other nominee row, no workspace membership and no
 * user profile (the address may have signed up as an organizer since).
 * Best effort: a failure is logged and leaves the account in place.
 */
export async function releaseInviteAccount(userId: string): Promise<boolean> {
  const { databases, users } = createAdminClient()
  try {
    const [nominees, memberships, profiles] = await Promise.all([
      withRetry(() =>
        databases.listDocuments(databaseId(), APPWRITE.TABLES.NOMINEES, [
          Query.equal('userId', [userId]),
          Query.limit(1),
        ])
      ),
      withRetry(() =>
        databases.listDocuments(databaseId(), APPWRITE.TABLES.MEMBERSHIPS, [
          Query.equal('userId', [userId]),
          Query.limit(1),
        ])
      ),
      withRetry(() =>
        databases.listDocuments(databaseId(), APPWRITE.TABLES.USERS, [Query.equal('$id', [userId]), Query.limit(1)])
      ),
    ])
    if (nominees.documents.length || memberships.documents.length || profiles.documents.length) return false
    await withRetry(() => users.delete(userId))
    return true
  } catch (err) {
    console.warn(`[nominee] could not release invite account ${userId}:`, err)
    return false
  }
}

export interface InviteOutcome {
  nominee: NomineeDoc
  /** `claim`: the link sets a password. `existing`: the address already has an account, which the link connects. */
  mode: 'claim' | 'existing'
  /** False: the nominee got nothing, and the organizer has to try again. The link itself is never handed over. */
  emailSent: boolean
  emailProvider: string
}

export async function inviteNominee(
  ctx: TenantContext,
  nomineeId: string,
  opts: { email?: EmailProvider; baseUrl?: string; expectedEventId?: string } = {}
): Promise<InviteOutcome> {
  assertCanManage(ctx)
  const nominee = await getTenantDocument<NomineeDoc>(ctx, APPWRITE.TABLES.NOMINEES, nomineeId)
  if (opts.expectedEventId && nominee.eventId !== opts.expectedEventId) throw new InviteError('wrongEvent')
  if (!nominee.email) throw new InviteError('noEmail')
  if (nominee.claimedAt) throw new InviteError('alreadyClaimed')
  const event = await getTenantDocument<EventDoc>(ctx, APPWRITE.TABLES.EVENTS, nominee.eventId)
  if (event.status === 'closed') throw new InviteError('eventClosed')
  const organization = await getOrganization(ctx.organizationId)
  const provider = opts.email ?? getEmailProvider()

  // A row that already has an account got it from an earlier invite of ours,
  // so it may be re-invited to set the password.
  let userId = nominee.userId
  let mode: InviteOutcome['mode'] = 'claim'
  if (!userId) {
    const resolved = await resolveAuthUser(nominee.email, nominee.name)
    if (resolved.created) userId = resolved.userId
    else mode = 'existing'
  }

  const { token, hash, expiresAt } = generateInviteToken()
  const result = await provider.sendNomineeInvite({
    to: nominee.email,
    nomineeName: nominee.name,
    eventTitle: event.title,
    organizationName: organization?.name ?? '',
    mode,
    claimUrl: claimUrl(token, opts.baseUrl),
  })

  // A failed re-send must not kill a link that did reach the nominee.
  const keepEarlierLink = !result.sent && nominee.inviteSentAt !== null && nominee.inviteTokenHash !== null
  const updated = await updateTenantDocument<NomineeDoc>(ctx, APPWRITE.TABLES.NOMINEES, nomineeId, {
    userId,
    ...(keepEarlierLink ? {} : { inviteTokenHash: hash, inviteExpiresAt: expiresAt }),
    inviteSentAt: result.sent ? new Date().toISOString() : nominee.inviteSentAt,
  })
  await writeAuditLog({
    actorId: ctx.userId,
    organizationId: ctx.organizationId,
    action: 'nominee.invite',
    target: `nominees/${nomineeId}`,
    metadata: { mode, emailSent: result.sent, provider: result.provider },
  })
  return { nominee: updated, mode, emailSent: result.sent, emailProvider: result.provider }
}

/** Looks the nominee up by the token's hash; the only way in without a session. */
export async function findNomineeByInviteToken(token: string): Promise<NomineeDoc | null> {
  if (!token || token.length < 16) return null
  const { databases } = createAdminClient()
  const res = await withRetry(() =>
    databases.listDocuments<NomineeDoc>(databaseId(), APPWRITE.TABLES.NOMINEES, [
      Query.equal('inviteTokenHash', [hashInviteToken(token)]),
      Query.limit(1),
    ])
  )
  return res.documents[0] ?? null
}

/**
 * Sets the nominee's password from a valid claim link and burns the token.
 * Only accounts the invite flow created ever carry a token, so this can never
 * reset a pre-existing account. Returns the email to sign in with.
 */
export async function claimInvite(token: string, password: string): Promise<{ email: string; nomineeId: string }> {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) throw new ClaimError('passwordTooShort')
  const nominee = await findNomineeByInviteToken(token)
  if (!nominee) throw new ClaimError('invalid')
  const check = checkInviteToken(token, nominee)
  if (check !== 'ok') throw new ClaimError(check)
  if (!nominee.email) throw new ClaimError('invalid')
  if (!nominee.userId) throw new ClaimError('signInRequired')

  const { users, databases } = createAdminClient()
  await withRetry(() => users.updatePassword(nominee.userId as string, password))
  await withRetry(() =>
    databases.updateDocument(databaseId(), APPWRITE.TABLES.NOMINEES, nominee.$id, {
      claimedAt: new Date().toISOString(),
      inviteTokenHash: null,
      inviteExpiresAt: null,
    })
  )
  await writeAuditLog({
    actorId: nominee.userId,
    organizationId: nominee.organizationId,
    action: 'nominee.claim',
    target: `nominees/${nominee.$id}`,
    metadata: { mode: 'claim' },
  })
  return { email: nominee.email, nomineeId: nominee.$id }
}

/** The account's sign-in address, from Appwrite Auth rather than our profile copy. */
export async function accountEmail(userId: string): Promise<string> {
  const { users } = createAdminClient()
  return (await withRetry(() => users.get(userId))).email.toLowerCase()
}

/**
 * Connects the signed-in account to the nominee from an emailed link, for an
 * address that already had an account when it was invited. Both proofs are
 * needed: the link shows the caller reads that inbox, and the session shows
 * they control the account with that address.
 */
export async function linkInvite(token: string, userId: string | null): Promise<{ nomineeId: string }> {
  const found = await findNomineeByInviteToken(token)
  if (!found) throw new ClaimError('invalid')
  const check = checkInviteToken(token, found)
  if (check !== 'ok') throw new ClaimError(check)
  // A row whose account we made is claimed by setting its password instead.
  if (found.userId || !found.email) throw new ClaimError('invalid')
  if (!userId) throw new ClaimError('signInRequired')
  const email = await accountEmail(userId)

  const { databases } = createAdminClient()
  await runInTransaction(async (tx) => {
    // Re-read: the organizer may have changed the address or re-sent the invite meanwhile.
    const fresh = await databases.getDocument<NomineeDoc>(databaseId(), APPWRITE.TABLES.NOMINEES, found.$id, [], tx)
    if (fresh.userId || checkInviteToken(token, fresh) !== 'ok') throw new ClaimError('invalid')
    if (fresh.email?.toLowerCase() !== email) throw new ClaimError('wrongAccount')
    await databases.updateDocument(
      databaseId(),
      APPWRITE.TABLES.NOMINEES,
      found.$id,
      { userId, claimedAt: new Date().toISOString(), inviteTokenHash: null, inviteExpiresAt: null },
      undefined,
      tx
    )
  })
  await writeAuditLog({
    actorId: userId,
    organizationId: found.organizationId,
    action: 'nominee.claim',
    target: `nominees/${found.$id}`,
    metadata: { mode: 'existing' },
  })
  return { nomineeId: found.$id }
}
