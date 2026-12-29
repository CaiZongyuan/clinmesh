import { readdir, readFile as readTextFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  diseasePackCatalogListSchema,
  diseasePackRuntimeBundleSchema,
  diseasePackToggleResponseSchema,
} from '@clinmesh/contracts/disease-pack'
import { prescriptionConflictReasonSchema } from '@clinmesh/contracts/his'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { excludedHisRoutes, getHisOperation, hisOperationErrorSchema, listHisOperations } from '@clinmesh/contracts/his-operations'
import { type Command, type Option } from 'commander'
import { createCliProgram } from '../src/cli.ts'
import { CliProblem, assertCliOperationPolicy } from '../src/operation-policy.ts'

it('管理员原件策略示例通过目录校验，患者上传和原件读取不进入 CLI', async () => {
  const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const example = skill.match(/`(\{"patientDocuments":\{[^`]+\}\})`/)?.[1]
  expect(example).toBeDefined()
  const update = getHisOperation('admin.deployment-policy.update')
  expect(update).toMatchObject({ skill: 'clinmesh-administrator', roles: ['administrator'], identities: ['human'], risk: 'high-risk-write' })
  expect(update.input.parse(JSON.parse(example!))).toEqual({ patientDocuments: {
    fileBytes: 8388608, sessionBytes: 33554432, retentionDays: 30,
  } })
  expect(listHisOperations().map(operation => operation.id)).not.toContain('clinical.document.upload')
  expect(listHisOperations().map(operation => operation.id)).not.toContain('evidence.document.original')
})

it('keeps ambient dictation out of the assistant and bound to the treating doctor', async () => {
  const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  expect(skill).toContain('`voice ambient-scribe`')
  expect(skill).toContain('助手不得调用、代点')
  for (const action of ['read','start','pause','resume','decline','withdraw-decline','end','exam-lane.toggle','speaker']) {
    expect(getHisOperation(`voice.ambient-scribe.${action}`)).toMatchObject({
      cliPath: ['voice','ambient-scribe',action], identities: ['human'], roles: ['outpatient-doctor'], ownerModule: 'voice', skill: 'clinmesh-doctor',
    })
  }
})

it('检验行示例和提案目录按检验目录项限定指征', async () => {
  const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const example = skill.match(/clinmesh clinical-changeset propose --input '(\{[^\n]*"investigationKind"[^\n]*\})'/)
  expect(example).not.toBeNull()
  const op = getHisOperation('clinical-changeset.propose')
  expect(op.summary).toContain('allowedIndicationCodes')
  expect(op.input.parse(JSON.parse(example![1]!))).toMatchObject({ proposals: [{ investigationKind: 'laboratory',
    entries: [{ operation: 'list-add', value: { rowId: 'r1', catalogItemId: 'catalog-demo', indicationCode: 'code-demo' } }],
  }] })
  expect(getHisOperation('clinical-changeset.adopt').summary).toContain('须传非空 draftIds')
})

it('门诊和住院按组采纳均要求已核对编号', async () => {
  const schema = getHisOperation('clinical-changeset.adopt').input
  for (const subjectKind of ['outpatient', 'inpatient']) {
    const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-' + (subjectKind === 'outpatient' ? 'doctor' : 'inpatient') + '/SKILL.md'), 'utf8')
    expect(skill).toContain('须传非空 draftIds')
    const section = { subjectKind, subjectId: 'case-1', expectedRev: 1, scope: 'section', groupId: 'group-1' }
    expect(schema.safeParse(section).success).toBe(false)
    expect(schema.safeParse({ ...section, draftIds: [] }).success).toBe(false)
    expect(schema.parse({ ...section, draftIds: ['draft-1'] })).toMatchObject({ draftIds: ['draft-1'] })
  }
})

it('checks ambientSource in the doctor proposal example and catalog', async () => {
  const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const example = skill.match(/clinmesh clinical-changeset propose --input '(\{[^\n]*"ambientSource"[^\n]*\})'/)
  expect(example).not.toBeNull()
  const propose = getHisOperation('clinical-changeset.propose')
  expect(propose.summary).toContain('ambientSource')
  expect(propose.input.parse(JSON.parse(example![1]!))).toMatchObject({ proposals: [{ entries: [{
    fieldPath: 'clinicalNote.physicalExamination', ambientSource: { seq: 0, startMs: 10, endMs: 200 },
  }] }] })
})

async function readFile(path: string, encoding: 'utf8') {
  return (await readTextFile(path, encoding)).replaceAll('\r\n', '\n')
}

it('W4-3a：医生与住院不详示例符合目录输入，矛盾答案被拒绝', async () => {
  for (const [skillName, marker, operationId] of [
    ['clinmesh-doctor', '`bedside-questionnaire.json` 不详合成示例', 'doctor.case.bedside-questionnaire.record'],
    ['clinmesh-inpatient', '`inpatient-bedside-questionnaire.json` 不详合成示例', 'inpatient.bedside-questionnaire.record'],
  ] as const) {
    const skill = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    const example: unknown = JSON.parse(skill.slice(skill.indexOf(marker)).match(/```json\n([^]*?)\n```/)![1]!)
    const operation = getHisOperation(operationId)
    expect(operation.input.safeParse(example).success).toBe(true)
    expect(operation.summary).toContain('unknown')
    const invalid = { ...(typeof example === 'object' && example !== null ? example : {}), answers: [{ code: 'smoking-status', presence: 'unknown', booleanValue: false }] }
    expect(operation.input.safeParse(invalid).success).toBe(false)
    expect(skill).toContain('unknownCount')
    expect(skill).toContain('明确答案须匹配旧风险概念的类型、枚举与数值范围')
    expect(skill).toContain('整次写入不改变原事实')
    expect(operation.summary).toContain('INVALID_INPUT')
  }
  for (const operationId of ['encounter.risk-assessment.record', 'inpatient.risk-assessment.record'] as const) {
    expect(getHisOperation(operationId).summary).toContain('questionnaireAnswers')
    expect(getHisOperation(operationId).summary).toContain('INVALID_INPUT')
  }
})

it('W5-2b2：动作上下文示例与受控目录和历史恢复合同一致', async () => {
  const inpatient = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const doctor = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const example = JSON.parse(inpatient.match(/`inpatient-action-prompts\.json`[^]*?```json\n([^]*?)\n```/)![1]!) as Record<string, unknown>
  const operation = getHisOperation('inpatient.clinical-prompts.read')
  expect(operation.input.parse(example)).toEqual({ admissionId: 'synthetic-admission', timing: 'action', actionContext: { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' } })
  expect(operation.input.safeParse({ ...example, timing: 'pci-plan', actionContext: undefined }).success).toBe(false)
  expect(operation.input.safeParse({ ...example, actionContext: { actionId: 'arbitrary.write', contextKey: 'pci-plan' } }).success).toBe(false)
  for (const id of ['doctor.case.clinical-prompts.read', 'inpatient.clinical-prompts.read', 'doctor.case.clinical-prompts.dismiss', 'inpatient.clinical-prompts.dismiss']) {
    expect(getHisOperation(id).version).toBe(id.endsWith('.read') ? 3 : 2)
    expect(getHisOperation(id).summary).toContain('actionContext')
  }
  for (const [id, idKey] of [['doctor.case.clinical-prompts.dismiss', 'caseId'], ['inpatient.clinical-prompts.dismiss', 'admissionId']] as const) {
    const op = getHisOperation(id)
    expect(op.summary).toContain('recognition')
    expect(op.summary).toContain('INVALID_INPUT')
    expect(op.input.safeParse({ [idKey]: 'synthetic-subject', cardId: 'card-1', timing: 'encounter-open' }).success).toBe(true)
    expect(op.input.safeParse({ [idKey]: 'synthetic-subject', cardId: 'card-1', note: '太短', timing: 'encounter-open' }).success).toBe(false)
  }
  for (const text of [inpatient, doctor]) {
    expect(text).toContain('原幂等键恢复已有回执')
    expect(text).toContain('INVALID_INPUT')
    expect(text).toContain('contextKey')
    expect(text).toContain('非阻断 `recognition` 识别提示卡可省略')
  }
})

it('W5-2b1：医生和住院比较合同、Skill 与只读命令示例同步，且不承诺默认目标', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  for (const [skillName, prefix, subjectFlag] of [
    ['clinmesh-doctor', 'doctor case', '--case-id'],
    ['clinmesh-inpatient', 'inpatient', '--admission-id'],
  ]) {
    const skill = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    const lines = commandLines(skill)
    for (const [suffix, command] of [['disease-packs.read', 'disease-packs list'], ['clinical-prompts.read', 'clinical-prompts get']]) {
      const operation = getHisOperation(`${prefix!.replace(' ', '.')}.${suffix}`)
      const example = lines.find(line => line.startsWith(`clinmesh ${prefix} ${command} ${subjectFlag} `))!
      expect(inspectExample(program, example).operation?.id).toBe(operation.id)
      expect(operation).toMatchObject({ version: suffix === 'clinical-prompts.read' ? 3 : 2, mode: 'query', risk: 'read' })
      expect(operation.summary).toContain('comparison')
      expect(operation.summary).toContain('仅比较数值与变化，不推断目标或达标')
    }
    for (const field of ['comparisons', 'longitudinalComparison.operatorResult', 'baseline', 'latest', 'unit', 'delta', 'contentHash', 'basedOnFactVersions']) expect(skill).toContain(field)
    expect(skill).toContain('不覆盖医生签批目标')
  }
})

it('W5-3b：受信发布者 CLI 示例绑定只读目录与最小公开摘要', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const line = commandLines(skill).find(line => line === 'clinmesh admin disease-packs trusted-publishers list')
  expect(line).toBeDefined()
  const op = inspectExample(program, line!).operation!
  expect(op).toMatchObject({ id: 'admin.disease-packs.trusted-publishers.list', mode: 'query', risk: 'read', roles: ['administrator'], skill: 'clinmesh-administrator', ownerModule: 'clinical-evidence' })
  expect(op.input.parse({})).toEqual({})
  expect(op.output.parse({ publishers: [{ publisher: 'synthetic', keyId: 'rotation', algorithm: 'Ed25519', publicKeyFingerprint: 'a'.repeat(64) }] })).toBeDefined()
  expect(op.output.safeParse({ publishers: [{ publisher: 'synthetic', keyId: 'rotation', algorithm: 'Ed25519', publicKeyFingerprint: 'a'.repeat(64), publicKey: 'forbidden' }] }).success).toBe(false)
  expect(listHisOperations().filter(op => op.id.includes('trusted-publishers')).map(op => op.id)).toEqual([op.id])
  expect(skill).toContain('PACK_TRUST_CONFIG_INVALID')
  expect(skill).toContain('publicKeyFingerprint')
  expect(skill).toContain('部署方')
})

it('W3-15：三个退回操作的人类岗位、理由、版本与 Skill 示例一致，放弃保留原提交组', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  for (const [skillName, operationId, role, fileLabel, command] of [
    ['clinmesh-pharmacy', 'prescription.return', 'pharmacist', 'prescription-return.json', 'clinmesh prescription return'],
    ['clinmesh-inpatient', 'inpatient.order.return', 'ward-nurse', 'order-return.json', 'clinmesh inpatient return-order'],
    ['clinmesh-inpatient', 'inpatient.dispense.return', 'pharmacist', 'dispense-return.json', 'clinmesh inpatient return-dispense'],
  ] as const) {
    const skill = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    const line = commandLines(skill).find(item => item.startsWith(`${command} `))
    expect(line, operationId).toBeDefined()
    const operation = getHisOperation(operationId)
    expect(inspectExample(program, line!).operation?.id).toBe(operationId)
    expect(operation).toMatchObject({ identities: ['human'], roles: [role], risk: 'write', mode: 'command', ownerModule: 'pharmacy' })
    const start = skill.indexOf(`\`${fileLabel}\``)
    const example = skill.slice(start).match(/```json\n([^]*?)\n```/)
    expect(example, fileLabel).not.toBeNull()
    const input: unknown = JSON.parse(example![1]!)
    expect(operation.input.safeParse(input).success).toBe(true)
    expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operationId], grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
  }
  const doctor = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  expect(doctor).toContain('return_resolution')
  expect(doctor).toContain('在替代组实际提交的同一事务内记录 `return_resolution=resubmitted` 与新组引用')
  expect(doctor).toContain('冻结、排队、失败和结果不明均不解除原退回，恢复确认提交后再关联')
  expect(doctor).toContain('接手时复制 `returnSource`')
  expect(doctor).toContain('returnHistory')
  expect(getHisOperation('clinical-changeset.read').summary).toContain('returnHistory')
  expect(getHisOperation('clinical-changeset.recover').summary).toContain('仅允许按原回执 confirmed-applied')
  const edit = getHisOperation('clinical-changeset.edit')
  expect(edit.summary).toContain('returnSource')
  const replacement = doctor.match(/`changeset-return-edit\.json`[^]*?```json\n([^]*?)\n```/)
  expect(replacement).not.toBeNull()
  expect(edit.input.parse(JSON.parse(replacement![1]!))).toMatchObject({ edits: [
    { returnSource: { changesetId: 'cs-1', groupId: 'lab-1', downstreamStatusSeq: 2 } }] })
  expect(getHisOperation('clinical-changeset.sign').summary).toContain('替代组实际提交的同一事务内')
  expect(getHisOperation('clinical-changeset.recover').summary).toContain('仅在最终承接组实际提交时解决原下游退回')
  const example = doctor.match(/`changeset-abandon-return\.json`[^]*?```json\n([^]*?)\n```/)
  expect(example).not.toBeNull()
  expect(getHisOperation('clinical-changeset.recover').input.parse(JSON.parse(example![1]!))).toMatchObject({ action: 'discard', expectedGroupStatus: 'committed' })
})

it('W5-3c：正式安装、版本查询、原回执恢复与管理员 Skill 示例同步', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const lines = commandLines(skill)
  const install = getHisOperation('admin.disease-packs.install')
  expect(install).toMatchObject({ version: 2, identities: ['human'], mode: 'command', risk: 'high-risk-write', roles: ['administrator'], ownerModule: 'clinical-evidence', worlds: ['sandbox', 'live'], skill: 'clinmesh-administrator' })
  const example = lines.find(line => line.startsWith('clinmesh admin disease-packs install '))!
  expect(inspectExample(program, example).operation?.id).toBe(install.id)
  expect(example).toContain('--yes')
  expect(example).toContain('--idempotency-key')
  const input: unknown = JSON.parse(skill.match(/`pack-install\.json`[^]*?```json\n([^]*?)\n```/)![1]!)
  expect(install.input.parse(input)).toEqual({ archiveBase64: 'H4sIAAAAAAAA/w==' })
  expect(install.input.safeParse({ archiveBase64: 'YQ==', trustLevel: 'builtin' }).success).toBe(false)
  const query = getHisOperation('admin.disease-packs.versions.list')
  expect(query).toMatchObject({ version: 3, mode: 'query', risk: 'read', roles: ['administrator'] })
  expect(query.summary).toContain('enablements')
  expect(query.summary).toContain('missingOptionalDependencies')
  expect(install.summary).toContain('missingOptionalDependencies')
  expect(skill).toContain('compatibility.missingOptionalDependencies')
  expect(inspectExample(program, lines.find(line => line === 'clinmesh admin disease-packs versions list')!).operation?.id).toBe(query.id)
  expect(lines).toContain('clinmesh command receipt get --operation-id admin.disease-packs.install --idempotency-key <install-key>')
  expect(install.summary).toContain('原管理员岗位跨 Epoch 恢复')
  expect(skill).toContain('使用原操作者和原管理员岗位')
  expect(getHisOperation('admin.disease-packs.exam.run').summary).toContain('已安装但尚未启用')
  expect(skill).toContain('已安装但尚未启用的精确版本')
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [install.id], grantPurpose: 'evaluation', operation: install, worldMode: 'sandbox' })).toThrow(CliProblem)
  for (const code of ['PACK_ARCHIVE_REJECTED', 'PACK_SIGNATURE_INVALID', 'PACK_PUBLISHER_UNTRUSTED', 'PACK_INCOMPATIBLE', 'PACK_EXAM_FAILED', 'PACK_VERSION_CONTENT_CONFLICT', 'PACK_OPERATOR_VERSION_CONFLICT']) expect(skill).toContain(code)
})

it('W5-3e：显式开发重载 Skill 示例保持窄输入、人类专属与独立启用', async () => {
  const document = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const skill = document.split(/^## sandbox 开发目录显式重载$/m)[1]?.split(/^## /m)[0] ?? ''
  expect(skill).not.toBe('')
  const lines = commandLines(skill)
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const operation = getHisOperation('admin.disease-packs.dev-reload')
  expect(operation).toMatchObject({ version: 1, identities: ['human'], mode: 'command', risk: 'high-risk-write', roles: ['administrator'], ownerModule: 'clinical-evidence', worlds: ['sandbox'], skill: 'clinmesh-administrator' })
  const line = lines.find(line => line.startsWith('clinmesh admin disease-packs dev-reload '))!
  expect(line).toBeDefined()
  expect(inspectExample(program, line).operation?.id).toBe(operation.id)
  expect(line).toContain('--yes')
  expect(line).toContain('--idempotency-key')
  const example: unknown = JSON.parse(skill.match(/`pack-dev-reload\.json`[^]*?```json\n([^]*?)\n```/)![1]!)
  expect(operation.input.parse(example)).toEqual({ directoryKey: 'candidate' })
  expect(operation.input.safeParse({ directoryKey: 'candidate', path: '/tmp/arbitrary' }).success).toBe(false)
  expect(lines).toContain('clinmesh command receipt get --operation-id admin.disease-packs.dev-reload --idempotency-key <reload-key>')
  expect(lines.some(line => line.startsWith('clinmesh admin disease-packs enable '))).toBe(true)
  expect(lines.some(line => line.startsWith('clinmesh admin disease-packs versions list'))).toBe(true)
  expect(lines.map(example => inspectExample(program, example).operation?.id)).toEqual([
    operation.id,
    'command.receipt.get',
    'admin.disease-packs.versions.list',
    'admin.disease-packs.enable',
    'admin.disease-packs.versions.list',
  ])
  expect(skill).toContain('PACK_DEV_RELOAD_NOT_ALLOWED')
  expect(skill).toContain('CLINMESH_DISEASE_PACK_DEV_DIRECTORIES')
  for (const text of [skill, operation.summary]) {
    expect(text).toContain('绝对路径或 `..` 导致启动配置校验失败')
    expect(text).toContain('未知键返回 400 PACK_DIR_NOT_ALLOWED，链接逃逸返回 422 PACK_ARCHIVE_REJECTED')
  }
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operation.id], grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
})

it('W5-4b：长期入组 CLI 示例、封闭依据、医生本人边界及恢复合同同步', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const lines = commandLines(skill)
  const read = getHisOperation('doctor.patient.disease-pack-binding.read')
  const confirm = getHisOperation('doctor.patient.disease-pack-binding.confirm')
  expect(read).toMatchObject({ mode: 'query', risk: 'read', roles: ['outpatient-doctor', 'inpatient-doctor'], identities: ['agent', 'human'], ownerModule: 'clinical-evidence', handlerOwner: 'ClinicalEvidenceService' })
  expect(confirm).toMatchObject({ mode: 'command', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], ownerModule: 'clinical-evidence', skill: 'clinmesh-doctor' })
  expect(inspectExample(program, lines.find(line => line.startsWith('clinmesh doctor patient disease-pack-binding get '))!).operation?.id).toBe(read.id)
  expect(inspectExample(program, lines.find(line => line.startsWith('clinmesh doctor patient disease-pack-binding confirm '))!).operation?.id).toBe(confirm.id)
  const example: unknown = JSON.parse(skill.match(/`patient-pack-confirm\.json`[^]*?```json\n([^]*?)\n```/)![1]!)
  expect(confirm.input.safeParse(example).success).toBe(true)
  for (const key of ['packVersion', 'subjectId', 'trustLevel', 'departmentCode', 'status']) expect(confirm.input.safeParse({ ...(typeof example === 'object' && example !== null ? example : {}), [key]: 'forbidden' }).success).toBe(false)
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [confirm.id], grantPurpose: 'evaluation', operation: confirm, worldMode: 'sandbox' })).toThrow(CliProblem)
  for (const text of ['PACK_BINDING_REV_CONFLICT', 'PACK_BINDING_EVIDENCE_INVALID', 'PACK_BINDING_SUBJECT_MISMATCH', 'PACK_BINDING_IMPACT_CHANGED', 'PACK_BINDING_IMPACT_UNAVAILABLE', '原医生岗位', '跨 Epoch', '患者可读不等于责任主体可写']) expect(skill).toContain(text)
  expect(confirm.summary).toContain('factId 最长 512 字符')
  expect(skill).toContain('factId 最长 512 字符')
  const basis = { kind: 'clinical-fact', sourceReference: 'Condition/synthetic', sourceVersion: '1' }
  const input = typeof example === 'object' && example !== null ? example : {}
  expect(confirm.input.safeParse({ ...input, evidence: [{ ...basis, factId: 'a'.repeat(512) }] }).success).toBe(true)
  expect(confirm.input.safeParse({ ...input, evidence: [{ ...basis, factId: 'a'.repeat(513) }] }).success).toBe(false)
  const exit = getHisOperation('doctor.patient.disease-pack-binding.exit')
  const impact = getHisOperation('doctor.patient.disease-pack-binding.exit-impact.read')
  for (const operation of [impact, exit]) expect(inspectExample(program, lines.find(line => line.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))!).operation?.id).toBe(operation.id)
  expect(exit).toMatchObject({ identities: ['human'], risk: 'high-risk-write' })
  expect(exit.input.safeParse(JSON.parse(skill.match(/`patient-pack-exit\.json`[^]*?```json\n([^]*?)\n```/)![1]!)).success).toBe(true)
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [exit.id], grantPurpose: 'evaluation', operation: exit, worldMode: 'sandbox' })).toThrow(CliProblem)
  expect(lines).toContain('clinmesh command receipt get --operation-id doctor.patient.disease-pack-binding.exit --idempotency-key <exit-key>')
  expect(lines).toContain('clinmesh command receipt get --operation-id doctor.patient.disease-pack-binding.confirm --idempotency-key <confirm-key>')
  const subject = getHisOperation('doctor.patient.disease-pack-binding.subject.read')
  expect(inspectExample(program, lines.find(line => line.startsWith('clinmesh doctor patient disease-pack-binding subject get '))!).operation?.id).toBe(subject.id)
  const legacyEvidence: unknown = JSON.parse(skill.match(/`legacy-subject`[^]*?```json\n([^]*?)\n```/)?.[1] ?? 'null')
  const key = { patientId: 'synthetic-patient', subjectKind: 'outpatient', subjectId: 'synthetic-case' }
  const legacy = { ...key, bindingKind: 'subject', bindingId: 'legacy-case', packId: 'coronary-cad', packVersion: '2026-12-11.r1',
    status: 'disabled', sourceKind: 'legacy-subject', decisionChoices: {}, evidence: [legacyEvidence], revision: 1,
    createdByActorId: 'doctor', updatedByActorId: 'doctor', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  expect(subject.output.safeParse({ ...key, items: [legacy] }).success).toBe(true)
  expect(subject.output.safeParse({ ...key, items: [{ ...legacy, sourceKind: 'clinician-confirm' }] }).success).toBe(false)
  expect(skill).toContain('不代表患者长期退出')
  const writes = [getHisOperation('doctor.patient.disease-pack-binding.adopt'), getHisOperation('doctor.patient.disease-pack-binding.disable')]
  const payload: unknown = JSON.parse(skill.match(/`subject-pack\.json`[^]*?```json\n([^]*?)\n```/)![1]!)
  for (const op of writes) {
    expect(inspectExample(program, lines.find(line => line.startsWith(`clinmesh ${op.cliPath.join(' ')} `))!).operation?.id).toBe(op.id)
    expect(op.input.safeParse(payload).success).toBe(true)
    expect(op).toMatchObject({ identities: ['human'], risk: 'high-risk-write', ownerModule: 'clinical-evidence' })
    expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [op.id], grantPurpose: 'evaluation', operation: op, worldMode: 'sandbox' })).toThrow(CliProblem)
  }
  expect(listHisOperations().filter(op => op.id.startsWith('doctor.patient.disease-pack-binding.')).map(op => op.id).sort()).toEqual([confirm, read, subject, impact, exit, ...writes].map(op => op.id).sort())
})

