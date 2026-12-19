import ClaimForm from '@/components/portal/ClaimForm'
import ConnectInvite from '@/components/portal/ConnectInvite'
import { getSessionUserId } from '@/lib/auth-session'
import { getTranslations } from '@/lib/i18n-server'
import { checkInviteToken } from '@/lib/invite-token'
import { accountEmail, findNomineeByInviteToken } from '@/lib/nominee-invite-server'
import Logo from '@/shared/Logo'
import { Metadata } from 'next'
import Link from 'next/link'

type Props = { params: Promise<{ token: string }> }

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations()
  return { title: t('web:seo.claim.title') }
}

/**
 * Claim page. An account the invite made gets a password form; an address that
 * already had an account signs in and connects it. Validates the link first, so a
 * dead link gets a message rather than a form that fails.
 */
export default async function ClaimPage({ params }: Props) {
  const { token } = await params
  const { t } = await getTranslations()
  const nominee = await findNomineeByInviteToken(token)
  const check = nominee ? checkInviteToken(token, nominee) : 'invalid'
  const existing = check === 'ok' && !nominee?.userId
  const sessionUserId = existing ? await getSessionUserId() : null
  const signedInAs = sessionUserId ? await accountEmail(sessionUserId) : null

  return (
    <div className="container pb-16">
      <div className="my-16 flex justify-center">
        <Logo className="w-36" />
      </div>
      <div className="mx-auto max-w-md space-y-6">
        <div className="space-y-1 text-center">
          <h1 className="text-xl font-semibold text-neutral-900 dark:text-white">
            {t(existing ? 'web:portal.connect.title' : 'web:portal.claim.title')}
          </h1>
          {check === 'ok' && nominee && (
            <p className="text-sm text-neutral-500 dark:text-neutral-400">
              {nominee.name} · {nominee.email}
            </p>
          )}
        </div>
        {existing && nominee ? (
          <div className="space-y-4 text-center">
            {!signedInAs ? (
              <>
                <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('web:portal.connect.signInBody')}</p>
                <Link
                  href={`/login?redirect=${encodeURIComponent(`/portal/claim/${token}`)}`}
                  className="block rounded-xl btn-brand px-4 py-3 text-sm font-medium"
                >
                  {t('web:portal.connect.signIn')}
                </Link>
                <Link href="/forgot-password" className="block text-sm underline">
                  {t('web:portal.connect.forgot')}
                </Link>
              </>
            ) : signedInAs !== nominee.email?.toLowerCase() ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                {t('web:portal.connect.wrongAccount', { current: signedInAs, invited: nominee.email })}
              </div>
            ) : (
              <>
                <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('web:portal.connect.body')}</p>
                <ConnectInvite token={token} />
              </>
            )}
          </div>
        ) : check === 'ok' ? (
          <>
            <p className="text-center text-sm text-neutral-600 dark:text-neutral-300">{t('web:portal.claim.body')}</p>
            <ClaimForm token={token} />
          </>
        ) : (
          <div className="space-y-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-center dark:border-amber-800 dark:bg-amber-900/20">
            <p className="text-sm text-amber-800 dark:text-amber-300">{t(`errors:claim.${check}`)}</p>
            {check === 'used' && (
              <Link href="/login?redirect=/portal" className="inline-block text-sm font-medium underline">
                {t('web:portal.signIn.cta')}
              </Link>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
