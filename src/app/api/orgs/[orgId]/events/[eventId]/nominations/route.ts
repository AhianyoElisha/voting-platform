import { domainErrorResponse, readJson, str, withTenant } from '@/lib/api-tenant'
import { approveNominationGroup, listNominationGroups, rejectNominationGroup } from '@/lib/nominations-server'
import { NextResponse } from 'next/server'

type Params = { params: Promise<{ orgId: string; eventId: string }> }

/** GET: the event's public nominations, grouped (phones masked except for managers). */
export async function GET(_req: Request, { params }: Params) {
  const { orgId, eventId } = await params
  const r = await withTenant(orgId)
  if ('response' in r) return r.response
  try {
    return NextResponse.json({ groups: await listNominationGroups(r.ctx, eventId) })
  } catch (err) {
    return domainErrorResponse(err, r.t, 'nominations.list')
  }
}

/**
 * POST `{ action: 'approve' | 'reject', categoryId, nameKey, name? }`: decides
 * every pending nomination of one name in one category. Owners and admins only.
 */
export async function POST(req: Request, { params }: Params) {
  const { orgId, eventId } = await params
  const r = await withTenant(orgId)
  if ('response' in r) return r.response
  const body = await readJson(req)
  const ref = { eventId, categoryId: str(body.categoryId), nameKey: str(body.nameKey) }
  try {
    if (body.action === 'approve') {
      const { nominee, created, approved } = await approveNominationGroup(r.ctx, ref, { name: str(body.name) })
      return NextResponse.json({
        nominee: { id: nominee.$id, name: nominee.name, code: nominee.code },
        created,
        approved,
      })
    }
    if (body.action === 'reject') return NextResponse.json(await rejectNominationGroup(r.ctx, ref))
    return NextResponse.json({ error: r.t('errors:nomination.groupNotFound'), code: 'badAction' }, { status: 400 })
  } catch (err) {
    return domainErrorResponse(err, r.t, 'nominations.decide')
  }
}
