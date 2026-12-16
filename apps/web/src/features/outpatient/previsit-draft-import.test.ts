import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { describe, expect, it } from 'vitest'
import {
  applyPrevisitDraftImport,
  applyPrevisitFirstVisitImport,
  revertPrevisitDraftImport,
} from './previsit-draft-import.ts'

function makeDocument(overrides: Partial<ClinicalDocumentContent> = {}): ClinicalDocumentContent {
  return {
    allergyHistory: '',
    assessment: '医生临床评估',
    auxiliaryExamination: '心电图 ST 段压低',
    chiefComplaint: '分诊主诉原文',
    disposition: '医生拟开检验',
    familyHistory: '',
    followUp: '1 周后复诊',
    historyOfPresentIllness: '',
    menstrualHistory: '',
    obstetricHistory: '',
    physicalExamination: 'BP 128/80 mmHg',
    priorMedicalHistory: '系统未记录既往病史。',
    ...overrides,
  }
}

describe('previsit 7 项白名单病历导入与撤回', () => {
  it('仅导入患者白名单字段、绝不碰医生临床判断 5 项，且支持无损一键撤回', () => {
    const baseline = makeDocument()
    const current = { ...baseline }

    const result = applyPrevisitDraftImport({
      current,
      baseline,
      draft: {
        chiefComplaint: '患者诊前自述：快走及上坡时胸骨后紧缩感 3 周',
        historyOfPresentIllness: '患者诊前自述：快走及上坡时胸骨后紧缩感 3 周；外院血脂升高多年',
        priorMedicalHistory: '患者诊前自述：高脂血症 5 年',
      },
    })

    expect(result.importedFields).toEqual([
      'chiefComplaint',
      'historyOfPresentIllness',
      'priorMedicalHistory',
    ])
    expect(result.skippedFields).toEqual([])
    expect(result.nextDocument.chiefComplaint).toBe('患者诊前自述：快走及上坡时胸骨后紧缩感 3 周')
    expect(result.nextDocument.historyOfPresentIllness).toContain('患者诊前自述')
    expect(result.nextDocument.priorMedicalHistory).toBe('患者诊前自述：高脂血症 5 年')
    // 医生临床判断 5 项绝不被改动
    expect(result.nextDocument.physicalExamination).toBe('BP 128/80 mmHg')
    expect(result.nextDocument.auxiliaryExamination).toBe('心电图 ST 段压低')
    expect(result.nextDocument.assessment).toBe('医生临床评估')
    expect(result.nextDocument.disposition).toBe('医生拟开检验')
    expect(result.nextDocument.followUp).toBe('1 周后复诊')
    // 未问字段不脑补阴性
    expect(result.nextDocument.allergyHistory).toBe('')
    expect(result.nextDocument.familyHistory).toBe('')

    // 一键撤回恢复到导入前精确快照
    const reverted = revertPrevisitDraftImport(result.nextDocument, {
      previousValues: result.previousValues,
      importedValues: result.importedValues,
    })
    expect(reverted.nextDocument).toEqual(current)
    expect(reverted.revertedFields).toEqual([
      'chiefComplaint',
      'historyOfPresentIllness',
      'priorMedicalHistory',
    ])
    expect(reverted.preservedEditedFields).toEqual([])
  })

  it('撤回导入时保护医生导入后继续手工修改的字段，仅恢复未再改动的导入字段', () => {
    const baseline = makeDocument()
    const result = applyPrevisitDraftImport({
      current: baseline,
      baseline,
      draft: {
        chiefComplaint: '患者诊前自述：阵发胸闷 2 天',
        historyOfPresentIllness: '患者诊前自述：活动后胸闷伴气短',
        priorMedicalHistory: '患者诊前自述：高血压 3 年',
      },
    })

    // 医生在导入后手动修订了主诉，未动现病史和既往史
    const editedAfterImport: ClinicalDocumentContent = {
      ...result.nextDocument,
      chiefComplaint: '医生核实修订主诉：劳力性胸闷 2 天',
    }

    const reverted = revertPrevisitDraftImport(editedAfterImport, {
      previousValues: result.previousValues,
      importedValues: result.importedValues,
    })
    expect(reverted.revertedFields).toEqual(['historyOfPresentIllness', 'priorMedicalHistory'])
    expect(reverted.preservedEditedFields).toEqual(['chiefComplaint'])
    expect(reverted.nextDocument.chiefComplaint).toBe('医生核实修订主诉：劳力性胸闷 2 天')
    expect(reverted.nextDocument.historyOfPresentIllness).toBe(baseline.historyOfPresentIllness)
    expect(reverted.nextDocument.priorMedicalHistory).toBe(baseline.priorMedicalHistory)
  })

  it('自动跳过医生已手动修改或已保存草稿中的字段，并在已有系统既往史时采用追加而非覆盖', () => {
    const baseline = makeDocument({
      priorMedicalHistory: '外院 LDL-C 5.6 mmol/L',
    })
    const current = {
      ...baseline,
      chiefComplaint: '医生手工录入主诉：劳力性胸闷 3 周',
    }

    const result = applyPrevisitDraftImport({
      current,
      baseline,
      manualFields: new Set(['chiefComplaint']),
      persistedDraft: { historyOfPresentIllness: '已保存现病史草稿' },
      draft: {
        chiefComplaint: '患者诊前自述：胸闷',
        historyOfPresentIllness: '患者诊前自述：胸闷补充',
        priorMedicalHistory: '患者诊前自述：父母有早发冠心病史',
      },
    })

    expect(result.skippedFields).toEqual(['chiefComplaint', 'historyOfPresentIllness'])
    expect(result.importedFields).toEqual(['priorMedicalHistory'])
    expect(result.nextDocument.chiefComplaint).toBe('医生手工录入主诉：劳力性胸闷 3 周')
    expect(result.nextDocument.priorMedicalHistory).toBe(
      '外院 LDL-C 5.6 mmol/L\n患者诊前自述：父母有早发冠心病史',
    )
  })
})

describe('现场建档病例导入到首诊记录现病史', () => {
  const draft = {
    chiefComplaint: '患者诊前自述：耳鸣 / 听力下降（2 ~ 3 天）',
    historyOfPresentIllness: '患者诊前自述：持续时间：2 ~ 3 天；明确否认：头部外伤',
    allergyHistory: '患者诊前自述：无已知药物过敏',
  }

  it('现病史为空时把白名单自述按栏目合并写入，只在开头标注一次来源', () => {
    const result = applyPrevisitFirstVisitImport('  ', draft)
    expect(result.nextHistory).toBe(
      '患者诊前自述：\n主诉：耳鸣 / 听力下降（2 ~ 3 天）\n现病史：持续时间：2 ~ 3 天；明确否认：头部外伤\n过敏史：无已知药物过敏',
    )
    expect(result.importedFields).toEqual(['chiefComplaint', 'historyOfPresentIllness', 'allergyHistory'])
    expect(result.skippedFields).toEqual([])
  })

  it('现病史已有医生内容时整体跳过，不覆盖', () => {
    const result = applyPrevisitFirstVisitImport('医生已写的现病史', draft)
    expect(result.nextHistory).toBeUndefined()
    expect(result.importedFields).toEqual([])
    expect(result.skippedFields).toEqual(['historyOfPresentIllness'])
  })
})