const expectedSkills = [
  'clinmesh-administrator',
  'clinmesh-billing',
  'clinmesh-doctor',
  'clinmesh-fhir',
  'clinmesh-followup',
  'clinmesh-inpatient',
  'clinmesh-pharmacy',
  'clinmesh-registration',
  'clinmesh-shared',
  'clinmesh-triage',
]

it('责任医生外院资料示例绑定人类专属目录，归档必须提供确切版本', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  expect(skill.includes('复用列表查询时传入的 `caseId`')).toBe(true)
  const finding = skill.match(/`(\{"caseId":"case-962"[^`]+\})`/)?.[1]
  expect(finding).toBeDefined()
  const review = getHisOperation('evidence.document.review')
  const action = JSON.parse(finding!)
  for (const decision of ['verify', 'adopt', 'verify-and-adopt', 'ignore', 'request-supplement']) {
    expect(review.input.parse({ ...action, decision })).toMatchObject({ metric: 'external-report-finding', decision })
  }
  expect(review.input.safeParse({ ...action, finding: '不能自报原件所见' }).success).toBe(false)
  const query = { caseId: 'case-961' }
  const list = getHisOperation('evidence.document.list')
  expect(list.input.parse(query)).toEqual(query)
  const response = externalDocumentsSchema.parse(list.output.parse({ documents: [{
    documentId: crypto.randomUUID(), version: 1, source: 'patient-upload', mediaType: 'application/pdf',
    uploadedAt: new Date().toISOString(), size: 1024, available: true, supplements: null,
  }] }))
  const { documentId, version } = response.documents[0]!
  const archive = getHisOperation('evidence.document.archive')
  const input = archive.input.parse({ ...query, documentId, version })
  expect(archive.http.encodeBody?.(input)).toEqual({ input: { documentId, version } })
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  for (const id of ['evidence.document.list', 'evidence.document.archive', 'evidence.document.review'] as const) {
    const operation = getHisOperation(id)
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))
    expect(line).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
    expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [id], grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
    if (id !== 'evidence.document.list') {
      expect(line).toContain('--yes')
      expect(operation.input.safeParse({ caseId: 'case', documentId: crypto.randomUUID() }).success).toBe(false)
    }
  }
})

it('挂号 Skill 的一次性入口仅人类可签发，不允许指定患者或自报核对结果', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-registration/SKILL.md'), 'utf8')
  const operation = getHisOperation('identity.patient-channel.entry.issue')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))
  expect(line).toContain('--yes')
  expect(inspectExample(program, line!).operation?.id).toBe(operation.id)
  const input = { scopeKind: 'previsit', scopeId: 'registration-id' }
  expect(operation.input.parse(input)).toEqual(input)
  expect(operation.input.safeParse({ ...input, patientId: 'other', verified: true }).success).toBe(false)
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operation.id],
    grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
})

it('管理员排班 Skill 示例绑定真实目录、窗口输入、撤销原因和人类专属策略', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const lines = commandLines(skill)
  for (const [action, mode, risk] of [
    ['list', 'query', 'read'], ['set', 'command', 'write'], ['revoke', 'command', 'write'],
  ] as const) {
    const operation = getHisOperation(`admin.duty-roster.${action}`)
    const line = lines.find(item => item.startsWith(`clinmesh admin duty-roster ${action} `))
    expect(line, action).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(operation.id)
    expect(operation).toMatchObject({ ownerModule: 'identity', skill: 'clinmesh-administrator',
      mode, risk, identities: ['human'], roles: ['administrator'], worlds: ['sandbox', 'live'] })
    expect(operation.requirements.idempotency).toBe(action === 'list' ? 'none' : 'required')
    expect(line).not.toContain('--yes')
    const command = operation.cliPath.reduce((parent, name) => parent.commands.find(child => child.name() === name)!, program)
    expect(command.options.some(option => option.long === '--yes'), action).toBe(false)
    expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operation.id],
      grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
    if (action !== 'list') {
      expect(lines.some(item => item.startsWith(`clinmesh command receipt get --operation-id ${operation.id} `))).toBe(true)
    }
  }
  const example = skill.match(/`duty-roster-set\.json`[^]*?```json\n([^]*?)\n```/)
  expect(example).not.toBeNull()
  const input = JSON.parse(example![1]!)
  expect(getHisOperation('admin.duty-roster.set').input.parse(input)).toMatchObject({ dutyKind: 'on-duty',
    startsAt: '2026-08-25T00:00:00.000Z', endsAt: '2026-08-26T00:00:00.000Z' })
  for (const code of ['DUTY_ROSTER_WINDOW_INVALID', 'DUTY_ROSTER_TARGET_INVALID', 'DUTY_ROSTER_ENTRY_NOT_FOUND']) expect(skill).toContain(code)
})

it('诊断清空示例绑定当前版本和幂等键，仅丢弃未确认草稿', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const line = commandLines(skill).find(line => line.includes('@diagnosis-discard.json'))!
  const operation = inspectExample(program, line).operation!
  expect(operation.id).toBe('encounter.diagnosis.draft.set')
  expect(operation.version).toBe(2)
  expect(operation.summary).toContain('empty entries discard only the unconfirmed draft')
  const diagnosis = skill.match(/`diagnosis\.json`[^]*?```json\n([^]*?)\n```/)!
  expect(operation.input.parse(JSON.parse(diagnosis[1]!))).toMatchObject({
    entries: [{ role: 'primary', verificationStatus: 'provisional', evidence: [{ kind: 'report', reportId: 'synthetic-report', version: '2' }] }],
  })
  const example = skill.match(/`diagnosis-discard\.json`[^]*?```json\n([^]*?)\n```/)!
  const input = JSON.parse(example[1]!)
  expect(operation.input.parse(input)).toEqual({ encounterId: 'synthetic-encounter', encounterVersion: '3', expectedDraftVersion: 2, entries: [] })
  expect(operation.input.safeParse({ ...input, expectedDraftVersion: undefined }).success).toBe(false)
  expect(skill).toContain('read its Command receipt')
})

it('报告选型草稿保存示例使用窄操作、草稿版本与同意图回执恢复', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const line = commandLines(skill).find(line => line.startsWith('clinmesh inpatient save-pci-selection '))
  expect(line).toBeDefined()
  const operation = inspectExample(program, line!).operation!
  expect(operation.id).toBe('inpatient.pci-selection.save')
  expect(operation.mode).toBe('draft')
  expect(operation.roles).toEqual(['inpatient-doctor'])
  expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  const example = skill.match(/`pci-selection-draft\.json`[^]*?```json\n([^]*?)\n```/)!
  expect(example).not.toBeNull()
  const input = JSON.parse(example[1]!)
  expect(operation.input.safeParse(input).success).toBe(true)
  expect(operation.input.safeParse({ ...input, expectedDraftVersion: undefined }).success).toBe(false)
  expect(skill).toContain('--operation-id inpatient.pci-selection.save')
})

it('单次耗材预计示例绑定工作稿修订、当前依据与整批预留确认', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const operations = [
    ['material-estimates', 'inpatient.material-estimate.read', null],
    ['request-material-estimate', 'inpatient.material-estimate.request', 'material-estimate-request.json'],
    ['cancel-material-estimate', 'inpatient.material-estimate.cancel', 'material-estimate-cancel.json'],
    ['save-material-estimate', 'inpatient.material-estimate.save', 'material-estimate-draft.json'],
    ['confirm-material-estimate', 'inpatient.material-estimate.confirm', 'material-estimate-confirm.json'],
    ['replace-material-reservations', 'inpatient.drg.reservation.replace-batch', 'material-reservations.json'],
  ] as const
  for (const [path, id, filename] of operations) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
    if (!filename) continue
    const example = skill.match(new RegExp('`' + filename.replaceAll('.', '\\.') + '`[^]*?```json\\n([^]*?)\\n```'))
    expect(example, filename).not.toBeNull()
    const operation = getHisOperation(id)
    const input = JSON.parse(example![1]!)
    expect(operation.input.safeParse(input).success, filename).toBe(true)
    if (id === 'inpatient.material-estimate.save') expect(operation.version).toBe(3)
    if (id === 'inpatient.material-estimate.confirm' || id === 'inpatient.drg.reservation.replace-batch') {
      expect(operation.version).toBe(id === 'inpatient.material-estimate.confirm' ? 5 : 3)
      expect(input.expectedReservationFingerprint).toMatch(/^[a-f0-9]{64}$/)
      expect(operation.input.safeParse({ ...input, expectedReservationFingerprint: undefined }).success).toBe(false)
      expect(operation.input.safeParse({ ...input, replace: [] }).success).toBe(false)
    }
    expect(operation.roles).toEqual(['inpatient-doctor'])
    expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
    expect(skill).toContain(`--operation-id ${id}`)
  }
  const draft = skill.match(/`material-estimate-draft\.json`[^]*?```json\n([^]*?)\n```/)!
  const saved = JSON.parse(draft[1]!)
  expect(getHisOperation('inpatient.material-estimate.save').input.safeParse({ ...saved, expectedDraftRevision: undefined }).success).toBe(false)
  expect(getHisOperation('inpatient.material-estimate.save').input.safeParse({ ...saved, expectedBasisFingerprint: undefined }).success).toBe(false)
  expect(getHisOperation('inpatient.material-estimate.read').version).toBe(6)
  expect(getHisOperation('inpatient.drg.review.read').version).toBe(2)
  expect(skill).toContain('planBasis')
  expect(skill).toContain('planBases')
  expect(skill).toContain('unverifiable')
  expect(skill).toContain('conflict')
})

it('DRG示例绑定预览指纹，写入结果保留可恢复的Command回执', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id] of [
    ['drg-pregroup', 'inpatient.drg.pregroup'], ['drg-simulate', 'inpatient.drg.simulate'],
    ['drg-reserve-material', 'inpatient.drg.reservation.create'], ['drg-release-reservation', 'inpatient.drg.reservation.release'],
    ['drg-payer-review-preview', 'inpatient.drg.payer.review.preview'], ['drg-payer-review', 'inpatient.drg.payer.review'],
  ]) {
    expect(inspectExample(program, commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!).operation?.id).toBe(id)
  }
  const examples = [...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  const reviewed = examples.find(input => input.encounterVersion && input.expectedFingerprint)
  const payer = getHisOperation('inpatient.drg.payer.review')
  expect(payer.input.safeParse(reviewed).success).toBe(true)
  expect(payer.input.safeParse({ ...reviewed, expectedFingerprint: undefined }).success).toBe(false)
  const releaseExample = examples.find(input => input.reservationId && input.expectedReservationVersion)
  const release = getHisOperation('inpatient.drg.reservation.release')
  expect(release.version).toBe(7)
  for (const failure of ['RESERVATION_REMAINDER_CHANGED', 'RESERVATION_NOT_RELEASABLE', 'INPATIENT_RESERVATION_NOT_FOUND']) {
    expect(release.summary).toContain(failure)
    expect(skill).toContain(failure)
  }
  expect(release.input.parse(releaseExample)).toMatchObject({ expectedReservationVersion: 1 })
  expect(release.input.safeParse({ ...releaseExample, expectedReservationVersion: undefined }).success).toBe(true)
  expect(release.input.safeParse({ ...releaseExample, expectedReservationVersion: 0 }).success).toBe(false)
  for (const [id, data] of [
    ['inpatient.drg.reservation.create', { admissionId: 'synthetic-admission', encounterVersion: '2', reservations: [] }],
    ['inpatient.drg.reservation.release', { admissionId: 'synthetic-admission', encounterVersion: '2', reservations: [] }],
    ['inpatient.drg.payer.review', { admissionId: 'synthetic-admission', reviews: [] }],
  ] as const) {
    const operation = getHisOperation(id)
    expect(operation.output.safeParse({ auditId: 'synthetic-audit', requestId: 'synthetic-request', effects: [], warnings: [], data }).success).toBe(true)
    expect(operation.output.safeParse(data).success).toBe(false)
  }
  expect(skill).toContain('INPATIENT_DRG_EVALUATION_STALE')
  expect(skill).toContain('INPATIENT_DRG_PAYER_PREVIEW_STALE')
  expect(skill).toContain('caseSummary')
  expect(skill).toContain('paymentEstimate')
  expect(skill).toContain('estimateDifferenceFen')
  expect(skill).toContain('primarySurgeryRequestId')
  expect(skill).toContain('INPATIENT_DRG_PLAN_CONFLICT')
  expect(getHisOperation('inpatient.drg.simulate').input.parse({ admissionId: 'synthetic-admission',
    draft: { primarySurgeryRequestId: 'synthetic-plan' } })).toMatchObject({ draft: { primarySurgeryRequestId: 'synthetic-plan' } })
  expect(getHisOperation('inpatient.drg.simulate').version).toBe(7)
  expect(getHisOperation('inpatient.drg.pregroup').version).toBe(4)
  expect(getHisOperation('inpatient.drg.payer.review.preview').version).toBe(2)
  expect(payer.version).toBe(4)
  expect(getHisOperation('inpatient.drg.payer.reviews').version).toBe(2)
  // 耗材预留四条操作归属 billing，路径迁至 /material-reservations，关闭可选 drg-cn 后仍可用。
  for (const [id, path] of [
    ['inpatient.drg.reservation.read', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
    ['inpatient.drg.reservation.create', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
    ['inpatient.drg.reservation.replace-batch', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/replace-batch'],
    ['inpatient.drg.reservation.release', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/:reservationId/release'],
  ] as const) {
    const reservationOp = getHisOperation(id)
    expect(reservationOp.ownerModule, id).toBe('billing')
    expect(reservationOp.http.path, id).toBe(path)
  }
  expect(skill).toContain('/material-reservations')
  expect(skill).toContain('关闭可选 `drg-cn` 模块后仍正常可用')
})

it('术中逐笔示例绑定同一手术、预留版本与不可改写的更正来源', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id] of [['start-surgery', 'inpatient.surgery.start'], ['record-surgery-material', 'inpatient.surgery.record-material'],
    ['record-surgery-medication', 'inpatient.surgery.record-medication'],
    ['supplement-surgery-material', 'inpatient.surgery.supplement-material'], ['correct-surgery-material', 'inpatient.surgery.correct-material'], ['preview-surgery-completion', 'inpatient.surgery.preview-completion'], ['complete-surgery', 'inpatient.surgery.complete']]) {
    expect(inspectExample(program, commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!).operation?.id).toBe(id)
  }
  const common = { admissionId: 'synthetic-admission', requestId: 'synthetic-request', expectedRequestVersion: 4, executionId: 'synthetic-execution', note: '合成逐笔确认' }
  const { note: _omittedNote, ...routineCommon } = common
  const start = getHisOperation('inpatient.surgery.start')
  expect(start.version).toBe(5)
  expect(start.input.safeParse({ admissionId: 'synthetic-admission', requestId: 'synthetic-request', expectedRequestVersion: 3, procedureId: 'hospital-surgery-5', catalogVersion: 1 }).success).toBe(true)
  const record = getHisOperation('inpatient.surgery.record-material')
  expect(record.version).toBe(5)
  expect(record.input.safeParse({ ...common, material: { materialId: 'synthetic-material', catalogVersion: 1, quantity: 1, reservationId: 'synthetic-reservation' } }).success).toBe(false)
  expect(record.input.safeParse({ ...routineCommon, material: { materialId: 'synthetic-material', catalogVersion: 1, quantity: 1, reservationId: 'synthetic-reservation', expectedReservationVersion: 2 } }).success).toBe(true)
  expect(getHisOperation('inpatient.surgery.correct-material').input.safeParse({ ...routineCommon, materialUseId: 'synthetic-use' }).success).toBe(false)
  expect(getHisOperation('inpatient.surgery.correct-material').input.safeParse({ ...common, materialUseId: 'synthetic-use', amountFen: 1 }).success).toBe(false)
  expect(skill).toContain('materialHistory')
  expect(skill).toContain('remainingQuantity')
  expect(skill).toContain('releaseReason')
  expect(skill).toContain('INPATIENT_SURGERY_NOTE_REQUIRED')
  const examples = [...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  const supplement = getHisOperation('inpatient.surgery.supplement-material')
  const addendum = examples.find(item => item.expectedCharge)
  expect(supplement.input.safeParse(addendum).success).toBe(true)
  expect(supplement.input.safeParse({ ...addendum, note: undefined }).success).toBe(false)
  expect(supplement.input.safeParse({ ...addendum, expectedCharge: undefined }).success).toBe(false)
  expect(supplement.input.safeParse({ ...addendum, amountFen: 1 }).success).toBe(false)
  expect(supplement.roles).toEqual(['inpatient-doctor'])
  expect(supplement.requirements).toMatchObject({ expectedVersions: true, idempotency: 'required' })
  const recordMedication = getHisOperation('inpatient.surgery.record-medication')
  expect(recordMedication.version).toBe(3)
  const medicationExample = skill.match(/`surgery-medication\.json`[^]*?```json\n([^]*?)\n```/)
  expect(medicationExample).not.toBeNull()
  expect(recordMedication.input.safeParse(JSON.parse(medicationExample![1]!)).success).toBe(true)
  expect(skill).toContain('--operation-id inpatient.surgery.record-medication')
  const review = examples.find(item => item.finalMaterials)
  const preview = getHisOperation('inpatient.surgery.preview-completion')
  expect(preview.version).toBe(5)
  expect(preview.input.safeParse(review).success).toBe(true)
  expect(preview.input.safeParse({ ...review, note: undefined }).success).toBe(true)
  expect(preview).toMatchObject({ http: { method: 'POST' }, mode: 'query', risk: 'read', requirements: { idempotency: 'none' } })
  expect(preview.summary).toContain('POST 只读查询')
  expect(skill).toContain('不产生 Command receipt')
  expect(skill).toContain('重新执行同份预览')
  expect(() => inspectExample(program,
    'clinmesh command receipt get --operation-id inpatient.surgery.preview-completion --idempotency-key example-key',
  )).toThrow('Operation does not create a Command receipt: inpatient.surgery.preview-completion')
  const complete = getHisOperation('inpatient.surgery.complete')
  expect(complete.version).toBe(7)
  expect(complete.input.parse(routineCommon)).toEqual(routineCommon)
  expect(complete.input.parse(common)).toEqual(common)
  const reconciliation = { finalMaterials: review.finalMaterials, releaseReservations: [], expectedFingerprint: 'a'.repeat(64) }
  expect(complete.input.safeParse({ ...routineCommon, reconciliation }).success).toBe(true)
  expect(complete.input.safeParse({ ...common, reconciliation: { ...reconciliation, amountFen: 1 } }).success).toBe(false)
  expect(complete.input.safeParse({ ...common, reconciliation: { ...reconciliation, expectedFingerprint: undefined } }).success).toBe(false)
  expect(skill).toContain('INPATIENT_SURGERY_REVIEW_CONFLICT')
})

it('按需分组解释示例绑定当前依据和版本，核对读取不需要跟进任务', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id] of [['drg-record-checks', 'inpatient.drg.record-checks.read'],
    ['drg-record-explanation', 'inpatient.drg.record-checks.explanation.read'], ['explain-drg-records', 'inpatient.drg.record-checks.explain']]) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
  }
  const example = skill.match(/`drg-record-explain\.json`[^]*?```json\n([^]*?)\n```/)
  expect(example).not.toBeNull()
  const input = JSON.parse(example![1]!), operation = getHisOperation('inpatient.drg.record-checks.explain')
  expect(operation.input.safeParse(input).success).toBe(true)
  expect(operation.input.safeParse({ ...input, expectedFingerprint: undefined }).success).toBe(false)
  expect(operation.input.safeParse({ ...input, expectedVersion: undefined }).success).toBe(false)
  expect(operation.input.safeParse({ ...input, prompt: '直接更改主操作' }).success).toBe(false)
  expect(operation.roles).toEqual(['inpatient-doctor'])
  expect(operation.requirements).toMatchObject({ expectedVersions: true, idempotency: 'required' })
  for (const code of ['INPATIENT_DRG_EXPLANATION_CONFLICT', 'INPATIENT_DRG_EXPLANATION_STALE', 'MODEL_OUTCOME_UNKNOWN']) expect(skill).toContain(code)
  const checks = getHisOperation('inpatient.drg.record-checks.read')
  expect(checks.summary).toContain('原冻结分组和支付参考')
  expect(checks.output.parse({ admissionId: 'synthetic-admission', encounterVersion: '2', fingerprint: 'a'.repeat(64),
    status: 'frozen', simulation: null, issues: [], sources: [], paymentStatus: 'grouping-incomplete',
    paymentMessage: '归档未形成冻结分组', missing: ['DRG_FROZEN_RESULT_MISSING'] })).toMatchObject({ frozenGrouping: null })
  for (const field of ['frozenGrouping', 'paymentEstimate', 'DRG_FROZEN_RESULT_MISSING']) expect(skill).toContain(field)
})

it('术后核查示例只处理对应岗位待办并保留版本、依据与回执', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id] of [['drg-review', 'inpatient.drg.review.read'], ['drg-review-todo', 'inpatient.drg.review.todo.act'], ['drg-review-handoff', 'inpatient.drg.review.handoff']]) {
    expect(inspectExample(program, commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!).operation?.id).toBe(id)
  }
  const todo = getHisOperation('inpatient.drg.review.todo.act')
  const examples = [...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  const example = examples.find(item => item.todoId)
  expect(todo.input.safeParse(example).success).toBe(true)
  expect(todo.input.safeParse({ ...example, status: 'resolved' }).success).toBe(false)
  expect(todo.input.safeParse({ ...example, expectedTodoVersion: undefined }).success).toBe(false)
  expect(todo.input.safeParse({ ...example, note: '' }).success).toBe(false)
  expect(todo.roles).toEqual(['inpatient-doctor', 'medical-records', 'cashier'])
  expect(getHisOperation('inpatient.drg.review.handoff').roles).not.toContain('cashier')
  expect(skill).toContain('INPATIENT_DRG_TODO_UNRESOLVED')
})

it('住院共享目录检索示例提供受控分页并保留真实来源', async () => {
  const operation = getHisOperation('inpatient.catalog.search')
  expect(operation.input.parse({ kind: 'medication', source: 'reference' })).toMatchObject({
    kind: 'medication', source: 'reference', page: 1, pageSize: 20,
  })
  expect(operation.input.safeParse({ kind: 'medication', source: 'reference', pageSize: 51 }).success).toBe(false)
  expect(operation.input.safeParse({ kind: 'medication', source: 'reference', sql: 'SELECT *' }).success).toBe(false)
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const line = commandLines(skill).find(line => line.startsWith('clinmesh inpatient catalog-search '))!
  expect(inspectExample(program, line).operation?.id).toBe(operation.id)
  expect(operation.roles).toEqual(['inpatient-doctor'])
})

it('PCI 资料准备示例限定当前场景及管理员并保留原幂等意图', async () => {
  const prepare = getHisOperation('inpatient.pci-data.prepare')
  expect(prepare.roles).toEqual(['administrator'])
  expect(prepare.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  expect(prepare.input.parse({ expectedEpoch: 'epoch-1' })).toEqual({ expectedEpoch: 'epoch-1' })
  expect(prepare.input.safeParse({ expectedEpoch: 'epoch-1', patientId: 'synthetic-patient' }).success).toBe(false)
  expect(getHisOperation('inpatient.pci-data.read').roles).toEqual(['administrator', 'inpatient-doctor'])
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [command, id] of [['pci-data', 'inpatient.pci-data.read'], ['prepare-pci-data', prepare.id]]) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${command}`))!
    expect(inspectExample(program, line).operation?.id).toBe(id)
  }
  expect(skill).toContain('INPATIENT_PCI_EPOCH_CONFLICT')
})

