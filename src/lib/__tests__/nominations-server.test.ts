import { beforeEach, describe, expect, test, vi } from 'vitest'
import { UNIQUE_INDEXES, createFakeDatabases, type FakeDatabases } from './fake-appwrite'

let fake: FakeDatabases
vi.mock('../appwrite-server', () => ({
  createAdminClient: () => ({ databases: fake }),
  withRetry: <T>(fn: () => Promise<T>) => fn(),
}))

import { TenantMismatchError, type TenantContext } from '../db'
import { createEvent, setEventStatus } from '../events-server'
import { NominationError } from '../nominations'
import {
  acceptsNominations,
  approveNominationGroup,
  approvedNomineeId,
  listNominationGroups,
  rejectNominationGroup,
  setNominationsOpen,
  submitNomination,
} from '../nominations-server'
import { createCategory, listNominees } from '../nominees-server'
import { ForbiddenError } from '../tenant'
import type { EventDoc, NominationDoc } from '../types'

const owner: TenantContext = { organizationId: 'org1', userId: 'u1', role: 'owner' }
const staff: TenantContext = { organizationId: 'org1', userId: 'u2', role: 'staff' }
const otherOrg: TenantContext = { organizationId: 'org2', userId: 'u3', role: 'owner' }

const eventInput = {
  title: 'Faculty Awards',
  votePriceCedis: '1',
  startsAt: '2026-11-01T00:00:00Z',
  endsAt: '2026-11-30T00:00:00Z',
  resultsVisibility: 'count',
}

async function seedOpen() {
  const { event } = await createEvent(owner, eventInput)
  const category = await createCategory(owner, event.$id, 'Most Influential')
  await setEventStatus(owner, event.$id, 'scheduled')
  await setNominationsOpen(owner, event.$id, true)
  return { event, category }
}

const form = (categoryId: string, fields: Record<string, string> = {}) => ({
  orgSlug: 'org-1',
  eventSlug: 'faculty-awards',
  categoryId,
  nomineeName: 'Ama Owusu',
  reason: 'She led the outreach week.',
  nominatorName: 'Kofi Mensah',
  nominatorPhone: '0241234567',
  ...fields,
})

const problemOf = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (err) => (err instanceof NominationError ? err.problem : err)
  )

beforeEach(() => {
  process.env.APPWRITE_DATABASE_ID = 'voteapp'
  fake = createFakeDatabases(UNIQUE_INDEXES)
  fake.seed('organizations', { $id: 'org1', name: 'Org 1', slug: 'org-1', status: 'active' })
  fake.seed('organizations', { $id: 'org2', name: 'Org 2', slug: 'org-2', status: 'active' })
})

