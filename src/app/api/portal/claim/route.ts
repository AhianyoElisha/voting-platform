import { getSessionUserId } from '@/lib/auth-session'
import { getTranslations } from '@/lib/i18n-server'
import { ClaimError, claimInvite, linkInvite } from '@/lib/nominee-invite-server'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { NextResponse } from 'next/server'

/**
 * POST { token, password }: set the password of the account the invite made.
 * No session needed; the emailed token is the proof.
 * POST { token }: connect the signed-in account, when the address already had one.
 */
export async function POST(req: Request) {
  const { t } = await getTranslations()
  const ip = clientIp(req.headers)
  if (!(await rateLimit(`claim:${ip}`, 10, 60_000)).ok) {
    return NextResponse.json({ error: t('errors:vote.rateLimited'), code: 'rateLimited' }, { status: 429 })
  }
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const token = typeof body?.token === 'string' ? body.token : ''
  const password = typeof body?.password === 'string' ? body.password : null
  try {
    if (password === null) {
      await linkInvite(token, await getSessionUserId())
      return NextResponse.json({ linked: true })
    }
    const { email } = await claimInvite(token, password)
    return NextResponse.json({ email })
  } catch (err) {
    if (err instanceof ClaimError) {
      return NextResponse.json(
        { error: t(`errors:claim.${err.problem}`), code: err.problem },
        { status: err.problem === 'signInRequired' ? 401 : 400 }
      )
    }
    console.error('[portal.claim] Error:', err)
    return NextResponse.json({ error: t('errors:auth.unknown') }, { status: 500 })
  }
}