it('固定 PCI 来源与直接住院示例使用窄合同并各自恢复原回执', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const admin = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const registration = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-registration/SKILL.md'), 'utf8')
  const prepare = getHisOperation('admin.pci-case.prepare'), start = getHisOperation('registration.synthetic-case.start-inpatient')
  expect(prepare.summary).toContain('首次自动选用 Persona')
  expect(prepare.summary).toContain('PCI_SOURCE_PERSONA_RUNNING (409)')
  expect(admin).toContain('activeBriefRevision=1')
  expect(admin).toContain('PCI_SOURCE_PERSONA_RUNNING')
  expect(admin).toContain('PERSONA_JOB_SUPERSEDED')
  expect(prepare.input.safeParse({ expectedEpoch: 'epoch-1', bundle: {} }).success).toBe(false)
  expect(prepare.roles).toEqual(['administrator'])
  expect(start.roles).toEqual(['registrar'])
  expect(start.input.parse({ caseId: 'synthetic-case', activeBriefRevision: 1, expectedCaseRevision: 2, expectedEpoch: 'epoch-1', wardId: 'ward-general' })).toBeDefined()
  for (const [skill, prefix, id] of [[admin, 'clinmesh admin pci-case prepare ', prepare.id],
    [registration, 'clinmesh registration synthetic-case start-inpatient ', start.id]]) {
    expect(inspectExample(program, commandLines(skill!).find(line => line.startsWith(prefix!))!).operation?.id).toBe(id)
    expect(skill).toContain(`--operation-id ${id}`)
  }
  const publish = getHisOperation('admin.laboratory-services.publish')
  expect(publish.version).toBe(3)
  expect(publish.skill).toBe('clinmesh-administrator')
  expect(inspectExample(program, commandLines(admin).find(line => line.startsWith('clinmesh admin laboratory-services publish '))!).operation?.id).toBe(publish.id)
  expect(publish.input.safeParse({
    entries: [{ conceptId: 'wst-886:2026:2100404B', expectedVersion: 1, insuranceCoverage: { included: true, priorSelfPayBps: 1500 } }],
  }).success).toBe(true)
  expect(publish.input.safeParse({
    entries: [{ conceptId: 'wst-886:2026:2100404B', expectedVersion: 1, insuranceCoverage: { included: false, priorSelfPayBps: 1000 } }],
  }).success).toBe(false)
  for (const term of ['admin.laboratory-services.publish', 'insuranceCoverage', 'priorSelfPayBps']) expect(admin).toContain(term)

  const packRead = getHisOperation('admin.authored-case-pack.read')
  const packPrepare = getHisOperation('admin.authored-case-pack.prepare')
  expect(inspectExample(program, commandLines(admin).find(line => line === 'clinmesh admin authored-case-pack get')!).operation?.id).toBe(packRead.id)
  expect(inspectExample(program, commandLines(admin).find(line => line.startsWith('clinmesh admin authored-case-pack prepare '))!).operation?.id).toBe(packPrepare.id)
  for (const term of [
    '--operation-id admin.authored-case-pack.prepare',
    'AUTHORED_CASE_PACK_EPOCH_CONFLICT',
    'AUTHORED_CASE_PACK_PERSONA_RUNNING',
    'PERSONA_JOB_SUPERSEDED',
  ]) expect(admin).toContain(term)

  const inpatient = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  expect(inspectExample(program, commandLines(inpatient).find(line => line.startsWith('clinmesh inpatient angiography-reports '))!).operation?.id)
    .toBe('inpatient.angiography-reports.read')
})

it('住院退款示例及Catalog保留单笔一千万元上限', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const examples = [...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  const input = examples.find(value => value.sourceId && !value.adjustmentId)
  const operation = getHisOperation('inpatient.refund.preview')
  expect(operation.input.safeParse(input).success).toBe(true)
  expect(input.amountFen).toBe(1_000_000_000)
  expect(operation.input.safeParse({ ...input, amountFen: 1_000_000_001 }).success).toBe(false)
  const response = { auditId: 'synthetic-audit', requestId: 'synthetic-request', effects: [], warnings: [], data: {
    admissionId: 'synthetic-admission', previewId: 'synthetic-preview', commitToken: 'synthetic-token', sourceId: 'synthetic-payment',
    sourceKind: 'inpatient-deposit', amountFen: 1_000_000_000, expectedOutcome: 'success', expiresAt: '2026-10-23T08:00:00Z',
  } }
  expect(operation.output.safeParse(response).success).toBe(true)
  expect(operation.output.safeParse({ ...response, data: { ...response.data, amountFen: 1_000_000_001 } }).success).toBe(false)
  expect(operation.summary).toContain('单笔上限1000万元')
  expect(skill).toContain('大额须分多次退')
})

it('keeps later inpatient insurance compensation and reviewed replacement commands aligned', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const action of ['cancel', 'preview', 'confirm']) {
    const id = `inpatient.financial.insurance.${action}`
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient financial-insurance ${action} `))!
    const operation = getHisOperation(id)
    expect(inspectExample(program, line).operation?.id).toBe(id)
    expect(operation.roles).toEqual(['cashier'])
    expect(operation.commandOperation).toBe(id)
    expect(operation.skill).toBe('clinmesh-inpatient')
    expect(operation.previewToken).toBe(action === 'confirm' ? 'required' : 'none')
  }
  for (const term of ['INPATIENT_INSURANCE_PREVIEW_STALE', 'insurance.ready', 'remainingCollectFen/remainingRefundFen', '原年度']) expect(skill).toContain(term)
})

it('住院财务人工示例显式确认并绑定高风险操作版本', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id] of [
    ['adjust-finance', 'inpatient.financial.adjust'],
    ['confirm-financial-refund', 'inpatient.financial.refund.confirm'],
    ['recover-financial-refund', 'inpatient.financial.refund.recover'],
    ['confirm-financial-payment', 'inpatient.financial.payment.confirm'],
    ['recover-financial-payment', 'inpatient.financial.payment.recover'],
    ['confirm-payment', 'inpatient.payment.confirm'], ['recover-payment', 'inpatient.payment.recover'],
    ['confirm-refund', 'inpatient.refund.confirm'], ['recover-refund', 'inpatient.refund.recover'],
    ['settle', 'inpatient.discharge.settle'],
  ]) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!
    expect(line.split(/\s+/)).toContain('--yes')
    expect(inspectExample(program, line).operation).toMatchObject({ id, risk: 'high-risk-write', version: 2 })
  }
})

it('结算后更正示例绑定原费用、当前账目与原资金尝试', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  expect(skill).toContain('INPATIENT_FUNDS_PENDING')
  for (const id of ['refund.preview', 'refund.confirm', 'payment.preview', 'payment.confirm']) {
    expect(getHisOperation(`inpatient.financial.${id}`).summary).toContain('INPATIENT_FUNDS_PENDING')
  }
  for (const [path, id] of [
    ['financial-adjustments', 'read'], ['adjust-finance', 'adjust'], ['preview-financial-refund', 'refund.preview'], ['confirm-financial-refund', 'refund.confirm'],
    ['recover-financial-refund', 'refund.recover'], ['preview-financial-payment', 'payment.preview'], ['confirm-financial-payment', 'payment.confirm'], ['recover-financial-payment', 'payment.recover'],
  ]) {
    const operation = getHisOperation(`inpatient.financial.${id}`)
    expect(inspectExample(program, commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!).operation?.id).toBe(operation.id)
    expect(operation.roles).toEqual(id === 'read' ? ['cashier', 'medical-records'] : ['cashier'])
    expect(operation.skill).toBe('clinmesh-inpatient')
  }
  const examples = [...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  for (const [id, field] of [['adjust', 'direction'], ['refund.preview', 'expectedSourceVersion'], ['payment.preview', 'tenders'], ['refund.confirm', 'commitToken'], ['refund.recover', 'expectedRefundVersion'], ['payment.recover', 'expectedPaymentVersion']]) {
    const example = examples.find(input => field! in input && (id !== 'payment.preview' || 'adjustmentId' in input))
    const parsed = getHisOperation(`inpatient.financial.${id}`).input.safeParse(example)
    expect(parsed.success, `${id}: ${parsed.success ? '' : parsed.error.message}`).toBe(true)
  }
  const adjustment = examples.find(input => input.direction === 'decrease')
  expect(getHisOperation('inpatient.financial.adjust').input.safeParse({ ...adjustment, amountFen: -1 }).success).toBe(false)
  expect(getHisOperation('inpatient.financial.adjust').input.safeParse({ ...adjustment, encounterId: 'untrusted' }).success).toBe(false)
})

it('处方撤回操作与技能保留零支付医保分配的撤销前置条件', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const term of ['WORKFLOW_CONFLICT', 'zero fund', 'clinmesh insurance cancel']) expect(skill).toContain(term)
  for (const term of ['WORKFLOW_CONFLICT', 'zero-benefit', 'insurance.cancel']) expect(getHisOperation('prescription.withdraw').summary).toContain(term)
})

it('keeps unified billing and recorded payment recovery examples aligned with the cashier catalog', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-billing/SKILL.md'), 'utf8')
  for (const [prefix, id, version] of [
    ['clinmesh billing case get ', 'billing.case.get', 4],
    ['clinmesh payment preview ', 'payment.preview', 4],
    ['clinmesh payment preview-multi-charge ', 'payment.multi-charge.preview', 1],
    ['clinmesh payment confirm-multi-charge ', 'payment.multi-charge.confirm', 1],
    ['clinmesh payment recover-multi-charge ', 'payment.multi-charge.recover', 1],
    ['clinmesh payment confirm ', 'payment.confirm', 2],
    ['clinmesh payment recover ', 'payment.recover', 1],
    ['clinmesh billing refunds get ', 'billing.refunds.get', 2],
    ['clinmesh billing charge adjust ', 'billing.charge.adjust', 1],
    ['clinmesh refund preview ', 'refund.preview', 1],
    ['clinmesh refund preview-allocation ', 'refund.allocation.preview', 1],
    ['clinmesh refund confirm ', 'refund.confirm', 1],
    ['clinmesh refund recover ', 'refund.recover', 2],
    ['clinmesh insurance get ', 'insurance.get', 1],
    ['clinmesh insurance preview ', 'insurance.preview', 2],
    ['clinmesh insurance confirm ', 'insurance.confirm', 1],
    ['clinmesh insurance cancel ', 'insurance.cancel', 1],
  ] as const) {
    const line = commandLines(skill).find(line => line.startsWith(prefix))!
    const operation = getHisOperation(id)
    expect(inspectExample(program, line).operation?.id).toBe(id)
    expect(operation.version).toBe(version)
    expect(operation.skill).toBe('clinmesh-billing')
  }
  for (const id of ['payment.multi-charge.preview', 'payment.multi-charge.confirm', 'payment.multi-charge.recover', 'refund.allocation.preview', 'payment.confirm', 'payment.recover', 'refund.confirm', 'refund.recover', 'insurance.confirm', 'insurance.cancel']) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh command receipt get --operation-id ${id} `))!
    expect(inspectExample(program, line).operation?.id).toBe('command.receipt.get')
  }
  for (const term of ['paymentsPagination', '--page-size', 'tenders', 'cash', 'bank-card', 'mobile', 'positive integer fen',
    'expectedPaymentVersion', 'ambiguous-decline', 'ambiguous-pending', 'original Command receipt',
    'Recovery queries the channel without collecting again', 'only a fully paid charge',
    'Registration charges remain unpaid and read-only']) expect(skill).toContain(term)
  for (const term of ['expectedBalanceVersion', 'annualBalances', 'INSURANCE_PREVIEW_STALE', 'not payment tenders',
    'calendar year', 'preserves later transactions and clinical progress', 'INSURANCE_FUNDS_CONFLICT', 'INSURANCE_COVERAGE_UNAVAILABLE', 'completed Encounter']) expect(skill).toContain(term)
  for (const id of ['insurance.preview', 'insurance.confirm']) expect(getHisOperation(id).summary).toContain('INSURANCE_FUNDS_CONFLICT')
  for (const term of ['current-Epoch human cashier', 'completed Scenario Run', 'closed Run and completed Agent Grant are rejected']) expect(skill).toContain(term)
  for (const term of ['current-Epoch human cashier', 'active/completed Scenario Run', 'closed Run and completed Agent Grant are rejected']) expect(getHisOperation('refund.recover').summary).toContain(term)
  const examples=[...skill.matchAll(/```json\n([^]*?)\n```/g)].map(match=>JSON.parse(match[1]!))
  const multiCharge = examples.find(input => 'charges' in input && 'caseId' in input)
  expect(getHisOperation('payment.multi-charge.preview').input.parse(multiCharge)).toMatchObject({
    charges: [{ chargeItemId: '<laboratory-charge-id>', chargeVersion: 1 }, { chargeItemId: '<imaging-charge-id>', chargeVersion: 2 }],
  })
  const confirmMulti = examples.find(input => 'charges' in input && 'previewId' in input)
  expect(getHisOperation('payment.multi-charge.confirm').previewToken).toBe('required')
  expect(getHisOperation('payment.multi-charge.confirm').input.safeParse({ ...confirmMulti, commitToken: undefined }).success).toBe(false)
  const recoverMulti = examples.find(input => 'charges' in input && 'paymentId' in input)
  const allocationRefund = examples.find(input => input.chargeItemId === '<original-charge-id>')
  for (const [id, input] of [['payment.multi-charge.confirm', confirmMulti], ['payment.multi-charge.recover', recoverMulti], ['refund.allocation.preview', allocationRefund]] as const) {
    const operation = getHisOperation(id)
    expect(operation.input.safeParse(input).success).toBe(true)
    expect(operation.input.safeParse({ ...input, amountOverrideFen: 1 }).success).toBe(false)
    expect(operation.http.encodeBody?.(input)).toHaveProperty('expectedVersions')
  }
  for (const [operation, field] of [['insurance.preview', 'planCode'], ['insurance.confirm', 'commitToken'], ['insurance.cancel', 'expectedBalanceVersion']]) {
    for (const kind of ['outpatient', 'inpatient']) {
      const example = examples.find(input => input.kind === kind && field! in input)
      expect(getHisOperation(operation!).input.parse(example)).toMatchObject({ kind })
    }
  }
})

it('独立检查收费示例按原费用收款并保留取消退款与历史兼容指引', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [billing, doctor, workflows] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-billing/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/references/clinical-workflows.md'), 'utf8'),
  ])
  const categories = commandLines(billing).filter(line => line.startsWith('clinmesh billing queue list ') && line.includes('--status pending'))
    .map(line => {
      const operation = inspectExample(program, line).operation!
      const category = line.match(/--category (\S+)/)![1]!
      expect(operation.input.parse({ category, status: 'pending' })).toMatchObject({ category, status: 'pending' })
      return category
    })
  expect(categories).toEqual(['laboratory', 'imaging', 'pathology', 'medication'])
  const examples = [...billing.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!))
  for (const [id, field] of [['payment.preview', 'category'], ['payment.confirm', 'previewId'], ['payment.recover', 'expectedPaymentVersion']] as const) {
    const example = examples.find(input => input.chargeItemId && field in input)
    const operation = getHisOperation(id)
    expect(operation.input.parse(example)).toMatchObject({ chargeItemId: '<charge-item-id>' })
    expect(operation.input.safeParse({ ...example, chargeItemId: undefined }).success).toBe(false)
    expect(operation.input.safeParse({ ...example, requestId: 'substitute-request' }).success).toBe(false)
    expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
    expect(operation.roles).toEqual(['cashier'])
  }
  for (const kind of ['laboratory', 'imaging', 'pathology']) {
    const issue = getHisOperation(`encounter.${kind}-request.issue`)
    const cancel = getHisOperation(`${kind}-request.cancel`)
    const draftInput = { encounterId: 'encounter', encounterVersion: '1', expectedDraftVersion: 1 }
    expect(issue.input.parse(draftInput)).toEqual(draftInput)
    expect(issue.input.safeParse({ ...draftInput, reviewedService: { id: 'substitute', version: 1, outpatientBilling: null } }).success).toBe(false)
    expect(issue.summary).toContain('CATALOG_CONFLICT')
    expect(issue.summary).toContain('保留草稿')
    expect(cancel.summary).toContain('insurance.cancel')
    expect(cancel.summary).toContain('原成功交易退款')
    expect(cancel.roles).toEqual(['outpatient-doctor'])
  }
  expect(doctor).toContain('CATALOG_CONFLICT')
  expect(doctor).toContain('统一签批')
  const confirmationPath = '/api/his/v1/doctor/cases/:caseId/recommendations/:kind/actions/confirm'
  expect(listHisOperations().some(operation => operation.http.path === confirmationPath)).toBe(false)
  expect(excludedHisRoutes.some(route => String(route.path) === confirmationPath)).toBe(false)
  for (const term of ['original `requestId`', '`chargeItemId`', 'legacy-unbilled', 'Pending cancellation refunds keep the Scenario Run active']) expect(billing).toContain(term)
  for (const term of ['CATALOG_CONFLICT', 'legacy-unbilled', 'Ordinary cancellation rejects', 'insurance.cancel', 'no second charge', 'clinical changeset', 'explicitly review again', 'no CLI command or Agent Grant']) expect(workflows).toContain(term)
})

it('门诊功能检查目录示例与 Catalog 同步列出甲状腺超声', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [skill, workflows] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/references/clinical-workflows.md'), 'utf8'),
  ])
  const line = commandLines(skill).find(line => line.startsWith('clinmesh doctor case examination-services list '))!
  expect(line).toBe('clinmesh doctor case examination-services list --case-id <case-id>')
  const operation = inspectExample(program, line).operation!
  expect(operation.id).toBe('doctor.case.examination-services.list')
  expect(operation.summary).toContain('甲状腺及颈部淋巴结彩色多普勒超声')
  expect(skill).toContain('甲状腺及颈部淋巴结彩色多普勒超声')
  expect(workflows).toContain('thyroid and neck lymph node color Doppler ultrasound')
})

it('keeps inpatient pharmacy and charge reads and receipts aligned with role-specific contracts', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id, role] of [['pharmacy-list', 'inpatient.pharmacy.list', 'pharmacist'], ['pharmacy-read', 'inpatient.pharmacy.read', 'pharmacist'], ['charges', 'inpatient.charges.read', 'cashier']] as const) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path}`))!
    expect(inspectExample(program, line).operation?.id).toBe(id)
    expect(getHisOperation(id).roles).toEqual([role])
  }
  for (const id of ['inpatient.catalog', 'inpatient.admission.list', 'inpatient.admission.read', 'inpatient.clinical.catalog', 'inpatient.clinical.read']) {
    expect(getHisOperation(id).roles).not.toContain('pharmacist')
  }
  expect(skill).toContain('inpatient.execution.dispense')
  expect(skill).toContain('inpatient.charge.reverse')
  expect(getHisOperation('inpatient.clinical.read').roles).not.toContain('cashier')
  for (const [prefix, id] of [['clinmesh inpatient list', 'inpatient.admission.list'], ['clinmesh inpatient read ', 'inpatient.admission.read']] as const) {
    expect(inspectExample(program, commandLines(skill).find(line => line.startsWith(prefix))!).operation?.id).toBe(id)
    expect(getHisOperation(id).version).toBe(3)
    expect(getHisOperation(id).summary).toContain('outstandingFen')
    expect(getHisOperation(id).summary).toContain('null')
  }
  expect(() => inspectExample(program, 'clinmesh operations schema inpatient.admission.read')).not.toThrow()
  expect(skill).toContain('旧回执缺失该字段时刷新当前概要')
})

it('停嘱理由投影的读取与全部医嘱回执保持版本和 Skill 示例同步', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [id, version] of [
    ['inpatient.pharmacy.read', 4], ['inpatient.clinical.read', 6], ['inpatient.diagnosis.confirm', 5],
    ['inpatient.order.issue', 10], ['inpatient.order.verify', 5], ['inpatient.order.request-stop', 5],
    ['inpatient.order.verify-stop', 5], ['inpatient.execution.dispense', 4], ['inpatient.execution.administer', 5],
    ['inpatient.execution.complete', 5], ['inpatient.execution.request-prn', 6],
  ] as const) {
    const operation = getHisOperation(id)
    expect(operation.version).toBe(version)
    expect(operation.summary).toContain('stopReason')
    const line = commandLines(skill).find(example => inspectExample(program, example).operation?.id === id)
    expect(line, id).toBeDefined()
  }
  for (const id of ['inpatient.clinical.read', 'inpatient.order.request-stop', 'inpatient.order.verify-stop']) {
    expect(commandLines(skill)).toContain(`clinmesh operations schema ${id}`)
  }
  for (const term of ['stopReason', '历史缺失', '原 receipt', '共同理由', '最多20条']) expect(skill).toContain(term)
})

it('keeps registration examples and numbering recovery aligned with the command catalog', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-registration/SKILL.md'), 'utf8')
  for (const [prefix, id] of [
    ['clinmesh registration create ', 'registration.create'],
    ['clinmesh registration synthetic-case start ', 'registration.synthetic-case.start'],
  ] as const) {
    const line = commandLines(skill).find(line => line.startsWith(prefix))!
    const operation = getHisOperation(id)
    expect(inspectExample(program, line).operation?.id).toBe(id)
    expect(operation.version).toBe(2)
    for (const code of ['REGISTRATION_NUMBER_STATE_INVALID', 'REGISTRATION_NUMBER_EXHAUSTED', 'REGISTRATION_NUMBER_AUTHORITY_RETIRED']) {
      expect(operation.summary).toContain(code)
      expect(skill).toContain(code)
    }
    expect(operation.summary).toContain('administrator recovery')
  }
  expect(skill).toContain('original intent and key')
  expect(skill).toContain('`registrationNumber`')
})

it('keeps laboratory failure recovery instructions aligned with the command catalog', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const path of ['cancel', 'retry-generation']) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh laboratory-request ${path} `))!
    expect(inspectExample(program, line).operation?.id).toBe(`laboratory-request.${path}`)
  }
  const retry = getHisOperation('laboratory-request.retry-generation')
  expect(retry.version).toBe(6)
  expect(retry.summary).toContain('INVESTIGATION_TRUTH_INCOMPATIBLE')
  expect(retry.summary).toContain('MODEL_OUTCOME_UNKNOWN')
  expect(skill).toContain('INVESTIGATION_TRUTH_INCOMPATIBLE')
  expect(skill).toContain('criticalMinimum')
  expect(skill).toContain('criticalMaximum')
  expect(getHisOperation('doctor.case.laboratory-catalog.search').version).toBe(3)
  expect(getHisOperation('encounter.laboratory-request.issue').version).toBe(4)
  expect(getHisOperation('laboratory-request.cancel').version).toBe(3)
  expect(getHisOperation('laboratory-request.cancel').summary).toContain('generation-failed')
})

