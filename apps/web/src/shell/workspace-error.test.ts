import { describe, expect, it } from 'vitest'
import { ApiClientError } from './api-client.ts'
import { getPrescriptionIssueErrorMessage, getWorkspaceErrorMessage } from './workspace-error.ts'
import { getWorkspaceMessages } from './workspace-i18n.ts'

function signedConflict(owner: 'clinical-document' | 'prescription') {
  return new ApiClientError(409, 'WORKFLOW_CONFLICT', 'The resource is signed', {
    currentStatus: 'signed',
    owner,
    resource: owner === 'clinical-document'
      ? 'Composition/composition-1'
      : 'Prescription/prescription-1',
  })
}

describe('workspace conflict messages', () => {
  it.each([
    ['zh-CN', '主诊断未确诊。请先在诊断页签将主诊断设为确诊，再开具处方。', '请先前往「诊断」页签正式记录未排除的主诊断，再正式开立医嘱或确认无需用药结论。'],
    ['en-US', 'The primary diagnosis is not confirmed. Mark it confirmed in the Diagnosis tab before issuing a prescription.', 'Record a primary diagnosis that has not been ruled out in the Diagnosis tab before issuing orders or confirming that no medication is needed.'],
  ] as const)('distinguishes prescription confirmation from the ordinary order prerequisite in %s', (locale, prescription, orders) => {
    const error = new ApiClientError(409, 'DIAGNOSIS_UNCONFIRMED', 'private prerequisite detail')
    expect(getPrescriptionIssueErrorMessage(error, getWorkspaceMessages(locale))).toBe(prescription)
    expect(getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))).toBe(orders)
  })

  it.each([
    ['zh-CN', '医保预览已失效，请刷新费用与年度余额，重新预览并核对待遇。'],
    ['en-US', 'The benefits preview is no longer valid. Refresh charges and annual balances, then preview and review benefits again.'],
  ] as const)('explains stale insurance previews in %s without exposing server details', (locale, expected) => {
    for (const code of ['INSURANCE_PREVIEW_INVALID', 'INSURANCE_PREVIEW_STALE']) {
      expect(getWorkspaceErrorMessage(new ApiClientError(409, code, 'private insurance detail'), getWorkspaceMessages(locale)))
        .toBe(expected)
    }
  })

  it.each([
    ['zh-CN', 'INSURANCE_SOURCE_STALE', '住院费用已变化。请先查询未确定的原收退款，再撤销原待遇并重新预览。'],
    ['en-US', 'INSURANCE_SOURCE_STALE', 'Admission charges changed. Resolve any unknown original collection or refund, then cancel the original benefits and preview again.'],
    ['zh-CN', 'INSURANCE_BALANCE_CONFLICT', '原待遇或年度余额已变化，请刷新医保信息后重新核对撤销操作。'],
    ['en-US', 'INSURANCE_BALANCE_CONFLICT', 'The original benefits or annual balance changed. Refresh benefits and review the cancellation again.'],
  ] as const)('explains insurance recovery in %s for %s', (locale, code, expected) => {
    expect(getWorkspaceErrorMessage(new ApiClientError(409, code, 'private insurance detail'), getWorkspaceMessages(locale)))
      .toBe(expected)
  })

  it.each(['zh-CN', 'en-US'] as const)('explains model failures in %s without exposing Provider details', locale => {
    const messages = getWorkspaceMessages(locale)
    for (const [code, expected] of [
      ['AI_AUTH_FAILED', messages.aiAuthenticationFailedDescription],
      ['AI_REQUEST_FAILED', messages.aiRequestFailedDescription],
      ['AI_TIMEOUT', messages.aiTimeoutDescription],
      ['AI_RESPONSE_INVALID', messages.aiResponseInvalidDescription],
      ['AI_REQUEST_TOO_LARGE', messages.aiSizeLimitDescription],
      ['AI_RESPONSE_TOO_LARGE', messages.aiSizeLimitDescription],
    ]) {
      expect(getWorkspaceErrorMessage(new ApiClientError(503, code!, 'private-provider-credential'), messages)).toBe(expected)
    }
  })
  it('does not describe every workflow precondition failure as a version change', () => {
    const error = new ApiClientError(409, 'WORKFLOW_CONFLICT', 'The outpatient case has no clinical presentation')
    expect(getWorkspaceErrorMessage(error, getWorkspaceMessages('zh-CN')))
      .toBe('当前业务状态或前置条件不满足，请核对病例信息后重试。')
    expect(getWorkspaceErrorMessage(error, getWorkspaceMessages('en-US')))
      .toBe('The current workflow state or prerequisites do not allow this operation. Check the case information before retrying.')
  })

  it('explains why active generation prevents clearing the patient library', () => {
    expect(getWorkspaceErrorMessage(new ApiClientError(409, 'SCENARIO_GENERATION_RUNNING', 'private detail'), getWorkspaceMessages('zh-CN')))
      .toBe('患者或梗概正在生成，请等待完成后再清空患者库。')
  })

  it('maps a shared signed status according to its clinical owner', () => {
    expect(getWorkspaceErrorMessage(
      signedConflict('clinical-document'),
      getWorkspaceMessages('zh-CN'),
    )).toBe('病历当前状态为“已签署”。请刷新后重新确认。')
    expect(getWorkspaceErrorMessage(
      signedConflict('prescription'),
      getWorkspaceMessages('zh-CN'),
    )).toBe('处方当前状态为“已开具”。请刷新后重新确认。')
    expect(getWorkspaceErrorMessage(
      signedConflict('clinical-document'),
      getWorkspaceMessages('en-US'),
    )).toBe('Clinical document is currently “Signed”. Refresh and confirm again.')
    expect(getWorkspaceErrorMessage(
      signedConflict('prescription'),
      getWorkspaceMessages('en-US'),
    )).toBe('Prescription is currently “Issued”. Refresh and confirm again.')
  })

  it('localizes transport and protocol failures without exposing internal messages', () => {
    const messages = getWorkspaceMessages('zh-CN')

    expect(getWorkspaceErrorMessage(
      new ApiClientError(0, 'NETWORK_ERROR', 'private network detail'),
      messages,
    )).toBe('无法连接科灵脉智服务，请检查网络连接后重试。')
    expect(getWorkspaceErrorMessage(
      new ApiClientError(0, 'REQUEST_TIMEOUT', 'private timeout detail'),
      messages,
    )).toBe('请求超时，请稍后重试。')
    expect(getWorkspaceErrorMessage(
      new ApiClientError(502, 'UNEXPECTED_RESPONSE', 'private gateway detail'),
      messages,
    )).toBe('服务返回了无法识别的数据，请稍后重试。')
  })

  it('explains why a laboratory order cannot generate results', () => {
    expect(getWorkspaceErrorMessage(
      new ApiClientError(409, 'LABORATORY_GENERATION_UNSUPPORTED', 'private detail'),
      getWorkspaceMessages('zh-CN'),
    )).toBe('该病例缺少此检验的合成结果底账，无法开具检验。')
  })

  it('does not expose an unclassified runtime error message', () => {
    expect(getWorkspaceErrorMessage(
      new Error('private implementation detail'),
      getWorkspaceMessages('zh-CN'),
    )).toBe('服务暂时无法完成请求，请稍后重试。')
  })
})

