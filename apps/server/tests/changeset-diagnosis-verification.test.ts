import { expect, it } from 'vitest'
import { applyAgentDraftEntryToPayload } from '../src/modules/clinical-proposal/domain/changeset-rules.ts'

it.each([false, true])('助手建议更换疾病不会继承旧疾病确诊状态，恢复已签行 %s', restored => {
  const row = { rowId: 'dx-1', catalogItemId: 'original', role: 'primary', verificationStatus: 'confirmed' } as const
  const change = (value: string) => applyAgentDraftEntryToPayload({ items: restored ? [] : [row] }, 'diagnosis-set', {
    fieldPath: 'diagnosis.items[dx-1].catalogItemId', kind: 'fill', rowId: row.rowId, value,
    ...(restored && { committedRow: row }),
  })
  expect(change('original').payload.items).toEqual([row])
  const updated = change('other')
  expect(updated.payload.items).toEqual([{ ...row, catalogItemId: 'other', verificationStatus: 'unconfirmed' }])
  expect(updated.lockPaths).toContain('diagnosis.items[dx-1].verificationStatus')
  expect(row.verificationStatus).toBe('confirmed')
})