it('keeps consultation recovery examples aligned with durable attempt semantics', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const reference = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/references/clinical-workflows.md'), 'utf8')
  for (const [path, id] of [['ask', 'encounter.consultation.ask'], ['retry-reply', 'encounter.consultation.reply.retry']] as const) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh encounter consultation ${path} `))!
    const operation = getHisOperation(id)
    expect(inspectExample(program, line).operation?.id).toBe(id)
    expect(operation.version).toBe(5)
    expect(operation.summary).toContain('deadline')
    expect(operation.summary).toContain('failed or unknown')
    expect(operation.summary).toContain('without new inference')
    for (const code of ['MODEL_CONTROL_BLOCKED', 'CONSULTATION_CASE_NOT_FOUND', 'CONSULTATION_PERSONA_OUTDATED']) {
      expect(operation.summary).toContain(code)
      expect(skill).toContain(code)
    }
    expect(operation.input.safeParse({ encounterId: 'synthetic', arbitraryPayload: {} }).success).toBe(false)
  }
  expect(getHisOperation('doctor.case.get').version).toBe(23)
  expect(getHisOperation('doctor.case.get').summary).toContain('consultation.replyAttempt')
  expect(skill).toContain('consultation.replyAttempt')
  expect(skill).toContain('same ask/retry key')
  expect(skill).toContain('`blocked` reply can resume')
  expect(reference).toContain('MODEL_CONTROL_BLOCKED')
  expect(reference).toContain('never automatically resends an `unknown` request')
  expect(reference).toContain('original `deadlineAt` and model')
  expect(reference).toContain('restart does not automatically answer')
  expect(reference).toContain('Never resend the doctor message as a new intent')
  expect(reference).toContain('no published recommendation CLI command')
})

it('keeps signing review and cancellation examples aligned with the narrow operation contracts', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const reference = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/references/clinical-workflows.md'), 'utf8')
  for (const [suffix, version] of [['preview', 6], ['commit', 5], ['cancel', 2]] as const) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh encounter clinical-document sign ${suffix}`))!
    expect(inspectExample(program, line).operation?.version).toBe(version)
  }
  const cancel = getHisOperation('encounter.clinical-document.sign.cancel')
  expect(cancel.skill).toBe('clinmesh-doctor')
  expect(cancel.commandOperation).toBe('clinical-document.cancel-sign')
  expect(cancel.summary).toContain('a valid cancel-only Agent Grant')
  expect(skill).toContain('A valid cancel-only Agent Grant')
  expect(skill).toContain('Recovery remains bound to that exact Grant')
  expect(cancel.input.safeParse({ encounterId: 'synthetic', encounterVersion: '3', previewId: 'preview' }).success).toBe(true)
  expect(cancel.input.safeParse({ encounterId: 'synthetic', encounterVersion: '3', previewId: 'preview', document: {} }).success).toBe(false)
  const commit = getHisOperation('encounter.clinical-document.sign')
  expect(commit.input.safeParse({ encounterId: 'synthetic', encounterVersion: '3', previewId: 'preview', commitToken: 'synthetic-commit-token', }).success).toBe(true)
  expect(reference).not.toContain('consultationReviewed')
  expect(reference).not.toContain('consultationRecording')
  expect(reference).not.toContain('automatic recording')
  expect(skill).not.toContain('automatic recording')
  expect(getHisOperation('encounter.clinical-document.sign.preview').summary).not.toContain('automatic recording')
  expect(getHisOperation('doctor.case.get').summary).not.toContain('consultationRecording')
})

function commandLines(markdown: string): string[] {
  const lines = markdown.split('\n')
  const commands: string[] = []
  let bash = false
  for (const line of lines) {
    if (line.trim() === '```bash') {
      bash = true
      continue
    }
    if (line.trim() === '```') {
      bash = false
      continue
    }
    if (bash && line.trim().startsWith('clinmesh ')) commands.push(line.trim())
  }
  return commands
}

function inspectExample(program: Command, line: string) {
  const words = line.split(/\s+/).slice(1)
  const path: string[] = []
  let command = program
  let index = 0
  while (index < words.length) {
    const child = command.commands.find(candidate => candidate.name() === words[index])
    if (child === undefined) break
    command = child
    path.push(words[index]!)
    index += 1
  }
  if (path.length === 0 || command.commands.length > 0 && index === words.length) {
    throw new Error(`Unknown or incomplete command: ${line}`)
  }

  const options: Option[] = []
  for (let current: Command | null = command; current !== null; current = current.parent) {
    options.push(...current.options)
  }
  const seen = new Set<Option>()
  const positionals: string[] = []
  for (; index < words.length; index += 1) {
    const token = words[index]!
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    const flag = token.split('=', 1)[0]!
    const option = options.find(candidate => candidate.long === flag || candidate.short === flag)
    if (option === undefined) throw new Error(`Unknown flag ${flag}: ${line}`)
    seen.add(option)
    if (!token.includes('=') && (option.required || option.optional)) {
      index += 1
      if (words[index] === undefined) throw new Error(`Missing value for ${flag}: ${line}`)
    }
  }

  const requiredArguments = command.registeredArguments.filter(argument => argument.required)
  if (positionals.length < requiredArguments.length || positionals.length > command.registeredArguments.length) {
    throw new Error(`Invalid positional arguments: ${line}`)
  }
  const missingOption = command.options.find(option => option.mandatory && !seen.has(option))
  if (missingOption !== undefined) throw new Error(`Missing ${missingOption.long}: ${line}`)

  if (path.join(' ') === 'operations schema' && !positionals[0]?.startsWith('<')) {
    getHisOperation(positionals[0] ?? '')
  }
  const operationIdIndex = words.indexOf('--operation-id')
  const operationId = operationIdIndex === -1 ? undefined : words[operationIdIndex + 1]
  if (operationId !== undefined && !operationId.startsWith('<')) {
    const receiptTarget = getHisOperation(operationId)
    if (receiptTarget.requirements.idempotency !== 'required') {
      throw new Error(`Operation does not create a Command receipt: ${operationId}`)
    }
  }
  return {
    commandPath: path.join(' '),
    operation: listHisOperations().find(operation => operation.cliPath.join(' ') === path.join(' ')),
  }
}

it('住院命令与岗位、版本、幂等及技能示例同步', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const examples = commandLines(skill)
  expect(getHisOperation('inpatient.admission.register').version).toBe(3)
  expect(getHisOperation('inpatient.admission.register').input.safeParse({ patientId: 'synthetic', patientVersion: '1', admissionRoute: 'direct', wardId: 'ward-general', depositFen: 0 }).success).toBe(false)
  expect(skill).toContain('expectedEpoch')
  const admissionExample = /```json\n([\s\S]+?)\n```/.exec(skill)
  expect(admissionExample).not.toBeNull()
  expect(getHisOperation('inpatient.admission.register').input.parse(JSON.parse(admissionExample![1]!)))
    .toMatchObject({ expectedEpoch: 'epoch-1', wardId: 'ward-general', depositFen: 100000 })
  const diagnosisExample=skill.match(/`diagnoses\.json`[^]*?```json\n([^]*?)\n```/)
  expect(diagnosisExample).toBeDefined()
  expect(getHisOperation('inpatient.diagnosis.confirm').input.parse(JSON.parse(diagnosisExample![1]!))).toMatchObject({entries:[{role:'primary',admissionCondition:'1'}]})
  const referenceSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const kind of ['diagnoses', 'medications', 'laboratory']) {
    const operation = getHisOperation(`reference.${kind}.search`)
    expect(operation.roles).toContain('inpatient-doctor')
    expect(operation.version).toBe({ diagnoses: 3, medications: 5, laboratory: 2 }[kind])
    expect(referenceSkill).toContain(operation.id)
    const line = commandLines(referenceSkill).find(line => line.startsWith(`clinmesh reference ${kind} search `))!
    expect(inspectExample(program, line).operation?.id).toBe(operation.id)
  }
  const versionlessInpatientCommands = new Set([
    'inpatient.clinical-fact-verification.record',
    'inpatient.disease-packs.toggle',
    'inpatient.clinical-prompts.dismiss',
  ])
  for (const operation of listHisOperations().filter(operation => operation.id.startsWith('inpatient.'))) {
    const prefix = `clinmesh ${operation.cliPath.join(' ')}`
    const line = examples.find(line => line === prefix || line.startsWith(`${prefix} `))!
    expect(line).toBeDefined()
    expect(inspectExample(program, line).operation?.id).toBe(operation.id)
    expect(operation.handlerOwner).toBe('InpatientService')
      expect(operation.skill).toBe('clinmesh-inpatient')
      if (operation.mode === 'command') expect(operation.requirements).toEqual({
        expectedVersions: !operation.id.startsWith('inpatient.financial.insurance.')
          && !versionlessInpatientCommands.has(operation.id),
        idempotency: 'required',
      })
  }
  expect(skill).toContain('criticalMinimum')
  expect(skill).toContain('CN-LAB-CBC-5DIFF')
  expect(getHisOperation('inpatient.investigation.read').version).toBe(5)
  expect(getHisOperation('inpatient.pci-data.read').version).toBe(3)
  expect(getHisOperation('inpatient.pci-data.prepare').version).toBe(3)
})

describe('ClinMesh CLI Agent Skills', () => {
  it('医生技能与病历修订命令都说明报告后首次复签的比较基线', async () => {
    const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
    const rule = '首份报告回传后首次复签须对照回传前最后一版，逐项更新评估、处置和随访'
    expect(skill).toContain(rule)
    expect(getHisOperation('clinical-document.revise').summary).toContain(rule)
  })

  it('keeps document examples aligned with optional family and allergy history', async () => {
    const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
    const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
    const document = { assessment: '继续评估。', chiefComplaint: '头晕一周。', disposition: '门诊随访。',
      followUp: '加重时就诊。', historyOfPresentIllness: '站立时头晕。', physicalExamination: '神志清楚。' }
    for (const [prefix, version, input] of [
      ['clinmesh encounter clinical-document draft set', 7, { encounterId: 'synthetic', encounterVersion: '1', expectedDraftVersion: 0 }],
      ['clinmesh clinical-document revise', 4, { compositionId: 'synthetic', compositionVersion: '1', encounterId: 'synthetic', encounterVersion: '1', reason: '补充病史。' }],
    ] as const) {
      const line = commandLines(skill).find(line => line.startsWith(prefix))!
      const operation = inspectExample(program, line).operation!
      expect(operation.version).toBe(version)
      expect(operation.input.safeParse({ ...input, document }).success).toBe(true)
      expect(operation.input.safeParse({ ...input, document: { ...document, familyHistory: '', allergyHistory: '' } }).success).toBe(true)
      expect(operation.input.safeParse({ ...input, document: { ...document, familyHistory: '史'.repeat(4001) } }).success).toBe(false)
      expect(operation.summary).toContain('familyHistory')
    }
    expect(skill).toContain('`familyHistory`')
    expect(skill).toContain('`allergyHistory`')
    expect(skill).toContain('不创建正式 AllergyIntolerance')
    const example = JSON.parse(skill.match(/`document\.json`[^]*?```json\n(\{[\s\S]*?\})\n```/)![1]!)
    expect(example).toMatchObject({ menstrualHistory: expect.any(String), obstetricHistory: expect.any(String) })
    expect(getHisOperation('encounter.clinical-document.draft.set').input.safeParse({
      encounterId: 'synthetic', encounterVersion: '1', expectedDraftVersion: 0, document: example,
    }).success).toBe(true)
    for (const id of ['encounter.clinical-document.sign.preview', 'encounter.clinical-document.sign', 'clinical-document.revise']) {
      expect(getHisOperation(id).summary).toContain('CLINICAL_HISTORY_REQUIRED')
    }
    const read = getHisOperation('doctor.case.get')
    expect(read.version).toBe(23)
    expect(read.summary).toContain('clinicalHistory.requiredFields')
    expect(read.summary).toContain('twelve-field')
    const completed = getHisOperation('doctor.completed-cases.get')
    expect(completed.version).toBe(8)
    for (const field of ['menstrualHistory', 'obstetricHistory']) expect(completed.summary).toContain(field)
    expect(skill).toContain('clinicalHistory.requiredFields')
    expect(skill).toContain('普通门诊可留空；适用女性专科初诊要求两项')
    expect(skill).toContain('文书初诊／随访分类仅负责医生可操作，Agent 只读')
    expect(skill).toContain('草稿允许留空')
    expect(skill).toContain('CLINICAL_HISTORY_REQUIRED')
  })
  it('does not expose removed history review commands or signing acknowledgement', async () => {
    const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
    expect(skill).not.toContain('clinmesh encounter consultation-history review')
    expect(() => getHisOperation('encounter.consultation-history.review')).toThrow()
    const sign = getHisOperation('encounter.clinical-document.sign')
    expect(sign.input.safeParse({ encounterId: 'synthetic-encounter', encounterVersion: '1', commitToken: 'synthetic-sign-commit-token', previewId: 'synthetic-preview', consultationReviewed: true }).success).toBe(false)
  })
  it('keeps the doctor draft example compatible with incomplete content and the versioned Catalog', async () => {
    const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
    const operation = getHisOperation('encounter.clinical-document.draft.set')
    expect(operation.version).toBe(7)
    expect(skill).toContain('empty fields')
    expect(skill).toContain('including whitespace and punctuation')
    expect(operation.summary).toContain('whitespace is preserved exactly')
    const line = commandLines(skill).find(line => line.startsWith('clinmesh encounter clinical-document draft set'))!
    expect(inspectExample(createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } }), line).operation?.id).toBe(operation.id)
    const parsed = operation.input.parse({ encounterId: 'synthetic-encounter', encounterVersion: '3', expectedDraftVersion: 0,
      document: { chiefComplaint: ' 头晕一周 ', historyOfPresentIllness: '', physicalExamination: '',
        assessment: '', disposition: '', followUp: '' },
    })
    expect(parsed).toMatchObject({ document: { chiefComplaint: ' 头晕一周 ' } })
  })
  it('documents missing visit numbers and triage in the versioned doctor read contracts', async () => {
    const doctorSkill = await readFile(resolve(
      import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md',
    ), 'utf8')
    for (const id of ['doctor.queue.list', 'doctor.case.get']) {
      const operation = getHisOperation(id)
      expect(operation.version).toBe(id === 'doctor.case.get' ? 23 : 4)
      expect(operation.summary).toContain('presentation')
      expect(operation.summary).toContain('registrationNumber')
      const line = commandLines(doctorSkill).find(line => line.startsWith(id === 'doctor.case.get' ? 'clinmesh doctor case get ' : 'clinmesh doctor queue list'))!
      expect(inspectExample(createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } }), line).operation?.id).toBe(id)
      for (const registrationNumber of ['CM-OP-20261020-1234567', 'CM-OP-20260824-0042', null]) {
        const parsed = operation.output.safeParse(id === 'doctor.queue.list' ? { items: [{ registrationNumber }] } : { registrationNumber })
        expect(parsed.success).toBe(false)
        if (!parsed.success) expect(parsed.error.issues.some(issue => issue.path.includes('registrationNumber'))).toBe(false)
      }
      const result = operation.output.safeParse(id === 'doctor.queue.list'
        ? { items: [{ presentation: null }] }
        : { presentation: null })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some(issue => issue.path.includes('presentation'))).toBe(false)
      }
      const invalid = operation.output.safeParse(id === 'doctor.queue.list'
        ? { items: [{ presentation: 'unknown' }] }
        : { presentation: 'unknown' })
      expect(invalid.success).toBe(false)
      if (!invalid.success) {
        expect(invalid.error.issues.some(issue => issue.path.includes('presentation'))).toBe(true)
      }
    }
    expect(doctorSkill).toContain('presentation: null')
    expect(doctorSkill).toContain('`registrationNumber`')
    expect(doctorSkill).toContain('`patient.identifier`')
  })

  it('keeps correlation recovery guidance aligned with the Catalog error schema', async () => {
    const sharedSkill = await readFile(resolve(
      import.meta.dirname,
      '../skills/clinmesh-shared/SKILL.md',
    ), 'utf8')
    const error = getHisOperation('patient.create').error.parse({
      code: 'ambiguous_outcome',
      correlationId: '01991234-7abc-7def-8abc-0123456789ab',
      message: 'Inspect the Command receipt before retrying',
      operationId: 'patient.create',
      outcome: 'ambiguous',
      retryable: false,
      type: 'api',
    })

    expect(sharedSkill).toContain('error.correlationId')
    expect(error.correlationId).toBe('01991234-7abc-7def-8abc-0123456789ab')
  })

  it('documents non-retryable laboratory evidence errors on both order operations', async () => {
    const doctorSkill = await readFile(resolve(
      import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md',
    ), 'utf8')
    for (const id of ['encounter.laboratory-request.draft.set', 'encounter.laboratory-request.issue']) {
      const operation = getHisOperation(id)
      expect(operation.summary).toContain('LABORATORY_GENERATION_UNSUPPORTED')
      expect(operation.error.parse({
        code: 'LABORATORY_GENERATION_UNSUPPORTED', message: '缺少结果底账',
        operationId: id, outcome: 'definitely_not_sent', retryable: false, type: 'conflict',
      }).retryable).toBe(false)
    }
    expect(doctorSkill).toContain('LABORATORY_GENERATION_UNSUPPORTED')
    expect(doctorSkill).toContain('INVESTIGATION_UNSUPPORTED')
    expect(doctorSkill).toContain('AI_REQUEST_FAILED')
  })

  it('keeps every documented clinical command on a real Catalog path', async () => {
    const skillsRoot = resolve(import.meta.dirname, '../skills')
    const skillNames = (await readdir(skillsRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name.startsWith('clinmesh-'))
      .map(entry => entry.name)
      .toSorted()
    expect(skillNames).toEqual(expectedSkills)

    const sharedPaths = ['auth login', 'auth logout', 'auth role use', 'auth status', 'context show', 'operations list', 'operations schema']
    const administratorDataPaths = [
      'data list',
      'data inspect',
      'data schema',
      'data sync',
      'data pack list',
      'data pack verify',
      'data pack activate',
      'data pack switch',
      'data pack rollback',
      'data pack push',
      'data pack pull',
      'data pack export',
      'data pack import',
      'data remote list',
      'data remote discover',
    ]
    const program = createCliProgram({
      stderr: { write: () => undefined },
      stdout: { write: () => undefined },
    })
    for (const skillName of skillNames) {
      const markdown = await readFile(resolve(skillsRoot, skillName, 'SKILL.md'), 'utf8')
      const commands = commandLines(markdown)
      if (skillName === 'clinmesh-doctor') {
        expect(commands).toContain('clinmesh doctor queue list --view waiting')
        expect(commands).toContain('clinmesh doctor queue list --view active')
      }
      expect(commands.length, `${skillName} has no executable examples`).toBeGreaterThan(0)
      if (skillName === 'clinmesh-registration') {
        expect(commands).toContain(
          'clinmesh registration synthetic-case list --search <name-or-mrn>',
        )
      }
      expect(commands.some(command => command.includes('agent client') || command.includes('agent grant'))).toBe(false)
      const matchedAdminDataPaths = new Set<string>()
      for (const line of commands) {
        const { commandPath, operation } = inspectExample(program, line)
        const matchesShared = sharedPaths.includes(commandPath)
        const matchesAdminData = skillName === 'clinmesh-administrator' && administratorDataPaths.includes(commandPath)
        if (matchesAdminData) matchedAdminDataPaths.add(commandPath)
        expect(operation !== undefined || matchesShared || matchesAdminData, `${skillName}: ${line}`).toBe(true)
        if (operation !== undefined && operation.id !== 'command.receipt.get') {
          expect(operation.skill, `${skillName}: ${operation.id}`).toBe(skillName)
        }
      }
      if (skillName === 'clinmesh-administrator') {
        expect([...matchedAdminDataPaths].toSorted()).toEqual([...administratorDataPaths].toSorted())
      }
    }
    expect(() => inspectExample(program, 'clinmesh patient search --bogus value'))
      .toThrow('Unknown flag --bogus')
    expect(() => inspectExample(
      program,
      'clinmesh command receipt get --operation-id missing.operation --idempotency-key example-key',
    )).toThrow('Unknown HIS operation: missing.operation')
    expect(() => inspectExample(
      program,
      'clinmesh command receipt get --operation-id patient.search --idempotency-key example-key',
    )).toThrow('Operation does not create a Command receipt: patient.search')
  })
})