it('localizes inpatient conflicts and local validation without exposing raw exception messages', () => {
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_BED_OCCUPIED', '床位私有错误详情'), getWorkspaceMessages('en-US')))
    .toBe('The bed is occupied. Refresh the ward and choose an available bed.')
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'VIRTUAL_TIME_CONFLICT', 'private clock error'), getWorkspaceMessages('zh-CN')))
    .toBe('医院业务时间已更新或目标时间早于当前时间，请刷新后重新确认。')
  expect(getWorkspaceErrorMessage(new Error('private local validation'), getWorkspaceMessages('zh-CN')))
    .toBe(getWorkspaceMessages('zh-CN').serviceErrorDescription)
  expect(getWorkspaceErrorMessage(new ApiClientError(400, 'INVALID_INPUT', 'private local validation'), getWorkspaceMessages('en-US')))
    .toBe(getWorkspaceMessages('en-US').invalidInputDescription)
})

it.each([
  ['zh-CN', '当前病区不接收新入院，请选择住院病区。'],
  ['en-US', 'This ward does not accept new admissions. Select the default inpatient ward.'],
] as const)('explains the default admission ward in %s', (locale, expected) => {
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_WARD_UNAVAILABLE', 'private ward detail'), getWorkspaceMessages(locale)))
    .toBe(expected)
})
