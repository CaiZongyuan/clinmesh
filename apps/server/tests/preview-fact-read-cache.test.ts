import { afterEach, describe, expect, it } from 'vitest'
import { canonicalStateHash, EXTERNAL_EVIDENCE_SOURCE_PORT } from '../src/kernel/index.ts'
import type { ExternalEvidenceSourcePort } from '@clinmesh/contracts/narrow-ports'
import { CLINICAL_EVIDENCE_PORT } from '../src/modules/clinical-evidence/index.ts'
import { CDS_PORT } from '../src/modules/cds/ports.ts'
import { IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import { createPresetSmokeRuntime, presetSmokeDoctor, presetSmokeLogin, presetSmokeTypicalDraft } from './fixtures/preset-smoke.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

async function setup(externalEvidence?: ExternalEvidenceSourcePort) {
  let statements = 0
  let recording = false
  const harness = await createPresetSmokeRuntime('full-hospital', {
    ...(externalEvidence === undefined ? {} : { externalPorts: [{ token: EXTERNAL_EVIDENCE_SOURCE_PORT,
      implementation: externalEvidence, providerModuleId: 'external' }] }),
    performanceObserver: {
      observeStatement() { if (recording) statements += 1 }, observeTransaction() {},
    },
  })
  cleanups.push(harness.close)
  const { runtime } = harness
  const admin = await presetSmokeLogin(runtime, harness.adminEmail)
  const doctor = await presetSmokeDoctor(runtime, admin)
  const draft = await presetSmokeTypicalDraft(runtime, admin, doctor)
  const context = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(doctor.headers))).actor
  const evidence = runtime.resolvePort(CLINICAL_EVIDENCE_PORT)
  const subject = { kind: 'outpatient' as const, id: draft.subjectId, patientId: draft.patientId }
  const read = (categories?: ['laboratory']) => evidence.factLedger.buildInternalLedger(context, subject, {
    asOf: '2100-01-01T00:00:00.000Z', includeSuperseded: true, ...(categories === undefined ? {} : { categories }),
  })
  const request = (id: string) => runtime.fhir.forModule('diagnostics').create(context, {
    resourceType: 'ServiceRequest', id, status: 'active', intent: 'order',
    code: { concept: { coding: [{ system: 'http://loinc.org', code: '718-7', display: '血红蛋白' }] } },
    subject: { reference: `Patient/${draft.patientId}` }, authoredOn: '2026-08-24T01:00:00.000Z',
  })
  const check = (itemCode: string, candidateCodes?: string[]) => runtime.resolvePort(CDS_PORT).checkOrderIndication({
    context, subject, asOf: runtime.businessClock.now(context), gate: 'outpatient-prescription',
    orderKind: 'laboratory', itemCode, ...(candidateCodes === undefined ? {} : { candidateCodes }),
  })
  return { runtime, read, request, check, measure<T>(work: () => T) {
    statements = 0; recording = true
    try { return { result: work(), statements } } finally { recording = false }
  } }
}

describe('预演事务内临床事实读取的版本与语句预算', () => {
  it('外部证据源变化不被本地写入版本缓存遮蔽，后续读取仍暴露外部故障', async () => {
    let unavailable = false
    const s = await setup({ portKey: 'external-evidence-source', provider: 'external-adapter', queryPatientEvidence() {
      if (unavailable) throw new Error('受控外部证据故障')
      return { status: 'ready', provider: 'external-adapter', visibleHistoryRecords: [], ingestedObservations: [] }
    } })
    s.runtime.commands.runSilentPreview(() => {
      s.read()
      unavailable = true
      expect(() => s.read()).toThrow('受控外部证据故障')
      expect(() => s.check('718-7')).toThrow('受控外部证据故障')
    })
  }, 30_000)

  it('全部已加载规则均不匹配时避免无关账本扫描，匹配项目或候选编码仍执行完整事实检查', async () => {
    const s = await setup()
    const expected = s.check('718-7')
    const hash = canonicalStateHash(s.runtime.database)
    s.runtime.commands.runSilentPreview(() => {
      const unrelated = s.measure(() => s.check('718-7'))
      expect(unrelated.result).toEqual(expected)
      expect(unrelated.statements).toBeLessThanOrEqual(2)
      expect(s.measure(() => s.check('2160-0')).statements).toBeGreaterThan(2)
    })
    s.runtime.commands.runSilentPreview(() => {
      expect(s.measure(() => s.check('718-7', ['2160-0'])).statements).toBeGreaterThan(2)
    })
    expect(canonicalStateHash(s.runtime.database)).toBe(hash)
  }, 30_000)

  it('相同写入版本只付一次账本读取成本，修改返回值不会污染后续结果，离开预演不复用', async () => {
    const s = await setup()
    const hash = canonicalStateHash(s.runtime.database)
    s.runtime.commands.runSilentPreview(() => {
      const first = s.read()
      const second = s.measure(() => s.read())
      expect(second.result).toEqual(first)
      expect(second.statements).toBeLessThanOrEqual(2)
      first.facts.length = 0
      expect(s.read()).toEqual(second.result)
    })
    expect(canonicalStateHash(s.runtime.database)).toBe(hash)
    expect(s.measure(() => s.read()).statements).toBeGreaterThan(2)
  }, 30_000)

  it('前项新申请即时进入后项账本，保存点回滚清除曾读取的暂存事实，外层回滚不留下状态', async () => {
    const s = await setup()
    const hash = canonicalStateHash(s.runtime.database)
    s.runtime.commands.runSilentPreview(() => {
      expect(s.read().facts.some(fact => fact.provenance.recordId === 'preview-order-one')).toBe(false)
      s.request('preview-order-one')
      const afterFirst = s.read()
      expect(afterFirst.facts).toContainEqual(expect.objectContaining({ provenance: expect.objectContaining({ recordType: 'ServiceRequest', recordId: 'preview-order-one' }) }))
      expect(s.measure(() => s.read()).statements).toBeLessThanOrEqual(2)
      expect(() => s.runtime.commands.runInTransaction(() => {
        s.request('preview-order-rolled-back')
        expect(s.read().facts.some(fact => fact.provenance.recordId === 'preview-order-rolled-back')).toBe(true)
        throw new Error('受控保存点回滚')
      })).toThrow('受控保存点回滚')
      expect(s.read().facts.some(fact => fact.provenance.recordId === 'preview-order-rolled-back')).toBe(false)
      expect(s.read().facts.some(fact => fact.provenance.recordId === 'preview-order-one')).toBe(true)
      expect(s.read(['laboratory']).facts.every(fact => fact.category === 'laboratory')).toBe(true)
    })
    expect(canonicalStateHash(s.runtime.database)).toBe(hash)
    s.runtime.commands.runSilentPreview(() => {
      expect(s.read().facts.some(fact => fact.provenance.recordId === 'preview-order-one')).toBe(false)
    })
  }, 30_000)
})