it('手术CLI与Skill保留双准备、实际实施与原receipt恢复合同', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id, role] of [
    ['request-surgery','request','inpatient-doctor'], ['check-surgery-preop','check-preop','ward-nurse'],
    ['confirm-surgery-consent','confirm-consent','inpatient-doctor'], ['execute-surgery','execute','inpatient-doctor'], ['cancel-surgery','cancel','inpatient-doctor'],
  ] as const) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!
    const operation = inspectExample(program, line).operation!
    expect(operation.id).toBe(`inpatient.surgery.${id}`)
    expect(operation.roles).toEqual([role])
    expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  }
  const requestExample = skill.match(/`surgery-request\.json`[^]*?```json\n([^]*?)\n```/)
  expect(requestExample).toBeDefined()
  expect(getHisOperation('inpatient.surgery.request').input.parse(JSON.parse(requestExample![1]!))).toMatchObject({
    surgeryType: 'elective',
    locationId: 'location-catheterization-lab',
    anesthesiaMethod: 'local-infiltration',
    preopOrderPolicy: 'continue-active',
  })
  const consentExample = skill.match(/`surgery-consent\.json`[^]*?```json\n([^]*?)\n```/)
  expect(consentExample).toBeDefined()
  expect(getHisOperation('inpatient.surgery.confirm-consent').input.parse(JSON.parse(consentExample![1]!))).toMatchObject({
    signerRole: 'patient',
    patientChoice: 'agree',
  })
  const executionExample = skill.match(/`surgery-execution\.json`[^]*?```json\n([^]*?)\n```/)
  expect(executionExample).toBeDefined()
  const executeOp = getHisOperation('inpatient.surgery.execute')
  expect(executeOp.version).toBe(7)
  expect(executeOp.input.parse(JSON.parse(executionExample![1]!))).toMatchObject({
    expectedRequestVersion: 3,
    materials: [{ quantity: 2 }],
    medications: [{ medicationId: 'medication-surgical-lidocaine', quantity: 5, routeCode: 'IH' }],
  })
  expect(executeOp.input.safeParse({ ...JSON.parse(executionExample![1]!), note: undefined }).success).toBe(true)
  for (const [path, id, file] of [
    ['convert-surgery-to-pci', 'inpatient.surgery.convert-to-pci', 'surgery-convert-to-pci.json'],
    ['finalize-surgery-standby', 'inpatient.surgery.finalize-standby', 'surgery-finalize-standby.json'],
  ] as const) {
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh inpatient ${path} `))!
    const operation = inspectExample(program, line).operation!
    expect(operation.id).toBe(id)
    expect(operation.version).toBe(2)
    expect(operation.roles).toEqual(['inpatient-doctor'])
    expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
    const match = skill.match(new RegExp('`' + file.replaceAll('.', '\\.') + '`[^]*?```json\\n([^]*?)\\n```'))!
    expect(match).not.toBeNull()
    expect(operation.input.safeParse(JSON.parse(match[1]!)).success, file).toBe(true)
    expect(skill).toContain(`--operation-id ${id}`)
  }
  expect(skill).toContain('standbyAdHocPci')
  expect(skill).toContain('sameSessionNursingIncluded')
  expect(skill).toContain('coronary-angiography-ad-hoc-pci')
  expect(getHisOperation('inpatient.order.issue').version).toBe(10)
  expect(skill).toContain('surgeryExecutionId')
  expect(skill).toContain('inpatient.surgery.execute')
  expect(getHisOperation('inpatient.surgery.catalog').version).toBe(4)
  expect(getHisOperation('inpatient.surgery.catalog').summary).toContain('unit-unconfirmed')
  expect(skill).toContain('unavailableReason=unit-unconfirmed')
  expect(skill).toContain('baseSupplyPriceFen')
})

it('keeps inpatient investigation and transfer examples bound to narrow versioned commands', async () => {
  const skill=await readFile(resolve(import.meta.dirname,'../skills/clinmesh-inpatient/SKILL.md'),'utf8')
  const examples=[...skill.matchAll(/```json\n([\s\S]+?)\n```/g)].map(match=>JSON.parse(match[1]!))
  const investigation=examples.find(input=>input.selection?.kind==='imaging')
  expect(getHisOperation('inpatient.investigation.issue').input.parse(investigation)).toMatchObject({catalogVersion:1,selection:{kind:'imaging'}})
  const examination = examples.find(input => input.selection?.kind === 'examination')
  expect(getHisOperation('inpatient.investigation.issue').input.parse(examination)).toMatchObject({ catalogVersion: 1, selection: { kind: 'examination', serviceId: 'examination-tte' } })
  expect(getHisOperation('inpatient.investigation.issue').version).toBe(5)
  expect(getHisOperation('inpatient.investigation.issue').input.parse({ ...investigation, surgeryExecutionId: 'exec-1' })).toMatchObject({ surgeryExecutionId: 'exec-1' })
  expect(getHisOperation('inpatient.investigation.issue').input.safeParse({...investigation,amountFen:1}).success).toBe(false)
  expect(getHisOperation('inpatient.investigation.issue').input.safeParse({...investigation,url:'https://example.invalid'}).success).toBe(false)
  expect(getHisOperation('inpatient.transfer.receive').roles).toEqual(['ward-nurse'])
  expect(getHisOperation('inpatient.transfer.receive').input.safeParse({admissionId:'synthetic-admission',encounterVersion:'2',transferId:'synthetic-transfer',expectedTransferVersion:2,bedId:'bed-surgery-1',organizationId:'untrusted'}).success).toBe(false)
  expect(skill).toContain('unavailableReason=unpriced')
})

it('住院出院与结算示例使用冻结指纹、原输入与窄岗位合同', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  for (const [path, id, role] of [['issue-discharge','issue','inpatient-doctor'],['depart','depart','ward-nurse'],['recall','recall','inpatient-doctor'],['clear-bed','clear','ward-nurse'],['settle','settle','cashier']] as const) {
    const line = commandLines(skill).find(line => line.startsWith(`clinmesh inpatient ${path} `))!
    expect(inspectExample(program,line).operation?.id).toBe(`inpatient.discharge.${id}`)
    expect(getHisOperation(`inpatient.discharge.${id}`).roles).toEqual([role])
  }
  const example = skill.match(/`settlement.json`[^]*?```json\n([^]*?)\n```/)
  expect(example).not.toBeNull()
  expect(getHisOperation('inpatient.discharge.settle').input.parse(JSON.parse(example![1]!))).toMatchObject({ expectedChargesFen:5000, expectedBalanceFen:-95000 })
  expect(getHisOperation('inpatient.discharge.preview').roles).toEqual(['cashier'])
  expect(getHisOperation('inpatient.discharge.read').roles).not.toContain('cashier')
  expect(getHisOperation('inpatient.discharge.settle').input.safeParse({ admissionId:'synthetic',encounterVersion:'4',expectedChargesFen:5000,expectedBalanceFen:-95000 }).success).toBe(false)
  expect(skill).toContain('INPATIENT_SETTLEMENT_PREVIEW_STALE')
  expect(skill).toContain('inpatient.discharge.settle')
})

it('病案示例绑定原修订与来源指纹、显式主操作及独立审核岗位', async () => {
  const program=createCliProgram({stdout:{write:()=>undefined},stderr:{write:()=>undefined}})
  const skill=await readFile(resolve(import.meta.dirname,'../skills/clinmesh-inpatient/SKILL.md'),'utf8')
  for(const [path,id,role] of [['submit-record','submit','inpatient-doctor'],['review-record','review','medical-records'],['archive-record','archive','medical-records']] as const) {
    const line=commandLines(skill).find(line=>line.startsWith(`clinmesh inpatient ${path} `))!
    expect(inspectExample(program,line).operation?.id).toBe(`inpatient.record.${id}`)
    expect(getHisOperation(`inpatient.record.${id}`).roles).toEqual([role])
    const match=skill.match(new RegExp('`record-'+id+'.json`[^]*?```json\\n([^]*?)\\n```'))!
    expect(getHisOperation(`inpatient.record.${id}`).input.parse(JSON.parse(match[1]!))).toMatchObject({expectedSourcesHash:'a'.repeat(64)})
  }
  expect(getHisOperation('inpatient.record.submit').version).toBe(3)
  expect(getHisOperation('inpatient.record.review').version).toBe(2)
  expect(getHisOperation('inpatient.record.submit').input.safeParse({admissionId:'synthetic',expectedRevision:0,expectedSourcesHash:'a'.repeat(64)}).success).toBe(false)
  expect(getHisOperation('inpatient.record.review').input.safeParse({admissionId:'synthetic',expectedRevision:1,expectedSourcesHash:'a'.repeat(64),outcome:'returned'}).success).toBe(false)
  expect(skill).toContain('INPATIENT_RECORD_STALE')
  expect(skill).toContain('INPATIENT_RECORD_INCOMPLETE')
})

it('药物频次、审方拒绝与CLI Skill的当前合同保持一致', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const match = skill.match(/`order\.json`[^]*?```json\n([^]*?)\n```/)!
  const example = JSON.parse(match[1]!)
  const operation = getHisOperation('inpatient.order.issue')
  expect(operation.version).toBe(10)
  for (const frequencyCode of ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE']) {
    expect(operation.input.safeParse({ ...example, selection: { ...example.selection, frequencyCode } }).success).toBe(true)
  }
  for (const routeCode of ['PO', 'IVGTT', 'IV', 'IM', 'IH', 'SL', 'TOP', 'INH']) {
    expect(operation.input.safeParse({ ...example, selection: { ...example.selection, routeCode } }).success).toBe(true)
  }
  expect(operation.input.safeParse({ ...example, selection: { ...example.selection, frequencyCode: 'Q4H' } }).success).toBe(false)
  expect(operation.input.safeParse({ ...example, selection: { ...example.selection, routeCode: 'ORAL' } }).success).toBe(false)
  for (const reason of ['MEDICATION_COMBINATION_NOT_ALLOWED', 'MEDICATION_DIAGNOSIS_NOT_ALLOWED', 'MEDICATION_ALLERGY_CONFLICT', 'MEDICATION_DOSAGE_NOT_ALLOWED', 'MEDICATION_ROUTE_NOT_ALLOWED', 'MEDICATION_ONCE_REQUIRES_TEMPORARY']) expect(skill).toContain(reason)
  expect(getHisOperation('inpatient.execution.request-prn').version).toBe(6)
  expect(getHisOperation('encounter.prescription.draft.set').version).toBe(4)
  expect(getHisOperation('encounter.prescription.issue').version).toBe(7)
  expect(getHisOperation('encounter.medication-conclusion.confirm-none').version).toBe(2)
})

it('参考诊断精确读取示例与操作版本、schema 保持一致', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const operation = getHisOperation('reference.diagnoses.search')
  expect(operation.version).toBe(3)
  expect(skill).toContain('`reference.diagnoses.search` version 3')
  expect(operation.input.parse({ conceptId: 'diagnosis:synthetic-hypertension' })).toEqual({ conceptId: 'diagnosis:synthetic-hypertension', page: 1, pageSize: 20 })
  const example = commandLines(skill).find(line => line.startsWith('clinmesh reference diagnoses search --concept-id '))
  expect(example).toBeDefined()
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  expect(inspectExample(program, example!).operation?.id).toBe(operation.id)
})

it('门诊处方操作、错误reason与clinmesh-doctor单源外延处方说明保持一致', async () => {
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const workflowsRef = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/references/clinical-workflows.md'), 'utf8')
  const pharmacySkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-pharmacy/SKILL.md'), 'utf8')
  expect(getHisOperation('encounter.prescription.draft.set').summary).toContain('single-source')
  expect(getHisOperation('encounter.prescription.issue').summary).toContain('external electronic prescription')
  expect(getHisOperation('reference.medications.search').version).toBe(5)
  expect(getHisOperation('reference.medications.search').input.safeParse({ query: '氯' }).success).toBe(true)
  expect(doctorSkill).toContain('`reference.medications.search` version 5')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const exactProductExample = commandLines(doctorSkill).find(line => line.startsWith('clinmesh reference medications search --product-id '))
  expect(exactProductExample).toBeDefined()
  expect(inspectExample(program, exactProductExample!).operation?.id).toBe('reference.medications.search')
  expect(getHisOperation('reference.medications.search').input.parse({ productId: 'synthetic-product-12' })).toEqual({ productId: 'synthetic-product-12', page: 1, pageSize: 20 })
  expect(pharmacySkill).toContain('routeCode')
  for (const reason of prescriptionConflictReasonSchema.options) {
    expect(hisOperationErrorSchema.parse({
      code: reason === 'PRESCRIPTION_MIXED_CATALOG_SOURCES' || reason === 'PRESCRIPTION_DOSAGE_NOT_ALLOWED' || reason === 'PRESCRIPTION_ROUTE_NOT_ALLOWED' ? 'CATALOG_CONFLICT' : 'WORKFLOW_CONFLICT',
      message: 'Synthetic prescription conflict',
      operationId: 'encounter.prescription.issue',
      outcome: 'definitely_not_sent',
      reason,
      retryable: false,
      type: 'conflict',
    }).reason).toBe(reason)
    expect(doctorSkill).toContain(reason)
    expect(workflowsRef).toContain(reason)
  }
})

it('功能检查示例绑定当前草稿和报告版本，不接受报告正文或素材标识', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const [path, id] of [
    ['doctor case examination-services list', 'doctor.case.examination-services.list'],
    ['encounter examination-request draft set', 'encounter.examination-request.draft.set'],
    ['encounter examination-request draft delete', 'encounter.examination-request.draft.delete'],
    ['encounter examination-request issue', 'encounter.examination-request.issue'],
    ['examination-request cancel', 'examination-request.cancel'],
    ['examination-request retry', 'examination-request.retry'],
    ['examination-report correct', 'examination-report.correct'],
    ['doctor case encounter-review get', 'doctor.case.encounter-review.read'],
    ['doctor case history search', 'doctor.case.history.search'],
    ['doctor case history read', 'doctor.case.history.read'],
  ]) {
    const line = commandLines(skill).find(line => line.startsWith('clinmesh ' + path + ' '))
    expect(line, path).toBeDefined()
    const inspected = inspectExample(program, line!)
    expect(inspected.operation?.id).toBe(id)
    if (id === 'examination-report.correct') {
      expect(inspected.operation?.risk).toBe('high-risk-write')
      expect(line!.split(/\s+/)).toContain('--yes')
    }
  }
  for (const [filename, id] of [
    ['examination-draft.json', 'encounter.examination-request.draft.set'],
    ['examination-correction.json', 'examination-report.correct'],
  ]) {
    const start = skill.indexOf('`' + filename + '`')
    const example = skill.slice(start).match(/```json\n([^]*?)\n```/)
    expect(example, filename).not.toBeNull()
    const input = JSON.parse(example![1]!)
    const operation = getHisOperation(id!)
    expect(operation.input.safeParse(input).success).toBe(true)
    expect(operation.input.safeParse({ ...input, impression: '正常' }).success).toBe(false)
    expect(operation.input.safeParse({ ...input, assetId: 'private-asset' }).success).toBe(false)
    expect(operation.input.safeParse({ ...input, expectedRequestVersion: undefined, expectedDraftVersion: undefined }).success).toBe(false)
  }
})

it('keeps clinical risk assessment, nursing vitals, and deterministic clinical score Skill examples aligned with contracts', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const inpatientSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')

  for (const [skill, path, id] of [
    [doctorSkill, 'catalog order-set-templates list', 'catalog.order-set-templates.list'],
    [doctorSkill, 'doctor case previsit get', 'outpatient.previsit.read'],
    [doctorSkill, 'doctor case clinical-scores get', 'doctor.case.clinical-scores.read'],
    [doctorSkill, 'doctor case clinical-fact-ledger get', 'doctor.case.clinical-fact-ledger.read'],
    [doctorSkill, 'doctor case clinical-fact-verification record', 'doctor.case.clinical-fact-verification.record'],
    [doctorSkill, 'doctor case guideline-topics get', 'doctor.case.guideline-topics.read'],
    [doctorSkill, 'doctor case order-set-drafts get', 'doctor.case.order-set-drafts.read'],
    [doctorSkill, 'encounter risk-assessment record', 'encounter.risk-assessment.record'],
    [inpatientSkill, 'inpatient record-vital-signs', 'inpatient.vital-signs.record'],
    [inpatientSkill, 'inpatient record-risk-assessment', 'inpatient.risk-assessment.record'],
    [inpatientSkill, 'inpatient clinical-scores', 'inpatient.clinical-scores.read'],
    [inpatientSkill, 'inpatient clinical-fact-ledger', 'inpatient.clinical-fact-ledger.read'],
    [inpatientSkill, 'inpatient clinical-fact-verification record', 'inpatient.clinical-fact-verification.record'],
    [inpatientSkill, 'inpatient guideline-topics', 'inpatient.guideline-topics.read'],
    [inpatientSkill, 'inpatient order-set-drafts', 'inpatient.order-set-drafts.read'],
  ] as const) {
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
  }

  expect(getHisOperation('inpatient.vital-signs.record').summary).toContain('INPATIENT_VITAL_SIGNS_CONFLICT')
  expect(getHisOperation('inpatient.risk-assessment.record').summary).toContain('INPATIENT_RISK_ASSESSMENT_CONFLICT')
  expect(inpatientSkill).toContain('INPATIENT_VITAL_SIGNS_CONFLICT')
  expect(inpatientSkill).toContain('INPATIENT_RISK_ASSESSMENT_CONFLICT')
  expect(getHisOperation('outpatient.previsit.read')).toMatchObject({
    cliPath: ['doctor', 'case', 'previsit', 'get'],
    mode: 'query',
    risk: 'read',
    roles: ['outpatient-doctor'],
    skill: 'clinmesh-doctor',
  })
  expect(doctorSkill).toContain('outpatient.previsit.read')
  expect(doctorSkill).toContain('handoff.visitFacts')
  expect(getHisOperation('outpatient.previsit.read').summary).toContain('冻结交接包')
  expect(doctorSkill).toContain('WORKFLOW_CONFLICT')

  const doctorJson = JSON.parse(doctorSkill.slice(doctorSkill.indexOf('`risk-assessment.json`')).match(/```json\n([^]*?)\n```/)![1]!)
  expect(getHisOperation('encounter.risk-assessment.record').input.safeParse(doctorJson).success).toBe(true)

  const inpatientTail = inpatientSkill.slice(inpatientSkill.indexOf('`vital-signs.json`'))
  const inpatientBlocks = [...inpatientTail.matchAll(/```json\n([^]*?)\n```/g)].map(match => JSON.parse(match[1]!))
  expect(getHisOperation('inpatient.vital-signs.record').input.safeParse(inpatientBlocks[0]).success).toBe(true)
  expect(getHisOperation('inpatient.risk-assessment.record').input.safeParse(inpatientBlocks[1]).success).toBe(true)

  for (const [skill, path, id] of [
    [doctorSkill, 'encounter clinical-quality get', 'encounter.clinical-quality.read'],
    [inpatientSkill, 'inpatient clinical-quality', 'inpatient.clinical-quality.read'],
  ] as const) {
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
  }
  const completionOverrideJson = JSON.parse(doctorSkill.slice(doctorSkill.indexOf('`completion-override.json`')).match(/```json\n([^]*?)\n```/)![1]!)
  expect(getHisOperation('encounter.complete').input.safeParse(completionOverrideJson).success).toBe(true)
  for (const code of ['CLINICAL_QUALITY_RED_LINE', 'CLINICAL_QUALITY_ALERT', 'RENAL_CREATININE_MISSING']) {
    expect(doctorSkill).toContain(code)
    expect(inpatientSkill).toContain(code)
  }

  expect(getHisOperation('catalog.clinical.read').version).toBe(4)
  expect(getHisOperation('inpatient.catalog.search').version).toBe(4)
  expect(getHisOperation('inpatient.clinical.catalog').version).toBe(5)
  for (const skill of [doctorSkill, inpatientSkill]) {
    expect(skill).toContain('packageInsert')
    expect(skill).not.toContain('合成教学参考，非真实上市产品法定说明书')
  }
})

it('认人隔离区 CLI 与 Skill 保留管理员/登记员边界及审计合同', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const registrationSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-registration/SKILL.md'), 'utf8')
  const administratorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  const listLine = commandLines(registrationSkill).find(item => item.startsWith('clinmesh identity-quarantine list'))
  expect(listLine).toBeDefined()
  expect(inspectExample(program, listLine!).operation).toMatchObject({
    id: 'identity-quarantine.list',
    mode: 'query',
    roles: ['administrator', 'registrar'],
    skill: 'clinmesh-registration',
  })

  const confirmLine = commandLines(registrationSkill).find(item => item.startsWith('clinmesh identity-quarantine confirm-merge '))
  expect(confirmLine).toBeDefined()
  const confirmOp = inspectExample(program, confirmLine!).operation!
  expect(confirmOp.id).toBe('identity-quarantine.confirm-merge')
  expect(confirmOp.roles).toEqual(['administrator', 'registrar'])
  expect(confirmOp.requirements).toEqual({ expectedVersions: false, idempotency: 'required' })

  const mergeJson = registrationSkill
    .slice(registrationSkill.indexOf('identity-quarantine confirm-merge'))
    .match(/```json\n([^]*?)\n```/)
  expect(mergeJson).toBeDefined()
  expect(confirmOp.input.parse(JSON.parse(mergeJson![1]!))).toMatchObject({
    candidateId: 'cand-1',
    decision: 'confirm-merge',
    targetPatientId: 'patient-1',
  })
  expect(administratorSkill).toContain('../clinmesh-registration/SKILL.md')
})

it('keeps concept vocabulary and disease-pack knowledge read-only Skill examples aligned with contracts', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const inpatientSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')

  for (const [skill, path, id] of [
    [doctorSkill, 'catalog concept-vocabulary get', 'catalog.concept-vocabulary.read'],
    [doctorSkill, 'doctor case disease-packs knowledge', 'doctor.case.disease-pack-knowledge.read'],
    [inpatientSkill, 'inpatient disease-packs knowledge', 'inpatient.disease-pack-knowledge.read'],
  ] as const) {
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
  }

  for (const skill of [doctorSkill, inpatientSkill]) {
    expect(skill).toContain('KNOWLEDGE_SNAPSHOT_NOT_FOUND')
    expect(skill).toContain('试用版')
    expect(skill).toContain('未经医生审核')
    expect(skill).not.toContain('未经医生检查，仅用于仿真')
    expect(skill).toContain('--recheck-latest')
    expect(skill).toContain('--include-retired')
  }

  // W5-1a v2 catalog fields and 422 archive/signature errors stay aligned between catalog summaries and skills
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const catalogPacksOp = getHisOperation('catalog.disease-packs.list')
  expect(catalogPacksOp.summary).toContain('formatVersion')
  expect(catalogPacksOp.summary).toContain('publisher')
  expect(catalogPacksOp.summary).toContain('trustLevel')
  expect(catalogPacksOp.summary).toContain('contentHash')
  expect(catalogPacksOp.summary).toContain('fingerprint')
  expect(doctorSkill).toContain('formatVersion')
  expect(doctorSkill).toContain('publisher')
  expect(doctorSkill).toContain('trustLevel')
  expect(doctorSkill).toContain('contentHash')
  const catalogLine = commandLines(doctorSkill).find(item => item === 'clinmesh catalog disease-packs list')
  expect(catalogLine).toBeDefined()
  expect(inspectExample(program, catalogLine!).operation?.id).toBe('catalog.disease-packs.list')

  for (const opId of ['admin.disease-packs.exam.run', 'admin.disease-packs.install'] as const) {
    const summary = getHisOperation(opId).summary
    expect(summary).toContain('PACK_ARCHIVE_REJECTED')
    expect(summary).toContain('PACK_SIGNATURE_INVALID')
  }
  expect(adminSkill).toContain('PACK_ARCHIVE_REJECTED')
  expect(adminSkill).toContain('PACK_SIGNATURE_INVALID')
  expect(adminSkill).toContain('pnpm disease-pack:check')
  for (const action of ['enable', 'disable'] as const) {
    const op = getHisOperation(`admin.disease-packs.${action}`)
    expect(op.identities).toEqual(['human'])
    expect(op.risk).toBe('high-risk-write')
    expect(op.roles).toEqual(['administrator'])
    const line = commandLines(adminSkill).find(line => line.startsWith(`clinmesh admin disease-packs ${action} `))!
    expect(inspectExample(program, line).operation?.id).toBe(op.id)
    expect(line).toContain('--yes')
    expect(adminSkill).toContain(`clinmesh command receipt get --operation-id ${op.id}`)
  }
  expect(adminSkill).toContain('expectedRevision')
  expect(adminSkill).toContain('PACK_ENABLEMENT_REV_CONFLICT')

  // W5-2a1 read-only degradation exposure stays synced across catalog summaries, skills, CLI examples, and schemas
  for (const opId of [
    'catalog.disease-packs.list',
    'doctor.case.disease-packs.read',
    'inpatient.disease-packs.read',
  ] as const) {
    expect(getHisOperation(opId).summary, opId).toContain('degradation')
  }
  expect(doctorSkill).toContain('degradation')
  expect(doctorSkill).toContain('doctor case disease-packs toggle')
  expect(inpatientSkill).toContain('degradation')
  expect(inpatientSkill).toContain('inpatient disease-packs toggle')
  for (const [skill, id] of [[doctorSkill, 'doctor.case.disease-packs.toggle'], [inpatientSkill, 'inpatient.disease-packs.toggle']] as const) {
    expect(skill).toContain('toggle 新写入必须传 `expectedVersion`（创建为 0），缺失或过期均返回 `PACK_BINDING_REV_CONFLICT`')
    expect(getHisOperation(id).summary).toContain('PACK_BINDING_REV_CONFLICT')
  }

  for (const [skill, path, id] of [
    [doctorSkill, 'doctor case disease-packs list', 'doctor.case.disease-packs.read'],
    [inpatientSkill, 'inpatient disease-packs list', 'inpatient.disease-packs.read'],
  ] as const) {
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${path} `))
    expect(line, path).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(id)
  }

  const sampleDegradation = {
    degraded: true as const,
    degradedAt: '2026-12-09T10:00:00+08:00',
    operators: [
      {
        degradedAt: '2026-12-09T10:00:00+08:00',
        operatorId: 'sample-op',
        operatorVersion: 1,
        reason: 'wall-clock-timeout' as const,
      },
    ],
  }
  const sampleCatalog = diseasePackCatalogListSchema.parse({
    items: [
      {
        contentHash: 'a'.repeat(64),
        degradation: sampleDegradation,
        fingerprint: 'a'.repeat(64),
        formatVersion: 2,
        id: 'coronary-cad',
        packType: 'full',
        publisher: 'clinmesh-official',
        specialty: 'cardiology',
        status: 'active',
        supportedTasks: ['acs-risk-stratification'],
        titleEn: 'Coronary Artery Disease',
        titleZh: '冠心病专病包',
        trustLevel: 'builtin',
        version: '1.0.0',
      },
    ],
  })
  expect(sampleCatalog.items[0]?.degradation?.degraded).toBe(true)

  const sampleEntryBase = {
    activationReason: 'trigger-matched' as const,
    activationStatus: 'active' as const,
    allowedTools: [],
    currentStageId: null,
    forbiddenActions: [],
    localizations: {},
    manualOverride: null,
    manualOverrideVersion: 0,
    matchedInapplicableIds: [],
    matchedInapplicables: [],
    matchedTriggerIds: [],
    matchedTriggers: [],
    packId: 'coronary-cad',
    packType: 'full' as const,
    readinessTasks: [],
    recognitionCard: null,
    specialty: 'cardiology',
    stages: [],
    status: 'active' as const,
    titleEn: 'Coronary Artery Disease',
    titleZh: '冠心病专病包',
    version: '1.0.0',
  }
  const sampleRuntime = diseasePackRuntimeBundleSchema.parse({
    evaluatedAt: '2026-12-09T10:00:00+08:00',
    packs: [{ ...sampleEntryBase, degradation: sampleDegradation }],
    subjectId: 'case-1',
    subjectKind: 'outpatient',
  })
  expect(sampleRuntime.packs[0]?.degradation?.operators[0]?.operatorId).toBe('sample-op')
  expect(diseasePackToggleResponseSchema.safeParse({
    commandId: 'cmd-1',
    data: { ...sampleEntryBase, degradation: sampleDegradation },
    idempotencyKey: 'idem-1',
    operationId: 'doctor.case.disease-packs.toggle',
    replayed: false,
    status: 'succeeded',
  }).success).toBe(false)
})

