'use client'

import { apiErrorMessage, postJson } from '@/components/events/api'
import { inputClass } from '@/components/organization/OrganizationFields'
import PaymentNotice from '@/components/PaymentNotice'
import { NOMINATOR_NAME_MAX, NOMINEE_NAME_MAX, REASON_MAX } from '@/lib/nominations'
import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** The public nomination form on an event page (PRD 5.2, decision #5). */
export default function NominationForm({
  orgSlug,
  eventSlug,
  categories,
}: {
  orgSlug: string
  eventSlug: string
  categories: { id: string; name: string }[]
}) {
  const { t } = useTranslation()
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? '')
  const [nomineeName, setNomineeName] = useState('')
  const [reason, setReason] = useState('')
  const [nominatorName, setNominatorName] = useState('')
  const [nominatorPhone, setNominatorPhone] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      await postJson('/api/public/nominations', {
        orgSlug,
        eventSlug,
        categoryId,
        nomineeName,
        reason,
        nominatorName,
        nominatorPhone,
      })
      setDone(nomineeName.trim())
      setNomineeName('')
      setReason('')
    } catch (err) {
      setError(apiErrorMessage(err, t('errors:auth.unknown')))
    } finally {
      setBusy(false)
    }
  }

  if (categories.length === 0) return null

  if (done !== null) {
    return (
      <div className="space-y-3 rounded-2xl border border-green-200 bg-green-50 p-6 text-center dark:border-green-800 dark:bg-green-900/20">
        <HugeiconsIcon icon={CheckmarkCircle02Icon} size={40} className="mx-auto text-green-600" />
        <p className="font-semibold text-neutral-900 dark:text-white">
          {t('web:nominations.form.thanks', { name: done })}
        </p>
        <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('web:nominations.form.thanksBody')}</p>
        <button type="button" onClick={() => setDone(null)} className="text-sm font-medium text-primary-600 underline">
          {t('web:nominations.form.another')}
        </button>
      </div>
    )
  }

  const label = 'text-sm font-medium text-neutral-700 dark:text-neutral-300'
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-center dark:border-red-800 dark:bg-red-900/20">
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          {t('web:nominations.form.category')}
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={`${inputClass} mt-1`}>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          {t('web:nominations.form.nomineeName')}
          <input
            value={nomineeName}
            onChange={(e) => setNomineeName(e.target.value)}
            required
            minLength={2}
            maxLength={NOMINEE_NAME_MAX}
            className={`${inputClass} mt-1`}
          />
        </label>
        <label className={`${label} sm:col-span-2`}>
          {t('web:nominations.form.reason')}
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
            minLength={3}
            maxLength={REASON_MAX}
            rows={3}
            className={`${inputClass} mt-1`}
          />
        </label>
        <label className={label}>
          {t('web:nominations.form.nominatorName')}
          <input
            value={nominatorName}
            onChange={(e) => setNominatorName(e.target.value)}
            required
            minLength={2}
            maxLength={NOMINATOR_NAME_MAX}
            autoComplete="name"
            className={`${inputClass} mt-1`}
          />
        </label>
        <label className={label}>
          {t('web:nominations.form.nominatorPhone')}
          <input
            type="tel"
            value={nominatorPhone}
            onChange={(e) => setNominatorPhone(e.target.value)}
            required
            autoComplete="tel"
            className={`${inputClass} mt-1`}
            placeholder="024 123 4567"
          />
          <PaymentNotice textKey="web:nominations.form.phoneNotice" />
        </label>
      </div>
      <button
        type="submit"
        disabled={busy}
        className="w-full rounded-xl btn-brand px-4 py-3 text-sm font-medium disabled:opacity-50"
      >
        {busy ? t('web:nominations.form.submitting') : t('web:nominations.form.submit')}
      </button>
    </form>
  )
}
