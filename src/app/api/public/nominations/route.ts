import { getTranslations } from '@/lib/i18n-server'
import { NominationError } from '@/lib/nominations'
import { submitNomination } from '@/lib/nominations-server'
import { normalizeGhanaPhone } from '@/lib/phone'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { NextResponse } from 'next/server'

/** Limits for the public form (decided 2026-12-17 with #5's build). */
const NOMINATIONS_PER_IP_PER_MINUTE = 5
const NOMINATIONS_PER_PHONE_PER_HOUR = 3

/**
 * POST /api/public/nominations
 * `{ orgSlug, eventSlug, categoryId, nomineeName, reason, nominatorName, nominatorPhone }`
 *
 * Public, no session (PRD 5.2, decision #5). Records a pending nomination for
 * the organizer to approve; nothing becomes a nominee here.
 */
export async function POST(req: Request) {
  const { t } = await getTranslations()
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' ? v : '')

  const limited = () =>
    NextResponse.json(
      { error: t('errors:nomination.rateLimited'), code: 'rateLimited' },
      { status: 429, headers: { 'Retry-After': '60' } }
    )
  if (!(await rateLimit(`nominate:ip:${clientIp(req.headers)}`, NOMINATIONS_PER_IP_PER_MINUTE, 60_000)).ok)
    return limited()
  const phone = normalizeGhanaPhone(s(body.nominatorPhone))
  if (phone && !(await rateLimit(`nominate:phone:${phone}`, NOMINATIONS_PER_PHONE_PER_HOUR, 60 * 60_000)).ok)
    return limited()

  try {
    const { duplicate } = await submitNomination({
      orgSlug: s(body.orgSlug),
      eventSlug: s(body.eventSlug),
      categoryId: s(body.categoryId),
      nomineeName: s(body.nomineeName),
      reason: s(body.reason),
      nominatorName: s(body.nominatorName),
      nominatorPhone: s(body.nominatorPhone),
    })
    return NextResponse.json({ ok: true, duplicate }, { status: duplicate ? 200 : 201 })
  } catch (err) {
    if (err instanceof NominationError) {
      const status = err.problem === 'notFound' ? 404 : err.problem === 'nominationsClosed' ? 409 : 400
      return NextResponse.json({ error: t(`errors:nomination.${err.problem}`), code: err.problem }, { status })
    }
    console.error('[nominations.submit] Error:', err)
    return NextResponse.json({ error: t('errors:auth.unknown') }, { status: 500 })
  }
}