it('制品考卷 CLI 支持精确版本和判断时点，并诚实标识仓库未运行检查', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const line = commandLines(skill).find(item => item.startsWith('clinmesh admin disease-packs exam-run --pack-id') && item.includes('--pack-version'))
  expect(line).toBeDefined()
  const op = inspectExample(program, line!).operation!
  expect(op).toMatchObject({ id: 'admin.disease-packs.exam.run', version: 2, mode: 'query', risk: 'read', roles: ['administrator'] })
  expect(op.input.parse({ packId: 'independent-exam', packVersion: '1.2.3', asOf: '2026-12-10T08:00:00Z' })).toMatchObject({ packVersion: '1.2.3', asOf: '2026-12-10T08:00:00Z' })
  for (const token of ['artifacts', 'contentHash', 'gateVersion', 'checks', 'not-run', 'not-applicable', 'null', 'PACK_EXAM_FAILED', 'operatorChecks']) {
    expect(skill).toContain(token)
  }
  expect(op.summary).toContain('packVersion')
  expect(op.summary).toContain('not-run')
})

it('keeps readiness annotations, pending indications, and indication basis aligned between catalog summaries and skills', async () => {
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const inpatientSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const administratorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  expect(getHisOperation('doctor.case.disease-pack-tools.authorize').summary).toContain('readinessAnnotations')
  expect(getHisOperation('inpatient.disease-pack-tools.authorize').summary).toContain('readinessAnnotations')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('pendingIndications')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('pendingIndications')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('indicationBasis')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('ruleId')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('noteZh')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('latestResult')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('blockedAuditCount')
  expect(getHisOperation('doctor.case.clinical-prompts.read').summary).toContain('skippableItemCodes')
  expect(getHisOperation('doctor.case.clinical-prompts.dismiss').summary).toContain('expectedAuditId')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('indicationBasis')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('ruleId')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('noteZh')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('latestResult')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('blockedAuditCount')
  expect(getHisOperation('inpatient.clinical-prompts.read').summary).toContain('skippableItemCodes')
  expect(getHisOperation('inpatient.clinical-prompts.dismiss').summary).toContain('expectedAuditId')
  expect(getHisOperation('encounter.clinical-quality.read').summary).toContain('basis')
  expect(getHisOperation('encounter.clinical-quality.read').summary).toContain('ruleId')
  expect(getHisOperation('inpatient.clinical-quality.read').summary).toContain('basis')
  expect(getHisOperation('inpatient.clinical-quality.read').summary).toContain('ruleId')

  for (const skill of [doctorSkill, inpatientSkill]) {
    expect(skill).toContain('readinessAnnotations')
    expect(skill).toContain('pendingIndications')
    expect(skill).toContain('indicationBasis')
    expect(skill).toContain('ruleId')
    expect(skill).toContain('noteZh')
    expect(skill).toContain('latestResult')
    expect(skill).toContain('blockedAuditCount')
    expect(skill).toContain('skippableItemCodes')
    expect(skill).toContain('expectedAuditId')
  }

  expect(administratorSkill).toContain('activePacksRegressionPassed')
  expect(administratorSkill).not.toContain('coronaryRegressionPassed')
  expect(administratorSkill).not.toMatch(/\bAC\d+\b/)
})

it('keeps high-risk-write confirmation guidance in runtime Skills aligned with hisOperationCatalog and free of ghost IDs', async () => {
  const ghostIds = [
    'inpatient.orders.issue',
    'inpatient.orders.stop',
    'inpatient.medication.dispense',
    'inpatient.bed.assign',
  ]
  for (const skillName of expectedSkills) {
    const content = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    for (const ghostId of ghostIds) {
      expect(content, `${skillName} must not reference ghost ID ${ghostId}`).not.toContain(ghostId)
    }
  }

  const sharedSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8')
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const inpatientSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')
  const registrationSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-registration/SKILL.md'), 'utf8')
  const triageSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-triage/SKILL.md'), 'utf8')
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  for (const [name, content] of [
    ['clinmesh-shared', sharedSkill],
    ['clinmesh-doctor', doctorSkill],
    ['clinmesh-inpatient', inpatientSkill],
    ['clinmesh-registration', registrationSkill],
    ['clinmesh-triage', triageSkill],
    ['clinmesh-administrator', adminSkill],
  ] as const) {
    expect(content, `${name} should document high-risk-write`).toContain('high-risk-write')
    expect(content, `${name} should document --yes human CLI confirmation`).toContain('--yes')
  }

  expect(doctorSkill).not.toContain("而 `doctor.case.bedside-questionnaire.record` 与 `encounter.risk-assessment.record` 保持 `risk: 'write'`")
  for (const term of [
    'doctor.case.bedside-questionnaire.record',
    'encounter.risk-assessment.record',
  ]) {
    expect(doctorSkill, `clinmesh-doctor should document ${term}`).toContain(term)
  }

  expect(inpatientSkill).not.toContain('检查重试/已阅与体征/风险评估及床旁问答录入')
  for (const term of [
    'inpatient.investigation.acknowledge',
    'inpatient.vital-signs.record',
    'inpatient.risk-assessment.record',
    'inpatient.bedside-questionnaire.record',
  ]) {
    expect(inpatientSkill, `clinmesh-inpatient should document ${term}`).toContain(term)
  }

  for (const term of ['patient.create', 'registration.create']) {
    expect(registrationSkill, `clinmesh-registration should document ${term}`).toContain(term)
  }

  for (const opId of [
    'triage.record',
    'admin.laboratory-services.publish',
    'inpatient.order.issue',
    'inpatient.execution.dispense',
    'inpatient.charge.reverse',
    'inpatient.surgery.execute',
    'patient.create',
    'registration.create',
    'doctor.case.bedside-questionnaire.record',
    'encounter.risk-assessment.record',
    'inpatient.investigation.acknowledge',
    'inpatient.vital-signs.record',
    'inpatient.risk-assessment.record',
    'inpatient.bedside-questionnaire.record',
  ]) {
    expect(getHisOperation(opId).risk, opId).toBe('high-risk-write')
  }
})

it('documents sandbox evaluation-only Agent direct-write boundaries across all 8 non-FHIR Skills', async () => {
  const writeSkills = [
    'clinmesh-shared',
    'clinmesh-administrator',
    'clinmesh-registration',
    'clinmesh-triage',
    'clinmesh-doctor',
    'clinmesh-billing',
    'clinmesh-pharmacy',
    'clinmesh-inpatient',
  ] as const

  for (const skillName of writeSkills) {
    const content = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    expect(content, `${skillName} must mention evaluation Grant`).toContain('evaluation')
    expect(content, `${skillName} must mention sandbox world`).toContain('sandbox')
    expect(content, `${skillName} must mention OPERATION_IDENTITY_NOT_ALLOWED`).toContain('OPERATION_IDENTITY_NOT_ALLOWED')
    expect(content, `${skillName} must mention OPERATION_NOT_ALLOWED`).toContain('OPERATION_NOT_ALLOWED')
    expect(content, `${skillName} must mention AGENT_TOKEN_INVALID`).toContain('AGENT_TOKEN_INVALID')
  }

  for (const sandboxSkill of ['clinmesh-shared', 'clinmesh-administrator', 'clinmesh-registration', 'clinmesh-doctor'] as const) {
    const content = await readFile(resolve(import.meta.dirname, `../skills/${sandboxSkill}/SKILL.md`), 'utf8')
    expect(content, `${sandboxSkill} must mention OPERATION_WORLD_NOT_ALLOWED`).toContain('OPERATION_WORLD_NOT_ALLOWED')
  }

  const sharedSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8')
  const doctorSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const fhirSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-fhir/SKILL.md'), 'utf8')
  expect(sharedSkill).toContain('encounter.clinical-document.sign.cancel')
  expect(doctorSkill).toContain('encounter.clinical-document.sign.cancel')
  expect(doctorSkill).toContain('administrator `evaluation` Grant in `sandbox`')
  expect(doctorSkill).toContain('管理员在 `sandbox` 下的 `evaluation` Grant')
  expect(fhirSkill).not.toContain('OPERATION_IDENTITY_NOT_ALLOWED')

  // Verify tightened catalog invariants align with documented Skill rules
  const systemAllowedQueryIds = new Set([
    'inbound.sources.list',
    'inbound.dead-letters.list',
  ])
  const humanOnlyQueryIds = new Set([
    'evidence.document.list',
    'personal-item.list',
    'voice.ambient-scribe.read',
    'workspace.events',
    'admin.duty-roster.list',
    'admin.model-usage.feature-quotas.read',
  ])
  const systemAllowedWriteIds = new Set([
    'inbound.backfill.trigger',
    'inbound.dead-letter.retry',
  ])
  for (const operation of listHisOperations()) {
    if (systemAllowedQueryIds.has(operation.id)) {
      expect(operation.identities, operation.id).toEqual(['agent', 'human', 'system'])
    } else if (humanOnlyQueryIds.has(operation.id)) {
      expect(operation.identities, operation.id).toEqual(['human'])
    } else if (systemAllowedWriteIds.has(operation.id)) {
      expect(operation.identities, operation.id).toEqual(['human', 'system'])
    } else if (operation.id === 'clinical-changeset.propose' || operation.id === 'agent-action.propose') {
      expect(operation.identities, operation.id).toEqual(['agent'])
    } else if (operation.id === 'agent-write-approval.read' || operation.id === 'clinical-changeset.sign.preview') {
      expect(operation.identities, operation.id).toEqual(['human'])
    } else if (operation.mode === 'query' || operation.mode === 'preview' || operation.mode === 'propose') {
      expect(operation.identities, operation.id).toEqual(['agent', 'human'])
    } else if (operation.id === 'encounter.clinical-document.sign.cancel') {
      expect(operation.identities, operation.id).toEqual(['agent', 'human'])
    } else if (operation.id === 'outpatient.case.direct-intake' || operation.id === 'evidence.external-report.ingest') {
      expect(operation.identities, operation.id).toEqual(['human', 'system'])
    } else {
      expect(operation.identities, operation.id).toEqual(['human'])
    }
    if (operation.identities.includes('system')) {
      expect(operation.mode, operation.id).not.toBe('draft')
      expect(operation.risk, operation.id).not.toBe('high-risk-write')
    }
  }
})

it('documents optional default-off read-only code execution policy across all 6 clinical/shared Skills', async () => {
  const skillsWithExecutionPolicy = [
    'clinmesh-shared',
    'clinmesh-administrator',
    'clinmesh-doctor',
    'clinmesh-inpatient',
    'clinmesh-registration',
    'clinmesh-triage',
  ] as const

  for (const skillName of skillsWithExecutionPolicy) {
    const content = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    expect(content, `${skillName} should state read-only mode: 'query' boundary`).toContain("mode: 'query'")
    expect(content, `${skillName} should state default-off optional code execution`).toMatch(
      /disabled by default|默认关闭/,
    )
    expect(content, `${skillName} should not claim codemode sandbox is always-on`).not.toContain('codemode` 沙箱内嵌套调用')
  }
})

it('documents worldMode, purpose context fields, and CLI local 3-step pre-check (exit code 3) across Skills', async () => {
  const sharedSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8')
  for (const term of [
    'worldMode',
    'purpose',
    'OPERATION_WORLD_NOT_ALLOWED',
    'OPERATION_NOT_ALLOWED',
    'OPERATION_IDENTITY_NOT_ALLOWED',
    'Grant allowlist',
    'exit code `3`',
    'workspace.world_mode',
  ]) {
    expect(sharedSkill, `clinmesh-shared must document ${term}`).toContain(term)
  }

  for (const skillName of [
    'clinmesh-administrator',
    'clinmesh-registration',
    'clinmesh-triage',
    'clinmesh-doctor',
    'clinmesh-billing',
    'clinmesh-pharmacy',
    'clinmesh-inpatient',
  ] as const) {
    const content = await readFile(resolve(import.meta.dirname, `../skills/${skillName}/SKILL.md`), 'utf8')
    expect(content, `${skillName} must document worldMode local pre-check`).toContain('worldMode')
    expect(content, `${skillName} must document purpose local pre-check`).toContain('purpose')
    expect(content, `${skillName} must document allowlist local pre-check`).toMatch(/Grant allowlist|授权清单/)
    expect(content, `${skillName} must document exit code 3 local rejection`).toMatch(/exit code `3`|退出码 `3`/)
  }
})

it('documents local-ingestion.batch.ingest under clinmesh-administrator on /api/his/v1/local-ingestion/batches', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const ingestOp = getHisOperation('local-ingestion.batch.ingest')
  expect(ingestOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/local-ingestion/batches' })
  expect(ingestOp.risk).toBe('high-risk-write')
  expect(ingestOp.worlds).toEqual(['sandbox', 'live'])
  expect(ingestOp.skill).toBe('clinmesh-administrator')

  const ingestLine = commandLines(adminSkill).find(line => line.startsWith('clinmesh local-ingestion batch ingest'))
  expect(ingestLine).toBeDefined()
  expect(inspectExample(program, ingestLine!).operation?.id).toBe('local-ingestion.batch.ingest')
  expect(adminSkill).toContain('/api/his/v1/local-ingestion/batches')
  expect(adminSkill).not.toContain('/api/sim/v1/local-ingestion/batches')
})

it('documents MODULE_DISABLED recovery distinct from Grant or credential failures in clinmesh-shared', async () => {
  const sharedSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8')
  expect(sharedSkill).toContain('MODULE_DISABLED')
  expect(sharedSkill).toContain('HTTP `503`')
  expect(sharedSkill).toContain("outcome: 'definitely_not_sent'")
  expect(sharedSkill).toContain('do not request a new Grant')
})

it('documents workspace.clock.read in clinmesh-shared and reference-data catalog reads in clinmesh-administrator on /api/his/v1/reference-data/*', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [sharedSkill, adminSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8'),
  ])

  expect(getHisOperation('workspace.events')).toMatchObject({
    http: { method: 'GET', path: '/api/his/v1/workspace/events' }, identities: ['human'], skill: 'clinmesh-shared',
  })
  expect(sharedSkill).toContain('clinmesh operations schema workspace.events')
  const clockOp = getHisOperation('workspace.clock.read')
  expect(clockOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/workspace/clock' })
  expect(clockOp.skill).toBe('clinmesh-shared')
  expect(clockOp.worlds).toEqual(['sandbox', 'live'])
  expect(clockOp.ownerModule).toBe('kernel')
  const clockLine = commandLines(sharedSkill).find(line => line === 'clinmesh workspace clock get')
  expect(clockLine).toBeDefined()
  expect(inspectExample(program, clockLine!).operation?.id).toBe('workspace.clock.read')

  for (const [opId, path, cmdPrefix] of [
    ['reference.releases.list', '/api/his/v1/reference-data/releases', 'clinmesh reference releases list'],
    ['reference.offline-inventories.list', '/api/his/v1/reference-data/offline-inventories', 'clinmesh reference offline-inventories list'],
  ] as const) {
    const op = getHisOperation(opId)
    expect(op.http).toMatchObject({ method: 'GET', path })
    expect(op.http.path).toMatch(/^\/api\/his\/v1\/reference-data\//)
    expect(op.http.path).not.toMatch(/^\/api\/sim\/v1\/reference-data\//)
    expect(op.skill).toBe('clinmesh-administrator')
    expect(op.worlds).toEqual(['sandbox', 'live'])
    expect(op.ownerModule).toBe('hospital-catalog')

    const line = commandLines(adminSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(opId)
  }

  expect(adminSkill).not.toContain('/api/sim/v1/reference-data/')
})

it('documents mode: propose and the 5 hospital concept mapping operations across clinmesh-shared and clinmesh-administrator', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const sharedSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8')
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const inpatientSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8')

  expect(sharedSkill).toContain("mode: 'propose'")
  expect(sharedSkill).toContain('proposals (`mode: \'propose\'`)')

  const expectedExamples = [
    ['clinmesh catalog concept-mappings list --review-queue-only', 'catalog.concept-mappings.list', 'query', 'read'],
    ['clinmesh catalog concept-mappings propose --input @concept-mappings-propose.json --idempotency-key <key>', 'catalog.concept-mappings.propose', 'propose', 'write'],
    ['clinmesh catalog concept-mappings approve --input @concept-mappings-approve.json --idempotency-key <key> --yes', 'catalog.concept-mappings.approve', 'command', 'high-risk-write'],
    ['clinmesh catalog concept-mappings reject --input @concept-mappings-reject.json --idempotency-key <key> --yes', 'catalog.concept-mappings.reject', 'command', 'high-risk-write'],
    ['clinmesh catalog concept-mappings deprecate --input @concept-mappings-deprecate.json --idempotency-key <key> --yes', 'catalog.concept-mappings.deprecate', 'command', 'high-risk-write'],
  ] as const

  const lines = commandLines(adminSkill)
  for (const [example, opId, expectedMode, expectedRisk] of expectedExamples) {
    expect(lines, `Missing CLI example in clinmesh-administrator: ${example}`).toContain(example)
    const inspected = inspectExample(program, example)
    expect(inspected.operation?.id).toBe(opId)
    expect(inspected.operation?.mode).toBe(expectedMode)
    expect(inspected.operation?.risk).toBe(expectedRisk)
    expect(inspected.operation?.skill).toBe('clinmesh-administrator')
    expect(inspected.operation?.worlds).toEqual(['sandbox', 'live'])
  }

  expect(getHisOperation('catalog.concept-mappings.propose').identities).toEqual(['agent', 'human'])
  for (const reviewOpId of [
    'catalog.concept-mappings.approve',
    'catalog.concept-mappings.reject',
    'catalog.concept-mappings.deprecate',
  ] as const) {
    const op = getHisOperation(reviewOpId)
    expect(op.identities).toEqual(['human'])
    expect(op.roles).toEqual(['administrator'])
    expect(op.risk).toBe('high-risk-write')
  }

  expect(adminSkill).toContain('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')
  expect(adminSkill).toContain('CONCEPT_MAPPING_REVIEW_HUMAN_ONLY')
  expect(adminSkill).toContain('external-sync')
  expect(inpatientSkill).toContain('已批准的精确（`exact`）术语映射')
})

it('documents identity.staff-account.* under clinmesh-administrator and blocks all Agent calls (including sandbox evaluation Grants)', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  const listOp = getHisOperation('identity.staff-account.list')
  expect(listOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/identity/staff-accounts' })
  expect(listOp.risk).toBe('read')
  expect(listOp.roles).toEqual(['administrator'])
  expect(listOp.worlds).toEqual(['sandbox', 'live'])
  expect(listOp.skill).toBe('clinmesh-administrator')
  expect(listOp.ownerModule).toBe('identity')

  const createOp = getHisOperation('identity.staff-account.create')
  expect(createOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/identity/staff-accounts' })
  expect(createOp.risk).toBe('high-risk-write')
  expect(createOp.roles).toEqual(['administrator'])
  expect(createOp.identities).toEqual(['human'])
  expect(createOp.worlds).toEqual(['sandbox', 'live'])
  expect(createOp.skill).toBe('clinmesh-administrator')
  expect(createOp.ownerModule).toBe('identity')

  const listLine = commandLines(adminSkill).find(line => line.startsWith('clinmesh admin staff-accounts list'))
  expect(listLine).toBeDefined()
  expect(inspectExample(program, listLine!).operation?.id).toBe('identity.staff-account.list')

  const createLine = commandLines(adminSkill).find(line => line.startsWith('clinmesh admin staff-accounts create'))
  expect(createLine).toBeDefined()
  expect(createLine).toContain('--yes')
  expect(inspectExample(program, createLine!).operation?.id).toBe('identity.staff-account.create')

  expect(adminSkill).toContain('/api/his/v1/identity/staff-accounts')
  expect(adminSkill).toContain('/activate')
  expect(adminSkill).toContain('SHA-256')

  // Even an explicit sandbox evaluation Grant MUST be rejected locally by CLI policy at exit code 3
  // for all human-only no-agent-grant operations.
  for (const op of [
    createOp,
    getHisOperation('admin.integration-assessment.confirm'),
    getHisOperation('admin.model-usage.feature-quotas.read'),
    getHisOperation('admin.model-usage.feature-quotas.update'),
    getHisOperation('care-team.transfer'),
    getHisOperation('catalog.concept-mappings.approve'),
    getHisOperation('catalog.concept-mappings.reject'),
    getHisOperation('catalog.concept-mappings.deprecate'),
    getHisOperation('evidence.external-report.ingest'),
    getHisOperation('evidence.finding-link.record'),
    getHisOperation('evidence.finding-link.revoke'),
    getHisOperation('inbound.dead-letter.discard'),
    getHisOperation('outpatient.case.direct-intake'),
  ]) {
    for (const purpose of ['assist', 'evaluation'] as const) {
      let caught: unknown
      try {
        assertCliOperationPolicy({
          authMode: 'agent',
          grantOperationIds: [op.id],
          grantPurpose: purpose,
          operation: op,
          worldMode: 'sandbox',
        })
      } catch (error) {
        caught = error
      }
      expect(caught, `${op.id} (${purpose})`).toBeInstanceOf(CliProblem)
      expect((caught as CliProblem).exitCode, `${op.id} (${purpose})`).toBe(3)
      expect((caught as CliProblem).problem.code, `${op.id} (${purpose})`).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
    }
  }
})

it('门诊直入接诊与收费门禁策略示例在 clinmesh-doctor 与 clinmesh-billing Skill 中与操作目录保持同步', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [doctorSkill, billingSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-billing/SKILL.md'), 'utf8'),
  ])

  const line = commandLines(doctorSkill).find(item => item.startsWith('clinmesh outpatient case direct-intake '))
  expect(line).toBeDefined()
  const operation = inspectExample(program, line!).operation!
  expect(operation.id).toBe('outpatient.case.direct-intake')
  expect(operation.mode).toBe('command')
  expect(operation.risk).toBe('write')
  expect(operation.identities).toEqual(['human', 'system'])
  expect(operation.roles).toEqual(['outpatient-doctor'])
  expect(operation.skill).toBe('clinmesh-doctor')
  expect(operation.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })

  const example = doctorSkill.match(/`direct-intake\.json`[^]*?```json\n([^]*?)\n```/)
  expect(example).not.toBeNull()
  const input = JSON.parse(example![1]!)
  expect(operation.input.safeParse(input).success).toBe(true)
  expect(operation.input.safeParse({ ...input, patientVersion: undefined }).success).toBe(false)
  expect(operation.input.safeParse({ ...input, intakeSource: 'registrar' }).success).toBe(false)

  for (const term of [
    'outpatient.case.direct-intake',
    'external-sync',
    'targetPractitionerRoleId',
    'payment-gate-policy',
    '用药结论端口',
    '报告闭环扩展点',
  ]) {
    expect(doctorSkill, `clinmesh-doctor should document ${term}`).toContain(term)
  }
  for (const term of ['full-hospital', 'specialist-lite', 'required', 'external', 'waived']) {
    expect(billingSkill, `clinmesh-billing should document ${term}`).toContain(term)
  }
})

