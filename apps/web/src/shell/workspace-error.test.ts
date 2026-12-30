import { describe, expect, it } from 'vitest'
import { ApiClientError } from './api-client.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from './workspace-error.ts'
import { getWorkspaceMessages } from './workspace-catalogs.ts'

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
    )).toBe('该病例缺少此检验的结果依据，无法开具检验。')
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
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY', 'private'), getWorkspaceMessages('zh-CN')))
    .toContain('请先在上方「仿真管理」点击「重置数据」')
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY', 'private'), getWorkspaceMessages('en-US')))
    .toContain('Reset the scenario')
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_MONITORING_DEMO_EPOCH_CONFLICT', 'private'), getWorkspaceMessages('zh-CN')))
    .toContain('当前数据世代已变化')
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_MONITORING_DEMO_IN_PROGRESS', 'private'), getWorkspaceMessages('zh-CN')))
    .toContain('正在准备 3 床住院监护演示病例')
  expect(getWorkspaceErrorMessage(new ApiClientError(409, 'INPATIENT_MONITORING_DEMO_UNAVAILABLE', 'private'), getWorkspaceMessages('zh-CN')))
    .toContain('无法准备 3 床住院监护演示病例')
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

it('maps 403 DEMO_PROFILE_CAPABILITY_DISABLED, PATIENT_CHANNEL_SCOPE_DENIED, and PRACTITIONER_ROLE_REQUIRED before generic permission denied', () => {
  const zh = getWorkspaceMessages('zh-CN')
  const en = getWorkspaceMessages('en-US')

  const multiPack = new ApiClientError(403, 'DEMO_PROFILE_CAPABILITY_DISABLED', 'POST /api/his/v1/raw', undefined, undefined, {
    details: {
      capability: 'longitudinal-enrollment-and-multi-pack',
      demoProfile: 'm1-outpatient',
    },
  })
  expect(getWorkspaceErrorTitle(multiPack, zh, zh.operationFailed)).toBe('当前演示配置未开放此能力')
  expect(getWorkspaceErrorTitle(multiPack, en, en.operationFailed)).toBe('Disabled in demo profile')
  expect(getWorkspaceErrorMessage(multiPack, zh)).toBe('首期演示每次就诊仅支持启用一个完整专病管理包；请先停用当前专病包、点击“更换”，或切换至完整医院配置。')
  expect(getWorkspaceErrorMessage(multiPack, zh)).not.toBe(zh.permissionDeniedDescription)
  expect(getWorkspaceErrorMessage(multiPack, zh)).not.toContain('/api/his/v1/raw')
  expect(getWorkspaceErrorMessage(multiPack, en)).toBe('The M1 outpatient demo profile supports one active management disease pack per visit. Disable or replace the active pack, or switch to the full-hospital profile.')

  const inpatientDemo = new ApiClientError(403, 'DEMO_PROFILE_CAPABILITY_DISABLED', 'POST /api/his/v1/inpatient/secret', undefined, undefined, {
    details: {
      capability: 'inpatient',
      demoProfile: 'm1-outpatient',
    },
  })
  expect(getWorkspaceErrorMessage(inpatientDemo, zh)).toBe('当前首期演示配置已关闭此能力；如需使用请切换至完整医院配置。')
  expect(getWorkspaceErrorMessage(inpatientDemo, en)).toBe('This capability is disabled in the current M1 outpatient demo profile; switch to the full-hospital profile to use it.')

  const scopeDenied = new ApiClientError(403, 'PATIENT_CHANNEL_SCOPE_DENIED', 'raw')
  expect(getWorkspaceErrorMessage(scopeDenied, zh)).toContain('患者通道')
  expect(getWorkspaceErrorMessage(scopeDenied, zh)).not.toBe(zh.permissionDeniedDescription)

  const roleRequired = new ApiClientError(403, 'PRACTITIONER_ROLE_REQUIRED', 'raw')
  expect(getWorkspaceErrorMessage(roleRequired, zh)).toContain('有效岗位上下文')

  const roleNotAllowed = new ApiClientError(403, 'ROLE_NOT_ALLOWED', 'raw')
  expect(getWorkspaceErrorTitle(roleNotAllowed, zh, zh.operationFailed)).toBe(zh.permissionDenied)
  expect(getWorkspaceErrorMessage(roleNotAllowed, zh)).toBe(zh.permissionDeniedDescription)
})
