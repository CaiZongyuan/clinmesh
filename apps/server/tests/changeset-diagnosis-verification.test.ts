import { expect, it } from 'vitest'
import { applyAgentDraftEntryToPayload } from '../src/modules/clinical-proposal/domain/changeset-rules.ts'

it.each([false, true])('助手建议更换疾病不会继承旧疾病的核实状态与依据，恢复已签行 %s', restored => {
  const original = { rowId: 'dx-1', catalogItemId: 'original', role: 'primary', verificationStatus: 'confirmed' } as const
  const row = { ...original, evidence: [{ kind: 'report' as const, reportId: 'original-report', version: '1' }] }
  const change = (value: string) => applyAgentDraftEntryToPayload({ items: restored ? [] : [row] }, 'diagnosis-set', {
    fieldPath: 'diagnosis.items[dx-1].catalogItemId', kind: 'fill', rowId: row.rowId, value,
    ...(restored && { committedRow: row }),
  })
  expect(change('original').payload.items).toEqual([row])
  const updated = change('other')
  expect(updated.payload.items).toEqual([{ ...original, catalogItemId: 'other', verificationStatus: 'unconfirmed' }])
  expect(updated.lockPaths).toContain('diagnosis.items[dx-1].verificationStatus')
  expect(row.verificationStatus).toBe('confirmed')
})

it('尚无主诊断时采纳专病包非排除诊断建议自动落为主诊断且保留疑似/待查，已有主诊断或已排除建议不自动升主', () => {
  const suggestion = {
    fieldPath: 'diagnosis.items[dx-pack-1]',
    kind: 'list-add' as const,
    rowId: 'dx-pack-1',
    value: { rowId: 'dx-pack-1', catalogItemId: 'dx-cad', role: 'secondary', verificationStatus: 'unconfirmed' },
  }
  // 既无草稿主诊断也无已确认主诊断：首条非排除建议升为主诊断并保留 unconfirmed
  const first = applyAgentDraftEntryToPayload({ items: [] }, 'diagnosis-set', suggestion, {
    hasConfirmedPrimaryDiagnosis: false,
  })
  expect(first.payload.items).toEqual([
    { rowId: 'dx-pack-1', catalogItemId: 'dx-cad', role: 'primary', verificationStatus: 'unconfirmed' },
  ])

  // 草稿已有主诊断时，第二条保持次诊断
  const second = applyAgentDraftEntryToPayload(first.payload, 'diagnosis-set', {
    fieldPath: 'diagnosis.items[dx-pack-2]',
    kind: 'list-add',
    rowId: 'dx-pack-2',
    value: { rowId: 'dx-pack-2', catalogItemId: 'dx-htn', role: 'secondary', verificationStatus: 'unconfirmed' },
  }, { hasConfirmedPrimaryDiagnosis: false })
  expect(second.payload.items).toEqual([
    { rowId: 'dx-pack-1', catalogItemId: 'dx-cad', role: 'primary', verificationStatus: 'unconfirmed' },
    { rowId: 'dx-pack-2', catalogItemId: 'dx-htn', role: 'secondary', verificationStatus: 'unconfirmed' },
  ])

  // 已有已确认主诊断时保持次诊断
  const withConfirmed = applyAgentDraftEntryToPayload({ items: [] }, 'diagnosis-set', suggestion, {
    hasConfirmedPrimaryDiagnosis: true,
  })
  expect(withConfirmed.payload.items).toEqual([
    { rowId: 'dx-pack-1', catalogItemId: 'dx-cad', role: 'secondary', verificationStatus: 'unconfirmed' },
  ])

  // 省略 verificationStatus 的非排除次诊断建议采纳后同样默认落为 unconfirmed（疑似/待查）
  const omittedStatus = applyAgentDraftEntryToPayload({ items: [] }, 'diagnosis-set', {
    fieldPath: 'diagnosis.items[dx-pack-omitted]',
    kind: 'list-add',
    rowId: 'dx-pack-omitted',
    value: { rowId: 'dx-pack-omitted', catalogItemId: 'dx-cad', role: 'secondary' },
  }, { hasConfirmedPrimaryDiagnosis: false })
  expect(omittedStatus.payload.items).toEqual([
    { rowId: 'dx-pack-omitted', catalogItemId: 'dx-cad', role: 'primary', verificationStatus: 'unconfirmed' },
  ])

  // 已排除建议永不自动升为主诊断
  const refuted = applyAgentDraftEntryToPayload({ items: [] }, 'diagnosis-set', {
    fieldPath: 'diagnosis.items[dx-refuted]',
    kind: 'list-add',
    rowId: 'dx-refuted',
    value: { rowId: 'dx-refuted', catalogItemId: 'dx-cad', role: 'secondary', verificationStatus: 'refuted' },
  }, { hasConfirmedPrimaryDiagnosis: false })
  expect(refuted.payload.items).toEqual([
    { rowId: 'dx-refuted', catalogItemId: 'dx-cad', role: 'secondary', verificationStatus: 'refuted' },
  ])
})