it('documents kernel inbound reliability operations, human-only high-risk discard, and backfill examples in clinmesh-administrator', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  for (const [cmdPrefix, opId, risk] of [
    ['clinmesh admin inbound sources list', 'inbound.sources.list', 'read'],
    ['clinmesh admin inbound dead-letters list ', 'inbound.dead-letters.list', 'read'],
    ['clinmesh admin inbound backfill trigger ', 'inbound.backfill.trigger', 'write'],
    ['clinmesh admin inbound dead-letters retry ', 'inbound.dead-letter.retry', 'write'],
    ['clinmesh admin inbound dead-letters discard ', 'inbound.dead-letter.discard', 'high-risk-write'],
  ] as const) {
    const line = commandLines(adminSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    const inspected = inspectExample(program, line!)
    expect(inspected.operation?.id).toBe(opId)
    expect(inspected.operation?.risk).toBe(risk)
    expect(inspected.operation?.ownerModule).toBe('kernel')
    expect(inspected.operation?.skill).toBe('clinmesh-administrator')
    if (opId === 'inbound.dead-letter.discard') {
      expect(line!.split(/\s+/)).toContain('--yes')
      expect(inspected.operation?.identities).toEqual(['human'])
    }
  }

  for (const opId of [
    'inbound.backfill.trigger',
    'inbound.dead-letter.retry',
    'inbound.dead-letter.discard',
  ] as const) {
    const receiptLine = commandLines(adminSkill).find(item => item.startsWith(`clinmesh command receipt get --operation-id ${opId} `))
    expect(receiptLine, opId).toBeDefined()
    expect(inspectExample(program, receiptLine!).operation?.id).toBe('command.receipt.get')
  }

  const backfillJsonMatch = adminSkill.match(/`inbound-backfill\.json`[^]*?```json\n([^]*?)\n```/)
  expect(backfillJsonMatch).not.toBeNull()
  const backfillInput = JSON.parse(backfillJsonMatch![1]!)
  const backfillOp = getHisOperation('inbound.backfill.trigger')
  expect(backfillOp.input.safeParse(backfillInput).success).toBe(true)
  expect(backfillOp.input.safeParse({ ...backfillInput, fromSequence: 5, toSequence: 2 }).success).toBe(false)

  for (const term of [
    'syncStatus',
    'payloadSha256',
    'DEAD_LETTER_ALREADY_CLOSED',
    'DEAD_LETTER_NOT_FOUND',
    'INBOUND_PORT_NOT_SUPPORTED',
    'resolvedByActorId',
  ]) {
    expect(adminSkill).toContain(term)
  }
})

