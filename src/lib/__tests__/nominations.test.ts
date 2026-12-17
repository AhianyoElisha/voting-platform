import { describe, expect, test } from 'vitest'
import { NominationError, groupNominations, nominationNameKey, validateNomination } from '../nominations'
import type { NominationDoc } from '../types'

const valid = {
  categoryId: 'cat1',
  nomineeName: '  Ama   Owusu ',
  reason: 'She led the outreach week.',
  nominatorName: 'Kofi Mensah',
  nominatorPhone: '024 123 4567',
}

const problem = (fn: () => unknown) => {
  try {
    fn()
  } catch (err) {
    return err instanceof NominationError ? err.problem : 'other'
  }
  return null
}

describe('nominationNameKey', () => {
  test('ignores case, accents, punctuation and spacing', () => {
    expect(nominationNameKey('Ama  Owusu.')).toBe('ama owusu')
    expect(nominationNameKey('AMA OWUSU')).toBe('ama owusu')
    expect(nominationNameKey('Ámà Owusu-')).toBe('ama owusu')
    expect(nominationNameKey('Owusu, Ama')).not.toBe(nominationNameKey('Ama Owusu'))
  })
})

describe('validateNomination', () => {
  test('normalizes a good submission', () => {
    expect(validateNomination(valid)).toEqual({
      categoryId: 'cat1',
      nomineeName: 'Ama Owusu',
      nameKey: 'ama owusu',
      reason: 'She led the outreach week.',
      nominatorName: 'Kofi Mensah',
      nominatorPhone: '233241234567',
    })
  })

  test('refuses each bad field', () => {
    expect(problem(() => validateNomination({ ...valid, nomineeName: 'A' }))).toBe('nameTooShort')
    expect(problem(() => validateNomination({ ...valid, nomineeName: '!!!' }))).toBe('nameTooShort')
    expect(problem(() => validateNomination({ ...valid, nomineeName: 'x'.repeat(121) }))).toBe('nameTooLong')
    expect(problem(() => validateNomination({ ...valid, reason: 'ok' }))).toBe('reasonTooShort')
    expect(problem(() => validateNomination({ ...valid, reason: 'x'.repeat(501) }))).toBe('reasonTooLong')
    expect(problem(() => validateNomination({ ...valid, nominatorName: ' ' }))).toBe('nominatorNameInvalid')
    expect(problem(() => validateNomination({ ...valid, nominatorPhone: '12345' }))).toBe('phoneInvalid')
    expect(problem(() => validateNomination({ ...valid, categoryId: '' }))).toBe('categoryNotInEvent')
  })
})

let seq = 0
function row(fields: Partial<NominationDoc>): NominationDoc {
  seq += 1
  return {
    $id: `n${seq}`,
    $sequence: seq,
    $createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(),
    $updatedAt: '',
    $permissions: [],
    $collectionId: 'nominations',
    $databaseId: 'voteapp',
    organizationId: 'org1',
    eventId: 'e1',
    categoryId: 'cat1',
    nomineeName: 'Ama Owusu',
    nameKey: 'ama owusu',
    reason: 'r',
    nominatorName: 'K',
    nominatorPhone: '233241234567',
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    nomineeId: null,
    ...fields,
  }
}

describe('groupNominations', () => {
  test('groups by category, name key and status, largest first, with the most common spelling', () => {
    const groups = groupNominations([
      row({ nomineeName: 'ama owusu' }),
      row({ nomineeName: 'Ama Owusu' }),
      row({ nomineeName: 'Ama Owusu' }),
      row({ nomineeName: 'Yaw Boateng', nameKey: 'yaw boateng' }),
      row({ categoryId: 'cat2' }),
      row({ status: 'approved', nomineeId: 'nm1', decidedAt: '2026-12-02T00:00:00Z' }),
    ])
    expect(groups.map((g) => [g.categoryId, g.displayName, g.status, g.count])).toEqual([
      ['cat1', 'Ama Owusu', 'pending', 3],
      ['cat2', 'Ama Owusu', 'pending', 1],
      ['cat1', 'Ama Owusu', 'approved', 1],
      ['cat1', 'Yaw Boateng', 'pending', 1],
    ])
    expect(groups[2].nomineeId).toBe('nm1')
  })

  test('on a tie the earliest spelling wins', () => {
    const [g] = groupNominations([row({ nomineeName: 'AMA OWUSU' }), row({ nomineeName: 'Ama Owusu' })])
    expect(g.displayName).toBe('AMA OWUSU')
  })
})
