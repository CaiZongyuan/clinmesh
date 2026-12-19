import { describe, expect, it } from 'vitest'
import { classifyPreviewExecutionError } from '../src/modules/clinical-proposal/application/changeset-sign-errors.ts'
import { WorkflowError } from '../src/modules/outpatient/ports.ts'

describe('classifyPreviewExecutionError', () => {
  it('报告后的修订反馈保留缺项并定位首个字段，诊断反馈明确主诊断数量', () => {
    const error = new WorkflowError('WORKFLOW_CONFLICT', '请更新评估、处置、随访', undefined, undefined, undefined, { revisionField: 'assessment' })
    expect(classifyPreviewExecutionError(error, { groupKind: 'clinical-note', payload: {} }).issues)
      .toMatchObject([{ fieldPath: 'clinicalNote.assessment', message: error.message, severity: 'hard-block' }])
    expect(classifyPreviewExecutionError(new WorkflowError('DIAGNOSIS_PRIMARY_REQUIRED', 'Exactly one primary diagnosis is required'),
      { groupKind: 'diagnosis-set', payload: {} }).issues)
      .toMatchObject([{ code: 'DIAGNOSIS_PRIMARY_REQUIRED', message: '必须且只能选择一个主诊断。' }])
  })

  it('maps every medicationCatalogItemId in PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED details to its own prescription row issue', () => {
    const error = new WorkflowError(
      'CATALOG_CONFLICT',
      'The confirmed diagnosis does not allow medication-oseltamivir',
      undefined,
      'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
      undefined,
      { medicationCatalogItemIds: ['medication-oseltamivir', 'medication-nitroglycerin'] },
    )
    const result = classifyPreviewExecutionError(error, {
      groupKind: 'prescription-sheet',
      payload: {
        items: [
          { rowId: 'rx-1', catalogItemId: 'medication-acetaminophen' },
          { rowId: 'rx-2', catalogItemId: 'medication-oseltamivir' },
          { rowId: 'rx-3', catalogItemId: 'medication-nitroglycerin' },
        ],
      },
    })
    expect(result.rethrow).toBeUndefined()
    expect(result.issues).toEqual([
      {
        severity: 'hard-block',
        code: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
        fieldPath: 'prescription.items[rx-2]',
        message: 'The confirmed diagnosis does not allow medication-oseltamivir',
        overridable: false,
        source: 'executor',
      },
      {
        severity: 'hard-block',
        code: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
        fieldPath: 'prescription.items[rx-3]',
        message: 'The confirmed diagnosis does not allow medication-nitroglycerin',
        overridable: false,
        source: 'executor',
      },
    ])
  })
})