describe('opening and closing', () => {
  test('managers open nominations before voting starts, audited; going live closes them', async () => {
    const { event } = await createEvent(owner, eventInput)
    await expect(setNominationsOpen(staff, event.$id, true)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(setNominationsOpen(otherOrg, event.$id, true)).rejects.toBeInstanceOf(TenantMismatchError)

    const opened = await setNominationsOpen(owner, event.$id, true)
    expect(opened.nominationsOpen).toBe(true)
    // Draft events are not public, so the form does not take submissions yet.
    expect(acceptsNominations(opened)).toBe(false)
    const scheduled = await setEventStatus(owner, event.$id, 'scheduled')
    expect(acceptsNominations(scheduled)).toBe(true)

    const live = await setEventStatus(owner, event.$id, 'live')
    expect(live.nominationsOpen).toBe(false)
    expect(await problemOf(setNominationsOpen(owner, event.$id, true))).toBe('cannotOpen')

    const actions = fake.dump('audit_logs').map((a) => a.action)
    expect(actions).toContain('event.nominations_open')
    expect(fake.dump('audit_logs').find((a) => a.action === 'event.live')?.metadata).toContain('nominationsClosed')
  })
})

describe('submitNomination', () => {
  test('records a nomination for an open, public event', async () => {
    const { event, category } = await seedOpen()
    const { nomination, duplicate } = await submitNomination(form(category.$id))
    expect(duplicate).toBe(false)
    expect(nomination).toMatchObject({
      organizationId: 'org1',
      eventId: event.$id,
      categoryId: category.$id,
      nameKey: 'ama owusu',
      nominatorPhone: '233241234567',
      status: 'pending',
    })
  })

  test('the same phone nominating the same name again is recorded once', async () => {
    const { category } = await seedOpen()
    await submitNomination(form(category.$id))
    const again = await submitNomination(form(category.$id, { nomineeName: 'ama  owusu.' }))
    expect(again.duplicate).toBe(true)
    await submitNomination(form(category.$id, { nominatorPhone: '0551234567' }))
    expect(fake.dump('nominations')).toHaveLength(2)
  })

  test('refuses closed nominations, unknown or suspended organizations, and categories of other events', async () => {
    const { event, category } = await seedOpen()
    const other = await createEvent(owner, { ...eventInput, title: 'Hall Week' })
    const otherCategory = await createCategory(owner, other.event.$id, 'Best Dressed')

    expect(await problemOf(submitNomination(form(otherCategory.$id)))).toBe('categoryNotInEvent')
    expect(await problemOf(submitNomination(form('missing')))).toBe('categoryNotInEvent')
    expect(await problemOf(submitNomination({ ...form(category.$id), orgSlug: 'nope' }))).toBe('notFound')
    // The slug belongs to org1; org2 has no such event.
    expect(await problemOf(submitNomination({ ...form(category.$id), orgSlug: 'org-2' }))).toBe('notFound')

    await setNominationsOpen(owner, event.$id, false)
    expect(await problemOf(submitNomination(form(category.$id)))).toBe('nominationsClosed')

    await setNominationsOpen(owner, event.$id, true)
    fake.seed('organizations', { $id: 'org1', name: 'Org 1', slug: 'org-1', status: 'suspended' })
    expect(await problemOf(submitNomination(form(category.$id)))).toBe('notFound')
    expect(fake.dump('nominations')).toHaveLength(0)
  })

  test('a draft event is not public, even with nominations switched on', async () => {
    const { event } = await createEvent(owner, eventInput)
    const category = await createCategory(owner, event.$id, 'Most Influential')
    await setNominationsOpen(owner, event.$id, true)
    expect(await problemOf(submitNomination(form(category.$id)))).toBe('notFound')
  })
})

describe('listing', () => {
  test('groups for every member, full phones for managers only, nothing across tenants', async () => {
    const { event, category } = await seedOpen()
    await submitNomination(form(category.$id))
    await submitNomination(form(category.$id, { nominatorPhone: '0551234567', nomineeName: 'AMA OWUSU' }))

    const [group] = await listNominationGroups(owner, event.$id)
    expect(group).toMatchObject({ displayName: 'Ama Owusu', count: 2, status: 'pending' })
    expect(group.nominations.map((n) => n.nominatorPhone)).toEqual(['233241234567', '233551234567'])

    const [masked] = await listNominationGroups(staff, event.$id)
    expect(masked.nominations.map((n) => n.nominatorPhone)).toEqual(['•••••••••567', '•••••••••567'])

    await expect(listNominationGroups(otherOrg, event.$id)).rejects.toBeInstanceOf(TenantMismatchError)
  })
})

describe('approving and rejecting', () => {
  test('approval creates one ordinary nominee with a code and round entry, and links every nomination', async () => {
    const { event, category } = await seedOpen()
    await submitNomination(form(category.$id))
    await submitNomination(form(category.$id, { nominatorPhone: '0551234567' }))
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }

    await expect(approveNominationGroup(staff, ref)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(approveNominationGroup(otherOrg, ref)).rejects.toBeInstanceOf(TenantMismatchError)

    const { nominee, created, approved } = await approveNominationGroup(owner, ref)
    expect(created).toBe(true)
    expect(approved).toBe(2)
    expect(nominee).toMatchObject({ name: 'Ama Owusu', isMorale: false, categoryId: category.$id })
    expect(nominee.code).toMatch(/^[1-9]\d{3}$/)
    expect(nominee.$id).toBe(approvedNomineeId('org1', ref))
    expect(fake.dump('round_entries').filter((e) => e.nomineeId === nominee.$id)).toHaveLength(1)

    const rows = fake.dump('nominations') as unknown as NominationDoc[]
    expect(rows.every((r) => r.status === 'approved' && r.nomineeId === nominee.$id && r.decidedBy === 'u1')).toBe(true)
    expect(fake.dump('audit_logs').some((a) => a.action === 'nomination.approve')).toBe(true)
    expect(await problemOf(approveNominationGroup(owner, ref))).toBe('groupNotFound')
  })

  test('a later group of an approved name links to the same nominee instead of duplicating it', async () => {
    const { event, category } = await seedOpen()
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }
    await submitNomination(form(category.$id))
    const first = await approveNominationGroup(owner, ref, { name: 'Ama A. Owusu' })
    expect(first.nominee.name).toBe('Ama A. Owusu')

    await submitNomination(form(category.$id, { nominatorPhone: '0551234567' }))
    const second = await approveNominationGroup(owner, ref)
    expect(second.created).toBe(false)
    expect(second.nominee.$id).toBe(first.nominee.$id)
    expect(await listNominees(owner, event.$id)).toHaveLength(1)
  })

  test('a retry after the nominee was made but the nominations were not marked reuses the nominee', async () => {
    const { event, category } = await seedOpen()
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }
    await submitNomination(form(category.$id))
    const { nominee } = await approveNominationGroup(owner, ref)
    // Simulate the crash: put the nomination back to pending.
    const [row] = fake.dump('nominations')
    fake.seed('nominations', { ...row, status: 'pending', nomineeId: null, decidedAt: null, decidedBy: null })

    const retry = await approveNominationGroup(owner, ref)
    expect(retry).toMatchObject({ created: false, approved: 1 })
    expect(retry.nominee.$id).toBe(nominee.$id)
    expect(await listNominees(owner, event.$id)).toHaveLength(1)
  })

  test('a retry after the nominee was made but before its round entry restores the entry', async () => {
    const { event, category } = await seedOpen()
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }
    await submitNomination(form(category.$id))
    const { nominee } = await approveNominationGroup(owner, ref)
    // Simulate the crash between the nominee row and its round entry.
    const [row] = fake.dump('nominations')
    fake.seed('nominations', { ...row, status: 'pending', nomineeId: null, decidedAt: null, decidedBy: null })
    const [entry] = fake.dump('round_entries').filter((e) => e.nomineeId === nominee.$id)
    await fake.deleteDocument('voteapp', 'round_entries', entry.$id)

    const retry = await approveNominationGroup(owner, ref)
    expect(retry.created).toBe(false)
    const entries = fake.dump('round_entries').filter((e) => e.nomineeId === nominee.$id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ roundId: entry.roundId, voteCount: 0, organizationId: 'org1' })
    const audit = fake.dump('audit_logs').filter((a) => a.action === 'nomination.approve')
    expect(audit[audit.length - 1].metadata).toContain('entryRestored')
  })

  test('linking to a nominee that has round entries leaves them alone', async () => {
    const { event, category } = await seedOpen()
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }
    await submitNomination(form(category.$id))
    const { nominee } = await approveNominationGroup(owner, ref)
    await submitNomination(form(category.$id, { nominatorPhone: '0551234567' }))
    await approveNominationGroup(owner, ref)
    expect(fake.dump('round_entries').filter((e) => e.nomineeId === nominee.$id)).toHaveLength(1)
  })

  test('rejection marks the group, creates nothing, and is audited; closed events refuse decisions', async () => {
    const { event, category } = await seedOpen()
    await submitNomination(form(category.$id))
    const ref = { eventId: event.$id, categoryId: category.$id, nameKey: 'ama owusu' }
    await expect(rejectNominationGroup(staff, ref)).rejects.toBeInstanceOf(ForbiddenError)
    expect(await rejectNominationGroup(owner, ref)).toEqual({ rejected: 1 })
    expect(fake.dump('nominations')[0]).toMatchObject({ status: 'rejected', decidedBy: 'u1' })
    expect(await listNominees(owner, event.$id)).toHaveLength(0)
    expect(fake.dump('audit_logs').some((a) => a.action === 'nomination.reject')).toBe(true)

    // A new nomination of the rejected name forms a fresh pending group.
    await submitNomination(form(category.$id, { nominatorPhone: '0551234567' }))
    const groups = await listNominationGroups(owner, event.$id)
    expect(groups.map((g) => g.status).sort()).toEqual(['pending', 'rejected'])

    await setEventStatus(owner, event.$id, 'live')
    await setEventStatus(owner, event.$id, 'closed')
    expect(await problemOf(approveNominationGroup(owner, ref))).toBe('eventClosed')
    const closed = fake.dump('events').find((e) => e.$id === event.$id) as unknown as EventDoc
    expect(closed.nominationsOpen).toBe(false)
  })
})