it('documents admin.integration-assessment.* (query/propose/probe/confirm) in clinmesh-administrator with strict mode, risk, and policy checks', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  const expectedExamples = [
    ['clinmesh admin integration-assessment get', 'admin.integration-assessment.read', 'query', 'read'],
    ['clinmesh admin integration-assessment propose --input @integration-assessment-propose.json --idempotency-key <key>', 'admin.integration-assessment.propose', 'propose', 'write'],
    ['clinmesh admin integration-assessment probe --endpoint his-fhir --method GET --read-only-path /metadata --port-key diagnostic-report-feed --idempotency-key <key>', 'admin.integration-assessment.probe', 'propose', 'write'],
    ['clinmesh admin integration-assessment confirm --expected-draft-revision 1 --idempotency-key <key>', 'admin.integration-assessment.confirm', 'command', 'write'],
  ] as const

  const lines = commandLines(adminSkill)
  for (const [example, opId, expectedMode, expectedRisk] of expectedExamples) {
    expect(lines, `Missing CLI example in clinmesh-administrator: ${example}`).toContain(example)
    const inspected = inspectExample(program, example)
    expect(inspected.operation?.id).toBe(opId)
    expect(inspected.operation?.mode).toBe(expectedMode)
    expect(inspected.operation?.risk).toBe(expectedRisk)
    expect(inspected.operation?.skill).toBe('clinmesh-administrator')
    expect(inspected.operation?.ownerModule).toBe('data-governance')
    expect(inspected.operation?.roles).toEqual(['administrator'])
    expect(inspected.operation?.worlds).toEqual(['sandbox', 'live'])
  }

  for (const opId of ['admin.integration-assessment.propose', 'admin.integration-assessment.probe'] as const) {
    const op = getHisOperation(opId)
    expect(op.identities).toEqual(['agent', 'human'])
    for (const worldMode of ['sandbox', 'live'] as const) {
      expect(() => assertCliOperationPolicy({
        authMode: 'agent',
        grantOperationIds: [opId],
        grantPurpose: 'assist',
        operation: op,
        worldMode,
      })).not.toThrow()
    }
  }

  const confirmOp = getHisOperation('admin.integration-assessment.confirm')
  expect(confirmOp.identities).toEqual(['human'])
  for (const worldMode of ['sandbox', 'live'] as const) {
    let caught: unknown
    try {
      assertCliOperationPolicy({
        authMode: 'agent',
        grantOperationIds: ['admin.integration-assessment.confirm'],
        grantPurpose: 'assist',
        operation: confirmOp,
        worldMode,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CliProblem)
    expect((caught as CliProblem).exitCode).toBe(3)
    expect((caught as CliProblem).problem.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
  }

  for (const code of [
    'PROBE_ENDPOINT_NOT_ALLOWLISTED',
    'PROBE_REDIRECT_NOT_ALLOWLISTED',
    'PROBE_SSRF_BLOCKED',
    'DEPLOYMENT_POLICY_DISABLED',
    'INTEGRATION_ASSESSMENT_DRAFT_NOT_FOUND',
    'INTEGRATION_ASSESSMENT_DRAFT_CONFLICT',
  ]) {
    expect(adminSkill).toContain(code)
  }
})

it('documents external-report ingestion, patient fact ledger, and cross-period finding-link operations under clinmesh-administrator and clinmesh-doctor', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [adminSkill, doctorSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
  ])

  const ingestOp = getHisOperation('evidence.external-report.ingest')
  expect(ingestOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/evidence/external-reports/ingest' })
  expect(ingestOp.risk).toBe('write')
  expect(ingestOp.identities).toEqual(['human', 'system'])
  expect(ingestOp.ownerModule).toBe('clinical-evidence')
  expect(ingestOp.skill).toBe('clinmesh-administrator')

  const listOp = getHisOperation('evidence.external-report.list')
  expect(listOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/evidence/external-reports' })
  expect(listOp.risk).toBe('read')
  expect(listOp.ownerModule).toBe('clinical-evidence')
  expect(listOp.skill).toBe('clinmesh-administrator')

  for (const [opId, cmdPrefix] of [
    ['evidence.external-report.ingest', 'clinmesh evidence external-report ingest'],
    ['evidence.external-report.list', 'clinmesh evidence external-report list'],
  ] as const) {
    const line = commandLines(adminSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(opId)
  }
  expect(adminSkill).toContain('EXTERNAL_REPORT_IDEMPOTENCY_CONFLICT')
  expect(adminSkill).toContain('EXTERNAL_REPORT_DOCUMENT_CONFLICT')
  expect(adminSkill).toContain('PATIENT_SCOPE_REQUIRED')
  expect(listOp.input.safeParse({ limit: 100, offset: 0 }).success).toBe(true)
  expect(listOp.input.safeParse({ limit: 101 }).success).toBe(false)

  const patientLedgerOp = getHisOperation('evidence.patient.clinical-fact-ledger.read')
  expect(patientLedgerOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/patients/:patientId/clinical-fact-ledger' })
  expect(patientLedgerOp.risk).toBe('read')
  expect(patientLedgerOp.ownerModule).toBe('clinical-evidence')
  expect(patientLedgerOp.skill).toBe('clinmesh-doctor')

  const findingListOp = getHisOperation('evidence.finding-link.list')
  expect(findingListOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/patients/:patientId/finding-links' })
  expect(findingListOp.risk).toBe('read')
  expect(findingListOp.skill).toBe('clinmesh-doctor')
  expect(findingListOp.input.safeParse({ patientId: 'pat-1', limit: 100, offset: 0 }).success).toBe(true)
  expect(findingListOp.input.safeParse({ patientId: 'pat-1', limit: 101 }).success).toBe(false)
  expect(doctorSkill).toContain('FINDING_REFERENCE_INVALID_STATUS')

  const findingRecordOp = getHisOperation('evidence.finding-link.record')
  expect(findingRecordOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/patients/:patientId/finding-links' })
  expect(findingRecordOp.risk).toBe('high-risk-write')
  expect(findingRecordOp.identities).toEqual(['human'])
  expect(findingRecordOp.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
  expect(findingRecordOp.skill).toBe('clinmesh-doctor')

  const findingRevokeOp = getHisOperation('evidence.finding-link.revoke')
  expect(findingRevokeOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/patients/:patientId/finding-links/:linkId/revoke' })
  expect(findingRevokeOp.risk).toBe('high-risk-write')
  expect(findingRevokeOp.identities).toEqual(['human'])
  expect(findingRevokeOp.roles).toEqual(['outpatient-doctor', 'inpatient-doctor'])
  expect(findingRevokeOp.skill).toBe('clinmesh-doctor')

  for (const [opId, cmdPrefix] of [
    ['evidence.patient.clinical-fact-ledger.read', 'clinmesh evidence patient clinical-fact-ledger get'],
    ['evidence.finding-link.list', 'clinmesh evidence finding-link list'],
    ['evidence.finding-link.record', 'clinmesh evidence finding-link record'],
    ['evidence.finding-link.revoke', 'clinmesh evidence finding-link revoke'],
  ] as const) {
    const line = commandLines(doctorSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(opId)
  }
})

it('自报事实无就诊采信目录与医生、住院 Skill 命令保持一致，草稿引用独立于 FHIR 引用', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const operation = getHisOperation('evidence.patient.clinical-fact-verification.record')
  expect(operation).toMatchObject({ ownerModule: 'clinical-evidence', skill: 'clinmesh-doctor', mode: 'command', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'] })
  expect(operation.http).toMatchObject({ method: 'POST', path: '/api/his/v1/patients/:patientId/clinical-fact-verifications' })
  for (const id of [operation.id, 'doctor.case.clinical-fact-verification.record', 'inpatient.clinical-fact-verification.record']) {
    const verification = getHisOperation(id)
    expect(() => assertCliOperationPolicy({ authMode: 'human', operation: verification, worldMode: 'sandbox' })).not.toThrow()
    for (const grantPurpose of ['assist', 'evaluation'] as const) {
      expect(() => assertCliOperationPolicy({ authMode: 'agent', operation: verification, worldMode: 'sandbox',
        grantOperationIds: [id], grantPurpose })).toThrow(/not allowed for .* Agent Grants/)
    }
  }
  const valid = { patientId: 'p', subjectKind: 'patient', subjectId: 'p', factId: 'fact-1', expectedSourceVersion: '1' }
  expect(operation.input.safeParse(valid).success).toBe(true)
  expect(operation.input.safeParse({ ...valid, expectedSourceVersion: undefined }).success).toBe(false)
  for (const skill of ['clinmesh-doctor', 'clinmesh-inpatient']) {
    const text = await readFile(resolve(import.meta.dirname, `../skills/${skill}/SKILL.md`), 'utf8')
    const line = skill === 'clinmesh-inpatient'
      ? text.match(/`(clinmesh evidence patient clinical-fact-verification record [^`]+)`/)?.[1]
      : commandLines(text).find(line => line.startsWith('clinmesh evidence patient clinical-fact-verification record '))
    expect(line).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(operation.id)
    expect(text).toContain('reportedFactReferences')
    expect(text).toContain('sourceVersion')
    expect(text).toContain('CLINICAL_FACT_VERSION_CONFLICT')
    expect(text).toContain('HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS')
  }
  const propose = getHisOperation('clinical-changeset.propose')
  expect(propose.input.safeParse({ subjectKind: 'outpatient', subjectId: 'case', expectedRev: 0, turnId: 'turn',
    proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '患者陈述',
      reportedFactReferences: [{ factId: 'fact-1', sourceReference: 'Previsit/round-1', sourceVersion: '1' }] }] }] }).success).toBe(true)
})

it('documents care-team.list and care-team.transfer in clinmesh-doctor and clinmesh-inpatient with strict human outpatient-doctor transfer policy', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [doctorSkill, inpatientSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8'),
  ])

  const listOp = getHisOperation('care-team.list')
  expect(listOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/care-team/assignments' })
  expect(listOp.mode).toBe('query')
  expect(listOp.risk).toBe('read')
  expect(listOp.identities).toEqual(['agent', 'human'])
  expect(listOp.roles).toEqual(['outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'followup-nurse'])
  expect(listOp.ownerModule).toBe('identity')
  expect(listOp.worlds).toEqual(['sandbox', 'live'])

  const transferOp = getHisOperation('care-team.transfer')
  expect(transferOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/care-team/actions/transfer' })
  expect(transferOp.mode).toBe('command')
  expect(transferOp.risk).toBe('high-risk-write')
  expect(transferOp.identities).toEqual(['human'])
  expect(transferOp.roles).toEqual(['outpatient-doctor'])
  expect(transferOp.ownerModule).toBe('identity')
  expect(transferOp.requirements).toEqual({ expectedVersions: false, idempotency: 'required' })
  expect(transferOp.worlds).toEqual(['sandbox', 'live'])

  const doctorListLines = commandLines(doctorSkill).filter(item => item.startsWith('clinmesh care-team list '))
  expect(doctorListLines).toEqual([
    'clinmesh care-team list --subject-kind outpatient --subject-id <case-id>',
    'clinmesh care-team list --subject-kind diagnostic-closure --subject-id <closure-id>',
    'clinmesh care-team list --subject-kind care-plan --subject-id <care-plan-id>',
  ])
  for (const listLine of doctorListLines) {
    expect(inspectExample(program, listLine).operation?.id).toBe('care-team.list')
  }

  // 校验 care-team.list 输出合同覆盖 5 个纵向新来源取值并拒绝未知来源
  for (const [subjectKind, teamRole, practitionerRoleId, sourceKind] of [
    ['diagnostic-closure', 'outpatient-attending', 'pr-doc-1', 'diagnostic-closure-open'],
    ['diagnostic-closure', 'outpatient-attending', 'pr-doc-1', 'orphan-claim'],
    ['care-plan', 'followup-nurse', 'pr-nurse-1', 'care-plan-activation'],
    ['care-plan', 'followup-nurse', 'pr-nurse-1', 'followup-claim'],
    ['diagnostic-closure', 'unit-pool', null, 'escalation-pool'],
  ] as const) {
    expect(listOp.output.safeParse({
      subjectKind,
      subjectId: 'subj-1',
      assignments: [{
        assignmentId: 'assign-1',
        patientId: 'pat-1',
        subjectKind,
        subjectId: 'subj-1',
        teamRole,
        organizationId: 'dept-cardiology',
        locationId: null,
        practitionerRoleId,
        status: 'active',
        readonlyUntil: null,
        sourceKind,
        sourceReference: null,
        transferredFromPractitionerRoleId: null,
        assignedByActorId: 'actor-outpatient-doctor',
        assignedAt: '2026-12-09T08:00:00.000Z',
        endedAt: null,
      }],
    }).success, `care-team.list output should accept ${sourceKind}`).toBe(true)
  }
  expect(listOp.output.safeParse({
    subjectKind: 'diagnostic-closure',
    subjectId: 'subj-1',
    assignments: [{
      assignmentId: 'assign-bad',
      patientId: 'pat-1',
      subjectKind: 'diagnostic-closure',
      subjectId: 'subj-1',
      teamRole: 'outpatient-attending',
      organizationId: 'dept-cardiology',
      locationId: null,
      practitionerRoleId: 'pr-doc-1',
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'unknown-source',
      sourceReference: null,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: 'actor-outpatient-doctor',
      assignedAt: '2026-12-09T08:00:00.000Z',
      endedAt: null,
    }],
  }).success).toBe(false)

  const transferLine = commandLines(doctorSkill).find(item => item.startsWith('clinmesh care-team transfer '))
  expect(transferLine).toBeDefined()
  expect(transferLine!.split(/\s+/)).toContain('--yes')
  expect(inspectExample(program, transferLine!).operation?.id).toBe('care-team.transfer')

  const receiptLine = commandLines(doctorSkill).find(item => item.startsWith('clinmesh command receipt get --operation-id care-team.transfer '))
  expect(receiptLine).toBeDefined()
  expect(inspectExample(program, receiptLine!).operation?.id).toBe('command.receipt.get')

  const transferExample = doctorSkill.match(/`care-team-transfer\.json`[^]*?```json\n([^]*?)\n```/)
  expect(transferExample).not.toBeNull()
  const transferInput = JSON.parse(transferExample![1]!)
  expect(transferOp.input.safeParse(transferInput).success).toBe(true)
  expect(transferOp.input.safeParse({ ...transferInput, subjectKind: 'inpatient' }).success).toBe(false)
  expect(transferOp.input.safeParse({ ...transferInput, expectedAssignmentId: undefined }).success).toBe(false)

  const inpatientInlineMatch = inpatientSkill.match(/`(clinmesh care-team list --subject-kind inpatient --subject-id <admission-id>)`/)
  expect(inpatientInlineMatch).not.toBeNull()
  expect(inspectExample(program, inpatientInlineMatch![1]!).operation?.id).toBe('care-team.list')

  for (const term of [
    'CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE',
    'CARE_TEAM_ASSIGNMENT_CONFLICT',
    'CHANGESET_EXECUTING',
    'handed-off-readonly',
    'outpatient_case_responsibility',
    'diagnostic-closure-open',
    'orphan-claim',
    'care-plan-activation',
    'followup-claim',
    'escalation-pool',
    'backup-doctor',
  ]) {
    expect(doctorSkill, `clinmesh-doctor should document ${term}`).toContain(term)
  }
  expect(inpatientSkill).toContain('care-team.list')
  expect(inpatientSkill).toContain('care-team.transfer')
  expect(inpatientSkill).toContain('handed-off-readonly')
})

it('documents admin.model-usage.feature-quotas.{read,update} in clinmesh-administrator with human-only policy and payload drift checks', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const adminSkill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')

  const expectedExamples = [
    ['clinmesh admin model-usage feature-quotas get', 'admin.model-usage.feature-quotas.read', 'query', 'read'],
    ['clinmesh admin model-usage feature-quotas update --input @feature-quota-update.json --idempotency-key <key>', 'admin.model-usage.feature-quotas.update', 'command', 'write'],
  ] as const

  const lines = commandLines(adminSkill)
  for (const [example, opId, expectedMode, expectedRisk] of expectedExamples) {
    expect(lines, `Missing CLI example in clinmesh-administrator: ${example}`).toContain(example)
    const inspected = inspectExample(program, example)
    expect(inspected.operation?.id).toBe(opId)
    expect(inspected.operation?.mode).toBe(expectedMode)
    expect(inspected.operation?.risk).toBe(expectedRisk)
    expect(inspected.operation?.roles).toEqual(['administrator'])
    expect(inspected.operation?.identities).toEqual(['human'])
    expect(inspected.operation?.worlds).toEqual(['sandbox', 'live'])
    expect(inspected.operation?.ownerModule).toBe('agent-runtime')
    expect(inspected.operation?.skill).toBe('clinmesh-administrator')
  }

  const receiptLine = lines.find(line => line.startsWith('clinmesh command receipt get --operation-id admin.model-usage.feature-quotas.update '))
  expect(receiptLine).toBeDefined()
  expect(inspectExample(program, receiptLine!).operation?.id).toBe('command.receipt.get')

  const exampleMatch = adminSkill.match(/`feature-quota-update\.json`[^]*?```json\n([^]*?)\n```/)
  expect(exampleMatch).not.toBeNull()
  const parsedExample = JSON.parse(exampleMatch![1]!)
  const updateOp = getHisOperation('admin.model-usage.feature-quotas.update')
  expect(updateOp.input.safeParse(parsedExample).success).toBe(true)
  expect(updateOp.input.safeParse({ ...parsedExample, concurrencyLimit: 0 }).success).toBe(false)
  expect(updateOp.input.safeParse({ ...parsedExample, expectedVersion: undefined }).success).toBe(false)

  for (const term of [
    'MODEL_CONCURRENCY_LIMIT',
    'MODEL_BACKGROUND_SHARE_LIMIT',
    'EXPECTED_VERSION_CONFLICT',
    'backgroundSharePercent',
    'previsit_intake',
    'followup_agent',
    'clinical_digest',
    'background_draft',
    'external_document_extraction',
  ]) {
    expect(adminSkill).toContain(term)
  }
})

it('W4-8a 计划示例仅供有权的人类和智能体查询', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const [action, field] of [['read', 'plan'], ['list', 'patient']]) {
    const line = `clinmesh longitudinal care-plan ${action} --${field}-id <${field}-id>`
    expect(commandLines(skill)).toContain(line)
    expect(inspectExample(program, line).operation).toMatchObject({ id: `longitudinal.care-plan.${action}`,
      identities: ['agent', 'human'], roles: ['outpatient-doctor', 'followup-nurse'], risk: 'read' })
  }
})

it('W4-9a 随访工作项 Skill 示例与操作目录及人类本人约束保持同步', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-followup/SKILL.md'), 'utf8')
  const lines = commandLines(skill)
  for (const [action, flag] of [['list', '--patient-id <patient-id>'], ['read', '--work-item-id <work-item-id>']] as const) {
    const line = `clinmesh longitudinal work-item ${action} ${flag}`
    expect(lines).toContain(line)
    expect(inspectExample(program, line).operation).toMatchObject({
      id: `longitudinal.work-item.${action}`,
      skill: 'clinmesh-followup',
      ownerModule: 'longitudinal-care',
      identities: ['agent', 'human'],
      roles: ['outpatient-doctor', 'followup-nurse'],
      mode: 'query',
      risk: 'read',
    })
  }
  const outreachLine = 'clinmesh longitudinal work-item outreach list --work-item-id <work-item-id>'
  expect(lines).toContain(outreachLine)
  expect(inspectExample(program, outreachLine).operation).toMatchObject({
    id: 'longitudinal.work-item.outreach.list',
    skill: 'clinmesh-followup',
    ownerModule: 'longitudinal-care',
    identities: ['agent', 'human'],
    roles: ['outpatient-doctor', 'followup-nurse'],
    mode: 'query',
    risk: 'read',
  })
  for (const action of ['claim', 'record-contact', 'escalate', 'resolve'] as const) {
    const line = lines.find(entry => entry.startsWith(`clinmesh longitudinal work-item ${action} `))
    expect(line, `missing example for ${action}`).toBeDefined()
    const inspected = inspectExample(program, line!)
    expect(inspected.operation).toMatchObject({
      id: `longitudinal.work-item.${action}`,
      skill: 'clinmesh-followup',
      ownerModule: 'longitudinal-care',
      identities: ['human'],
      roles: ['followup-nurse', 'outpatient-doctor'],
      mode: 'command',
      risk: 'write',
    })
    const inputMatch = line!.match(/--input '([^']+)'/)
    expect(inputMatch).not.toBeNull()
    const parsedInput = { workItemId: 'work-item-synthetic-1', ...JSON.parse(inputMatch![1]!) }
    expect(inspected.operation!.input.safeParse(parsedInput).success).toBe(true)
  }
  for (const term of [
    'WORK_ITEM_IN_PERSON_REQUIRED',
    'WORK_ITEM_INCOMPLETE_REPLY',
    'WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED',
    'CARE_PLAN_PATIENT_DECEASED',
    'PATIENT_CHANNEL_OPTED_OUT',
    'followup-claim',
  ]) {
    expect(skill).toContain(term)
  }
})

it('闭环动作组编辑预演签批示例绑定人类医生命令', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const stage of ['edit', 'preview', 'apply']) {
    const line = `clinmesh longitudinal action ${stage} --input @closure-${stage}.json --idempotency-key <key>`
    expect(commandLines(skill)).toContain(line)
    expect(inspectExample(program, line).operation).toMatchObject({ id: `longitudinal.action.${stage}`,
      identities: ['human'], roles: ['outpatient-doctor'], risk: 'high-risk-write',
      requirements: { expectedVersions: true, idempotency: 'required' } })
  }
})

it('W4-7b 闭环写命令只供门诊医生本人使用，示例绑定操作与幂等键', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const follow = getHisOperation('longitudinal.closure.abnormal-followup')
  const example = skill.match(/未建环申请示例 `([^`]+)`/)
  expect(example).not.toBeNull()
  const input = JSON.parse(example![1]!)
  expect(follow.input.parse(input)).toEqual({ patientId: 'synthetic-patient', serviceRequestId: 'synthetic-order', reportId: 'synthetic-report', reportVersion: 1, priority: 'high' })
  expect(follow.input.safeParse({ ...input, closureId: 'other' }).success).toBe(false)
  expect(follow.summary).toContain('serviceRequestId')
  expect(getHisOperation('longitudinal.closure.issue-external').summary).toContain('原输入和原键恢复回执')
  expect(skill).toContain('原输入和原键恢复已签发的外送回执')
  for (const verb of ['claim-orphan', 'abnormal-followup', 'issue-external', 'return-visit'] as const) {
    const operation = getHisOperation(`longitudinal.closure.${verb}`)
    const line = `clinmesh longitudinal closure ${verb} --input @${verb}.json --idempotency-key <key>${verb === 'issue-external' ? ' --yes' : ''}`
    expect(commandLines(skill)).toContain(line)
    expect(inspectExample(program, line).operation?.id).toBe(operation.id)
    expect(operation).toMatchObject({ ownerModule: 'longitudinal-care', identities: ['human'], roles: ['outpatient-doctor'],
      requirements: { idempotency: 'required' }, risk: verb === 'issue-external' ? 'high-risk-write' : 'write' })
  }
})

it('闭环逐版复核示例仅绑定人类医生高风险命令', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const line = 'clinmesh longitudinal closure review --input @closure-review.json --idempotency-key <key>'
  expect(commandLines(skill)).toContain(line)
  expect(inspectExample(program, line).operation).toMatchObject({
    id: 'longitudinal.closure.review', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor'],
    requirements: { expectedVersions: true, idempotency: 'required' },
  })
})

it('检查结果闭环示例绑定纵向模块只读操作与查询参数', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  for (const [verb, flag] of [['list', 'patient-id'], ['read', 'closure-id']] as const) {
    const op = getHisOperation(`longitudinal.closure.${verb}`)
    expect(op.ownerModule).toBe('longitudinal-care')
    expect(op.risk).toBe('read')
    expect(op.cliPath).toEqual(['longitudinal', 'closure', verb])
    const line = `clinmesh longitudinal closure ${verb} --${flag} <${flag}>`
    expect(commandLines(skill)).toContain(line)
    expect(inspectExample(program, line).operation?.id).toBe(op.id)
  }
})

it('documents clinical-changeset read/propose/edit/adopt/dismiss/sign.preview/sign/recover across clinmesh-doctor and clinmesh-inpatient with valid examples and error contracts', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [doctorSkill, inpatientSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8'),
  ])

  const expectedOps = [
    { id: 'clinical-changeset.read', mode: 'query', risk: 'read', identities: ['agent', 'human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'none', cmdPrefix: 'clinmesh clinical-changeset read ' },
    { id: 'clinical-changeset.propose', mode: 'propose', risk: 'write', identities: ['agent'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset propose ' },
    { id: 'clinical-changeset.edit', mode: 'draft', risk: 'write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset edit ' },
    { id: 'clinical-changeset.adopt', mode: 'draft', risk: 'write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset adopt ' },
    { id: 'clinical-changeset.dismiss', mode: 'draft', risk: 'write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset dismiss ' },
    { id: 'clinical-changeset.restore', mode: 'draft', risk: 'write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset restore ' },
    { id: 'clinical-changeset.sign.preview', mode: 'preview', risk: 'read', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'none', cmdPrefix: 'clinmesh clinical-changeset sign preview ' },
    { id: 'clinical-changeset.sign', mode: 'command', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset sign commit ' },
    { id: 'clinical-changeset.recover', mode: 'command', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor', 'inpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset recover ' },
    { id: 'clinical-changeset.directive.acknowledge', mode: 'command', risk: 'high-risk-write', identities: ['human'], roles: ['outpatient-doctor'], idempotency: 'required', cmdPrefix: 'clinmesh clinical-changeset directive acknowledge ' },
  ] as const

  for (const spec of expectedOps) {
    const op = getHisOperation(spec.id)
    expect(op.ownerModule, spec.id).toBe('clinical-proposal')
    expect(op.mode, spec.id).toBe(spec.mode)
    expect(op.risk, spec.id).toBe(spec.risk)
    expect(op.identities, spec.id).toEqual(spec.identities)
    expect(op.roles, spec.id).toEqual(spec.roles)
    expect(op.worlds, spec.id).toEqual(['sandbox', 'live'])
    expect(op.requirements.idempotency, spec.id).toBe(spec.idempotency)

    const line = commandLines(doctorSkill).find(item => item.startsWith(spec.cmdPrefix))
    expect(line, spec.id).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(spec.id)

    if (spec.idempotency === 'required') {
      const receiptLine = commandLines(doctorSkill).find(
        item => item.startsWith(`clinmesh command receipt get --operation-id ${spec.id} `),
      )
      expect(receiptLine, `receipt lookup for ${spec.id}`).toBeDefined()
      expect(inspectExample(program, receiptLine!).operation?.id).toBe('command.receipt.get')
    }
  }

  for (const text of [getHisOperation('clinical-changeset.edit').summary, doctorSkill, inpatientSkill]) {
    expect(text).toContain('adoptedFromDraftId')
    expect(text).toContain('独立手写不采纳')
  }
  const preview = getHisOperation('clinical-changeset.sign.preview')
  const sign = getHisOperation('clinical-changeset.sign')
  expect(preview.summary).toContain('服务端预演基线')
  expect(sign.requirements.expectedVersions).toBe(false)
  for (const text of [sign.summary, doctorSkill]) {
    expect(text).toContain('confirmReportReview')
    expect(text).toContain('reportReview')
    expect(text).toContain('服务端预演基线')
    expect(text).toMatch(/expectedVersions.{0,12}省略.{0,8}完整回显/)
    expect(text).toMatch(/空表、缺键、增键或改值.{0,20}CHANGESET_PREVIEW_STALE/)
    expect(text).toMatch(/EXPECTED_VERSION_CONFLICT.{0,60}重新预演.{0,40}payloadDigest.{0,20}previewDigest/)
  }

  for (const [fileLabel, opId] of [
    ['changeset-propose.json', 'clinical-changeset.propose'],
    ['changeset-edit.json', 'clinical-changeset.edit'],
    ['changeset-adopt.json', 'clinical-changeset.adopt'],
    ['changeset-dismiss.json', 'clinical-changeset.dismiss'],
    ['changeset-restore.json', 'clinical-changeset.restore'],
    ['changeset-sign-preview.json', 'clinical-changeset.sign.preview'],
    ['changeset-sign.json', 'clinical-changeset.sign'],
    ['changeset-recover.json', 'clinical-changeset.recover'],
    ['changeset-directive-ack.json', 'clinical-changeset.directive.acknowledge'],
  ] as const) {
    const escaped = fileLabel.replaceAll('.', '\\.')
    const match = doctorSkill.match(new RegExp(`\`${escaped}\`[^]*?\`\`\`json\\n([^]*?)\\n\`\`\``))
    expect(match, `JSON example for ${fileLabel}`).not.toBeNull()
    const parsedInput = JSON.parse(match![1]!)
    expect(getHisOperation(opId).input.safeParse(parsedInput).success, fileLabel).toBe(true)
    if (opId === 'clinical-changeset.propose') {
      for (const text of [doctorSkill, inpatientSkill, getHisOperation(opId).summary]) {
        expect(text).toMatch(/新提议.{0,30}409 CHANGESET_REV_CONFLICT.{0,30}更换 `?draftId`?.{0,20}新幂等键/)
        expect(text).toMatch(/rowId.{0,30}400 CHANGESET_INVALID_FIELD_PATH/)
      }
      for (const prefix of ['clinicalNote.', 'diagnosis.', 'investigation.', 'prescription.', 'medicationConclusion.']) {
        expect(doctorSkill).toContain(prefix)
        expect(getHisOperation(opId).summary).toContain(prefix)
      }
      for (const prefix of ['inpatientOrder.', 'inpatientDischarge.']) {
        expect(inpatientSkill).toContain(prefix)
        expect(getHisOperation(opId).summary).toContain(prefix)
      }
      expect(doctorSkill).toContain('instructions')
      expect(doctorSkill).toContain('sourceProcedures[].sourceReference')
      expect(doctorSkill).toContain('expectedRev: 0')
      expect(inpatientSkill).toContain('expectedRev: 0')
      expect(getHisOperation(opId).summary).toContain('instructions')
      expect(getHisOperation(opId).summary).toContain('sourceProcedureReference')
      expect(getHisOperation(opId).input.safeParse({
        subjectKind: 'outpatient',
        subjectId: 'case-syn-1',
        expectedRev: 0,
        turnId: 'turn-note-1',
        proposals: [{
          groupKind: 'clinical-note',
          entries: [
            { fieldPath: 'clinicalNote.chiefComplaint', operation: 'set', value: '发热2天' },
            { fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '2天前无明显诱因出现发热。' },
          ],
        }],
      }).success).toBe(true)
    }
    if (opId === 'clinical-changeset.edit' || opId === 'clinical-changeset.adopt' || opId === 'clinical-changeset.dismiss') {
      if (opId === 'clinical-changeset.edit') {
        expect(parsedInput.edits).toMatchObject([{ groupId: '<clinical-note-group-id>', operations: [
          { kind: 'set', fieldPath: 'clinicalNote.disposition' },
          { kind: 'set', fieldPath: 'clinicalNote.presentIllness', adoptedFromDraftId: 'draft-hpi' },
          { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', adoptedFromDraftId: '<draft-id>', confirmStale: true },
        ] }])
      } else expect(parsedInput.groupId).toBe('<clinical-note-group-id>')
      if (opId === 'clinical-changeset.dismiss') expect(parsedInput).toMatchObject({ mode: 'entries', draftIds: ['<draft-id>'] })
      for (const text of [doctorSkill, inpatientSkill, getHisOperation(opId).summary]) {
        expect(text).toMatch(/CHANGESET_REV_CONFLICT.{0,60}groupId/)
        expect(text).toContain('新编号')
        if (opId !== 'clinical-changeset.dismiss') expect(text).toMatch(/旧草稿.{0,20}行号.{0,30}逐条丢弃.{0,10}重新提议/)
        if (opId === 'clinical-changeset.edit') expect(text).toMatch(/未指定 adoptedFromDraftId.{0,10}不采纳/)
      }
    }
    if (opId === 'clinical-changeset.edit') {
      expect(parsedInput.edits[0].operations[0]).not.toHaveProperty('adoptedFromDraftId')
      expect(parsedInput.edits[0].operations[1]).not.toHaveProperty('confirmStale')
      expect(parsedInput.edits[0].operations[2]).toMatchObject({ adoptedFromDraftId: '<draft-id>', confirmStale: true })
      for (const text of [doctorSkill, inpatientSkill, getHisOperation(opId).summary]) {
        expect(text).toContain('独立手写')
        expect(text).toContain('adoptedFromDraftId')
        expect(text).toContain('confirmStale')
        expect(text).toContain('CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED')
      }
    }
    if (opId === 'clinical-changeset.sign') {
      expect(parsedInput).not.toHaveProperty('expectedVersions')
      expect(parsedInput.previewDigest).toMatch(/^[a-f0-9]{64}$/)
    }
  }

  for (const inlineCmd of [
    'clinmesh clinical-changeset read --subject-kind inpatient --subject-id <admission-id>',
    'clinmesh clinical-changeset propose --input @inpatient-changeset-propose.json --idempotency-key <key>',
    'clinmesh clinical-changeset edit --input @inpatient-changeset-edit.json --idempotency-key <key>',
    'clinmesh clinical-changeset adopt --input @inpatient-changeset-adopt.json --idempotency-key <key>',
    'clinmesh clinical-changeset dismiss --input @inpatient-changeset-dismiss.json --idempotency-key <key>',
    'clinmesh clinical-changeset restore --input @inpatient-changeset-restore.json --idempotency-key <key>',
    'clinmesh clinical-changeset sign preview --input @inpatient-changeset-sign-preview.json',
    'clinmesh clinical-changeset sign commit --input @inpatient-changeset-sign.json --idempotency-key <key> --yes',
    'clinmesh clinical-changeset recover --input @inpatient-changeset-recover.json --idempotency-key <key> --yes',
  ]) {
    expect(inpatientSkill).toContain(inlineCmd)
    expect(inspectExample(program, inlineCmd).operation?.id).toMatch(/^clinical-changeset\./)
  }

  for (const term of [
    'CHANGESET_REV_CONFLICT',
    'CHANGESET_PREVIEW_STALE',
    'CHANGESET_PREREQUISITE_UNSIGNED',
    'CHANGESET_FENCING_LOST',
    'CHANGESET_ATTENTION_REQUIRED',
    'CHANGESET_GROUP_RECONCILIATION_FROZEN',
    'CHANGESET_EXECUTING',
    'CHANGESET_OWNS_DRAFT',
    'CHANGESET_GROUP_KIND_NOT_ENABLED',
    'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
    'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED',
    'no-unsigned-adopted-changeset',
    'structured-directives-acknowledged',
    'reconcile-verdict',
    'external-write-port',
    'structured-directive',
    'lease_version',
    'downstream-returned',
  ]) {
    expect(doctorSkill, `clinmesh-doctor should document ${term}`).toContain(term)
  }
  for (const term of [
    'inpatient-order',
    'inpatient-discharge',
    'CHANGESET_REV_CONFLICT',
    'CHANGESET_PREVIEW_STALE',
    'CHANGESET_EXECUTING',
    'CHANGESET_FENCING_LOST',
    'CHANGESET_ATTENTION_REQUIRED',
    'CHANGESET_GROUP_RECONCILIATION_FROZEN',
    'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
    'colleague-takeover',
  ]) {
    expect(inpatientSkill, `clinmesh-inpatient should document ${term}`).toContain(term)
  }
})

it('documents Tier-2 agent-action.* and agent-write-approval.* operations and --propose-operation across shared, administrator, doctor, and inpatient Skills', async () => {
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const [sharedSkill, adminSkill, doctorSkill, inpatientSkill] = await Promise.all([
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-shared/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8'),
    readFile(resolve(import.meta.dirname, '../skills/clinmesh-inpatient/SKILL.md'), 'utf8'),
  ])

  const proposeOp = getHisOperation('agent-action.propose')
  expect(proposeOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/agent-actions/proposals' })
  expect(proposeOp.mode).toBe('propose')
  expect(proposeOp.risk).toBe('write')
  expect(proposeOp.identities).toEqual(['agent'])
  expect(proposeOp.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  expect(proposeOp.ownerModule).toBe('kernel')
  expect(proposeOp.skill).toBe('clinmesh-shared')

  const listOp = getHisOperation('agent-action.list')
  expect(listOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/agent-actions/proposals' })
  expect(listOp.mode).toBe('query')
  expect(listOp.risk).toBe('read')
  expect(listOp.identities).toEqual(['agent', 'human'])
  expect(listOp.ownerModule).toBe('kernel')
  expect(listOp.skill).toBe('clinmesh-shared')

  const approveOp = getHisOperation('agent-action.approve')
  expect(approveOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/agent-actions/proposals/actions/approve' })
  expect(approveOp.mode).toBe('command')
  expect(approveOp.risk).toBe('write')
  expect(approveOp.identities).toEqual(['human'])
  expect(approveOp.requirements).toEqual({ expectedVersions: false, idempotency: 'required' })
  expect(approveOp.ownerModule).toBe('kernel')
  expect(approveOp.skill).toBe('clinmesh-shared')

  const rejectOp = getHisOperation('agent-action.reject')
  expect(rejectOp.http).toMatchObject({ method: 'POST', path: '/api/his/v1/agent-actions/proposals/:proposalId/actions/reject' })
  expect(rejectOp.mode).toBe('command')
  expect(rejectOp.risk).toBe('write')
  expect(rejectOp.identities).toEqual(['human'])
  expect(rejectOp.requirements).toEqual({ expectedVersions: false, idempotency: 'required' })
  expect(rejectOp.ownerModule).toBe('kernel')
  expect(rejectOp.skill).toBe('clinmesh-shared')

  const readApprovalOp = getHisOperation('agent-write-approval.read')
  expect(readApprovalOp.http).toMatchObject({ method: 'GET', path: '/api/his/v1/admin/agent-write-approval' })
  expect(readApprovalOp.mode).toBe('query')
  expect(readApprovalOp.risk).toBe('read')
  expect(readApprovalOp.identities).toEqual(['human'])
  expect(readApprovalOp.roles).toEqual(['administrator'])
  expect(readApprovalOp.ownerModule).toBe('data-governance')
  expect(readApprovalOp.skill).toBe('clinmesh-administrator')

  const updateApprovalOp = getHisOperation('agent-write-approval.update')
  expect(updateApprovalOp.http).toMatchObject({ method: 'PUT', path: '/api/his/v1/admin/agent-write-approval' })
  expect(updateApprovalOp.mode).toBe('command')
  expect(updateApprovalOp.risk).toBe('high-risk-write')
  expect(updateApprovalOp.identities).toEqual(['human'])
  expect(updateApprovalOp.roles).toEqual(['administrator'])
  expect(updateApprovalOp.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  expect(updateApprovalOp.ownerModule).toBe('data-governance')
  expect(updateApprovalOp.skill).toBe('clinmesh-administrator')

  for (const [opId, cmdPrefix] of [
    ['agent-action.propose', 'clinmesh agent-action propose '],
    ['agent-action.list', 'clinmesh agent-action list '],
    ['agent-action.approve', 'clinmesh agent-action approve '],
    ['agent-action.reject', 'clinmesh agent-action reject '],
  ] as const) {
    const line = commandLines(sharedSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    expect(inspectExample(program, line!).operation?.id).toBe(opId)
  }

  const proposalExample = sharedSkill.match(/`action-proposal\.json`[^]*?```json\n([^]*?)\n```/)
  expect(proposalExample).not.toBeNull()
  expect(proposeOp.input.safeParse(JSON.parse(proposalExample![1]!)).success).toBe(true)

  const approveExample = sharedSkill.match(/`action-approve\.json`[^]*?```json\n([^]*?)\n```/)
  expect(approveExample).not.toBeNull()
  expect(approveOp.input.safeParse(JSON.parse(approveExample![1]!)).success).toBe(true)

  for (const [opId, cmdPrefix] of [
    ['agent-write-approval.read', 'clinmesh admin agent-write-approval get'],
    ['agent-write-approval.update', 'clinmesh admin agent-write-approval update '],
  ] as const) {
    const line = commandLines(adminSkill).find(item => item.startsWith(cmdPrefix))
    expect(line, opId).toBeDefined()
    if (opId === 'agent-write-approval.update') {
      expect(line!.split(/\s+/)).toContain('--yes')
    }
    expect(inspectExample(program, line!).operation?.id).toBe(opId)
  }

  expect(adminSkill).toContain('--propose-operation')
  expect(() => inspectExample(
    program,
    'clinmesh agent grant create --profile admin --agent-client-id 11111111-1111-4111-8111-111111111111 --practitioner-role-id practitioner-role-administrator --operation agent-action.propose --propose-operation inbound.backfill.trigger --ttl-seconds 3600 --idempotency-key example-key',
  )).not.toThrow()

  const approvalUpdateExample = adminSkill.match(/`agent-write-approval\.json`[^]*?```json\n([^]*?)\n```/)
  expect(approvalUpdateExample).not.toBeNull()
  expect(updateApprovalOp.input.safeParse(JSON.parse(approvalUpdateExample![1]!)).success).toBe(true)

  for (const term of [
    'OPERATION_NOT_PROPOSABLE',
    'PROPOSAL_SELF_APPROVAL_FORBIDDEN',
    'PROPOSAL_NOT_BATCH_APPROVABLE',
    'PROPOSAL_NOT_PENDING',
    '--propose-operation',
  ]) {
    expect(sharedSkill, `clinmesh-shared should document ${term}`).toContain(term)
  }
  expect(adminSkill).toContain('ASSEMBLY_VERSION_CONFLICT')
  expect(adminSkill).toContain('OPERATION_NOT_PROPOSABLE')
  expect(doctorSkill).toContain('encounter.consultation.ask')
  expect(doctorSkill).toContain('PROPOSAL_NOT_PENDING')
  expect(inpatientSkill).toContain('inpatient.material-estimate.request')
  expect(inpatientSkill).toContain('PROPOSAL_NOT_BATCH_APPROVABLE')
  for (const text of [sharedSkill, doctorSkill, inpatientSkill, proposeOp.summary]) {
    expect(text).toContain('expectedVersions')
    expect(text).toContain('issue.path')
  }
  expect(doctorSkill).toContain('executionTaskId')
  expect(doctorSkill).toContain('executionTaskVersion')

  // Policy enforcement: human-only operations reject even sandbox evaluation Agent Grants,
  // and agent-only agent-action.propose rejects human callers
  for (const humanOnlyOp of [approveOp, rejectOp, readApprovalOp, updateApprovalOp]) {
    expect(() => assertCliOperationPolicy({
      authMode: 'agent',
      grantOperationIds: [humanOnlyOp.id],
      grantPurpose: 'evaluation',
      operation: humanOnlyOp,
      worldMode: 'sandbox',
    })).toThrow(CliProblem)
  }
  expect(() => assertCliOperationPolicy({
    authMode: 'human',
    operation: proposeOp,
    worldMode: 'sandbox',
  })).toThrow(CliProblem)
})
it('本人事项只允许职工按当前岗位查询，示例与受限参数同步', async () => {
  const operation = getHisOperation('personal-item.list')
  expect(operation).toMatchObject({ identities: ['human'], skill: 'clinmesh-doctor', cliPath: ['personal-item', 'list'], risk: 'read' })
  expect(operation.input.safeParse({ patientId: 'foreign' }).success).toBe(false)
  const skill = await readTextFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  expect(skill).toContain('clinmesh operations schema personal-item.list')
  expect(skill).toContain('clinmesh personal-item list --key <item-key>')
})

it('管理员沙盘切换示例绑定当前问诊版本且仅本人可用', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-administrator/SKILL.md'), 'utf8')
  const operation = getHisOperation('admin.consultation-mode.set')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))
  expect(line).toContain('--yes')
  expect(inspectExample(program, line!).operation?.id).toBe(operation.id)
  expect(operation.worlds).toEqual(['sandbox'])
  expect(operation.input.safeParse({ mode: 'human-roleplay', caseId: 'case-1' }).success).toBe(false)
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operation.id],
    grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
})

it('医生问诊示例区分待答与已答，真人待答禁用新补答', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  for (const id of ['encounter.consultation.ask', 'encounter.consultation.reply.retry'] as const) {
    const operation = getHisOperation(id)
    const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))
    expect(inspectExample(program, line!).operation?.id).toBe(id)
    expect(operation.summary).toContain('awaitingHuman')
  }
  expect(getHisOperation('encounter.consultation.ask').summary).toContain('pending')
  expect(skill).toContain('awaitingHuman')
  expect(skill).toContain('pending: true')
})

it('问诊参与方式仅限责任医生本人明确确认', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const operation = getHisOperation('doctor.consultation.participate')
  const program = createCliProgram({ stdout: { write: () => undefined }, stderr: { write: () => undefined } })
  const line = commandLines(skill).find(item => item.startsWith(`clinmesh ${operation.cliPath.join(' ')} `))
  expect(line).toContain('--yes')
  expect(inspectExample(program, line!).operation?.id).toBe(operation.id)
  expect(operation.input.safeParse({ mode: 'face-to-face', caseId: 'case', encounterId: 'visit', expectedConsultationVersion: 2 }).success).toBe(false)
  expect(() => assertCliOperationPolicy({ authMode: 'agent', grantOperationIds: [operation.id],
    grantPurpose: 'evaluation', operation, worldMode: 'sandbox' })).toThrow(CliProblem)
})

it('撤回无需用药示例绑定当前结论和就诊版本', async () => {
  const skill = await readFile(resolve(import.meta.dirname, '../skills/clinmesh-doctor/SKILL.md'), 'utf8')
  const operation = getHisOperation('encounter.medication-conclusion.withdraw-none')
  const example = JSON.parse(skill.split('填写 `withdraw-none.json`')[1]!.split('```json')[1]!.split('```')[0]!)
  expect(operation.input.parse(example)).toEqual(example)
  expect(operation.input.safeParse({ ...example, conclusionId: undefined }).success).toBe(false)
  expect(operation.risk).toBe('high-risk-write')
})
