'use client'

import { apiErrorMessage, postJson } from '@/components/events/api'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/** Connects the signed-in account to the nominee from the emailed link, then opens the portal. */
export default function ConnectInvite({ token }: { token: string }) {
  const { t } = useTranslation()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const connect = async () => {
    setBusy(true)
    setError('')
    try {
      await postJson('/api/portal/claim', { token })
      router.push('/portal')
    } catch (err) {
      setError(apiErrorMessage(err, t('errors:auth.unknown')))
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button
        type="button"
        disabled={busy}
        onClick={() => void connect()}
        className="w-full rounded-xl btn-brand px-4 py-3 text-sm font-medium disabled:opacity-50"
      >
        {busy ? t('web:portal.connect.submitting') : t('web:portal.connect.submit')}
      </button>
    </div>
  )
}
