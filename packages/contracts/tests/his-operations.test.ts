import { describe, expect, it } from 'vitest'
import {
  assertHisOperationIdentityInvariants,
  assertHisOperationPreviewableInvariants,
  excludedHisRoutes,
  getHisOperation,
  type HisOperationDefinition,
  hisOperationIdentitySchema,
  hisOperationWorldSchema,
  isHisOperationPreviewable,
  isPreviewableForbiddenOperation,
  listHisOperations,
  listActiveHisOperations,
  matchHisOperation,
} from '@clinmesh/contracts/his-operations'
import { createAgentCapabilityGrantInputSchema } from '@clinmesh/contracts/agent'

const clinicalDocumentOperationIds = {
  cancelSign: `encounter.clinical-${'document'}.sign.cancel`,
  draftSet: `encounter.clinical-${'document'}.draft.set`,
  previewSign: `encounter.clinical-${'document'}.sign.preview`,
  revise: `clinical-${'document'}.revise`,
  saveDraft: `clinical-${'document'}.save-draft`,
  sign: `encounter.clinical-${'document'}.sign`,
  storedPreviewSign: `clinical-${'document'}.preview-sign`,
  storedSign: `clinical-${'document'}.sign`,
} as const

describe('HIS operation catalog', () => {
  it('闭环动作组需要两个模块同时启用，签批不可注入动作或伪造患者确认', () => {
    const actions = (enabledModules: string[]) => listActiveHisOperations({ enabledModules }).map(item => item.id).filter(id => id.startsWith('longitudinal.action.')).sort()
    expect(actions(['longitudinal-care'])).toEqual([])
    expect(actions(['clinical-proposal'])).toEqual([])
    expect(actions(['clinical-proposal', 'longitudinal-care'])).toEqual(['longitudinal.action.apply', 'longitudinal.action.edit', 'longitudinal.action.preview'])
    const target = { closureId: 'closure', changesetId: 'set', patientId: 'patient', revision: 2, rev: 4 }
    const input = { ...target, actions: [{ kind: 'contact', releaseId: 'release', contact: 'patient-confirmed', note: '合成' }] }
    expect(getHisOperation('longitudinal.action.edit').input.safeParse(input).success).toBe(false)
    expect(getHisOperation('longitudinal.action.apply').input.safeParse(input).success).toBe(false)
    expect(getHisOperation('longitudinal.action.apply').http.encodeBody?.(target)).toEqual({ changesetId: 'set', patientId: 'patient', revision: 2, rev: 4 })
  })
  it('手工释放保留旧调用兼容，编码审阅版本并限制为正整数', () => {
    const operation = getHisOperation('inpatient.drg.reservation.release')
    const original = { admissionId: 'synthetic-admission', encounterVersion: '2',
      reservationId: 'synthetic-reservation', reason: '合成审阅释放余量' }
    expect(operation.input.parse(original)).toEqual(original)
    const reviewed = { ...original, expectedReservationVersion: 2 }
    expect(operation.input.parse(reviewed)).toEqual(reviewed)
    expect(operation.http.encodeBody?.(reviewed)).toEqual({ input: {
      encounterVersion: '2', expectedReservationVersion: 2, reason: original.reason,
    } })
    for (const expectedReservationVersion of [0, -1, 1.5, '2'])
      expect(operation.input.safeParse({ ...original, expectedReservationVersion }).success).toBe(false)
    expect(operation.version).toBe(7)
    for (const [id, method, path] of [
      ['inpatient.drg.reservation.read', 'GET', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
      ['inpatient.drg.reservation.create', 'POST', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
      ['inpatient.drg.reservation.replace-batch', 'POST', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/replace-batch'],
      ['inpatient.drg.reservation.release', 'POST', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/:reservationId/release'],
    ] as const) {
      const op = getHisOperation(id)
      expect(op.ownerModule, id).toBe('billing')
      expect(op.http.method, id).toBe(method)
      expect(op.http.path, id).toBe(path)
    }
    expect(matchHisOperation('GET', '/api/his/v1/inpatient/admissions/adm-1/drg/reservations')).toBeUndefined()
    expect(matchHisOperation('POST', '/api/his/v1/inpatient/admissions/adm-1/drg/reservations')).toBeUndefined()
    expect(matchHisOperation('POST', '/api/his/v1/inpatient/admissions/adm-1/drg/reservations/replace-batch')).toBeUndefined()
    expect(matchHisOperation('POST', '/api/his/v1/inpatient/admissions/adm-1/drg/reservations/res-1/release')).toBeUndefined()
  })
  it('结算后收退确认声明原预览token，恢复只接受原尝试及版本', () => {
    for (const kind of ['refund', 'payment']) {
      const confirm = getHisOperation(`inpatient.financial.${kind}.confirm`)
      expect(confirm.previewToken).toBe('required')
      expect(confirm.input.safeParse({ admissionId: 'synthetic-admission', previewId: 'synthetic-preview', commitToken: 'original-preview-token', amountFen: 1 }).success).toBe(false)
      expect(getHisOperation(`inpatient.financial.${kind}.recover`).requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
    }
    expect(getHisOperation('inpatient.financial.refund.recover').input.safeParse({ admissionId: 'synthetic-admission', refundId: 'synthetic-original', expectedRefundVersion: 1, outcome: 'success' }).success).toBe(false)
  })
  it('declares available inpatient investigations only with an explicit positive hospital price', () => {
    const item = { id: 'synthetic-investigation', kind: 'laboratory', display: '合成检验', version: 1, indicationCodes: ['clinical-assessment'] }
    const schema = getHisOperation('inpatient.investigation.catalog').output
    expect(schema.safeParse({ items: [{ ...item, available: true }] }).success).toBe(false)
    expect(schema.safeParse({ items: [{ ...item, available: false, unavailableReason: 'unpriced' }] }).success).toBe(true)
    expect(schema.safeParse({ items: [{ ...item, available: true, priceFen: 800 }] }).success).toBe(true)
  })

  it('publishes correlation IDs in the shared structured error contract', () => {
    const error = getHisOperation('patient.create').error.parse({
      code: 'ambiguous_outcome',
      correlationId: '01991234-7abc-7def-8abc-0123456789ab',
      message: 'Inspect the Command receipt before retrying',
      operationId: 'patient.create',
      outcome: 'ambiguous',
      retryable: false,
      type: 'api',
    })

    expect(error.correlationId).toBe('01991234-7abc-7def-8abc-0123456789ab')
    expect(() => getHisOperation('patient.create').error.parse({
      ...error,
      correlationId: 'untrusted-correlation',
    })).toThrow()
  })

  it('describes source and panel filters for Laboratory Service candidates', () => {
    const operation = getHisOperation('admin.laboratory-services.candidates.search')
    expect(operation.input.parse({})).toMatchObject({ sourceDataset: 'laboratory-cn' })

    expect(operation).toMatchObject({
      cliPath: ['admin', 'laboratory-services', 'candidates', 'search'],
      version: 3,
    })
    expect(operation.input.parse({
      page: 1,
      pageSize: 20,
      panelOnly: true,
      sourceDataset: 'laboratory-cn',
    })).toEqual({
      page: 1,
      pageSize: 20,
      panelOnly: true,
      sourceDataset: 'laboratory-cn',
    })
  })

  it('describes diagnosis reference search through one stable operation interface', () => {
    const operation: HisOperationDefinition = getHisOperation('reference.diagnoses.search')

    expect(operation).toMatchObject({
      cliPath: ['reference', 'diagnoses', 'search'],
      http: {
        method: 'GET',
        path: '/api/his/v1/reference-catalogs/diagnoses',
      },
      id: 'reference.diagnoses.search',
      mode: 'query',
      roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
      version: 3,
    })
    expect(operation.input.parse({ conceptId: 'diagnosis:hypertension' })).toEqual({ conceptId: 'diagnosis:hypertension', page: 1, pageSize: 20 })
    expect(operation.input.safeParse({ conceptId: '' }).success).toBe(false)
    expect(operation.input.parse({ page: 1, pageSize: 20, query: '糖尿病' })).toEqual({
      page: 1,
      pageSize: 20,
      query: '糖尿病',
    })
    expect(operation.input.safeParse({ page: 1, pageSize: 20, query: '血' }).success).toBe(false)
    const medicationOperation = getHisOperation('reference.medications.search')
    expect(medicationOperation.version).toBe(5)
    expect(medicationOperation.input.parse({ productId: 'reference-product-12' })).toEqual({ productId: 'reference-product-12', page: 1, pageSize: 20 })
    expect(medicationOperation.input.parse({ page: 1, pageSize: 20, query: '氯' })).toEqual({
      page: 1,
      pageSize: 20,
      query: '氯',
    })
    expect(() => getHisOperation('reference.diagnoses.missing')).toThrowError(
      'Unknown HIS operation: reference.diagnoses.missing',
    )
  })

  it('publishes every canonical reference and hospital catalog query', () => {
    expect(listHisOperations()
      .filter(operation => ['catalog', 'reference'].includes(operation.cliPath[0]))
      .map(operation => ({
        cliPath: operation.cliPath.join(' '),
        id: operation.id,
        roles: operation.roles,
      }))).toEqual([
      {
        cliPath: 'reference releases list',
        id: 'reference.releases.list',
        roles: ['administrator'],
      },
      {
        cliPath: 'reference offline-inventories list',
        id: 'reference.offline-inventories.list',
        roles: ['administrator'],
      },
      {
        cliPath: 'reference diagnoses search',
        id: 'reference.diagnoses.search',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
      },
      {
        cliPath: 'reference medications search',
        id: 'reference.medications.search',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
      },
      {
        cliPath: 'reference laboratory search',
        id: 'reference.laboratory.search',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
      },
      {
        cliPath: 'catalog registration get',
        id: 'catalog.registration.read',
        roles: ['administrator', 'registrar'],
      },
      {
        cliPath: 'catalog clinical get',
        id: 'catalog.clinical.read',
        roles: ['outpatient-doctor'],
      },
      {
        cliPath: 'catalog services search',
        id: 'catalog.services.search',
        roles: ['administrator', 'outpatient-doctor'],
      },
      {
        cliPath: 'catalog order-set-templates list',
        id: 'catalog.order-set-templates.list',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
      },
      {
        cliPath: 'catalog disease-packs list',
        id: 'catalog.disease-packs.list',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'medical-records'],
      },
      {
        cliPath: 'catalog concept-vocabulary get',
        id: 'catalog.concept-vocabulary.read',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'medical-records'],
      },
      {
        cliPath: 'catalog concept-mappings list',
        id: 'catalog.concept-mappings.list',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor', 'ward-nurse', 'medical-records'],
      },
      {
        cliPath: 'catalog concept-mappings propose',
        id: 'catalog.concept-mappings.propose',
        roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor', 'medical-records'],
      },
      {
        cliPath: 'catalog concept-mappings approve',
        id: 'catalog.concept-mappings.approve',
        roles: ['administrator'],
      },
      {
        cliPath: 'catalog concept-mappings reject',
        id: 'catalog.concept-mappings.reject',
        roles: ['administrator'],
      },
      {
        cliPath: 'catalog concept-mappings deprecate',
        id: 'catalog.concept-mappings.deprecate',
        roles: ['administrator'],
      },
    ])
  })

  it('publishes the complete registration workflow without legacy virtual-patient commands', () => {
    const registrationOperations = listHisOperations()
      .filter(operation => ['patient', 'registration'].includes(operation.cliPath[0]))
      .map(operation => ({
        id: operation.id,
        mode: operation.mode,
        requirements: operation.requirements,
        risk: operation.risk,
        roles: operation.roles,
      }))

    expect(registrationOperations).toEqual([
      {
        id: 'patient.search',
        mode: 'query',
        requirements: { expectedVersions: false, idempotency: 'none' },
        risk: 'read',
        roles: [
          'cashier',
          'followup-nurse',
          'inpatient-doctor',
          'medical-insurance',
          'medical-records',
          'outpatient-doctor',
          'pharmacist',
          'registrar',
          'triage-nurse',
          'ward-nurse',
        ],
      },
      {
        id: 'patient.create',
        mode: 'command',
        requirements: { expectedVersions: false, idempotency: 'required' },
        risk: 'high-risk-write',
        roles: ['registrar'],
      },
      {
        id: 'registration.list',
        mode: 'query',
        requirements: { expectedVersions: false, idempotency: 'none' },
        risk: 'read',
        roles: ['registrar'],
      },
      {
        id: 'registration.create',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'high-risk-write',
        roles: ['registrar'],
      },
      {
        id: 'registration.synthetic-case.list',
        mode: 'query',
        requirements: { expectedVersions: false, idempotency: 'none' },
        risk: 'read',
        roles: ['registrar'],
      },
      {
        id: 'registration.synthetic-case.start',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'write',
        roles: ['administrator', 'registrar'],
      },
      {
        id: 'registration.synthetic-case.start-inpatient',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'write',
        roles: ['registrar'],
      },
    ])
    const waitingCases = getHisOperation('registration.synthetic-case.list')
    expect(waitingCases).toMatchObject({
      cliPath: ['registration', 'synthetic-case', 'list'],
      http: { method: 'GET', path: '/api/his/v1/registration/synthetic-cases' },
    })
    expect(waitingCases.input.parse({ search: '张琴' })).toEqual({
      page: 1,
      pageSize: 20,
      search: '张琴',
    })
    expect(listHisOperations().some(operation => operation.id.includes('virtual-patient'))).toBe(false)
  })

  it('publishes the triage queue and version-protected triage command', () => {
    expect(listHisOperations()
      .filter(operation => operation.cliPath[0] === 'triage')
      .map(operation => ({
        id: operation.id,
        mode: operation.mode,
        requirements: operation.requirements,
        roles: operation.roles,
      }))).toEqual([
      {
        id: 'triage.queue.list',
        mode: 'query',
        requirements: { expectedVersions: false, idempotency: 'none' },
        roles: ['triage-nurse'],
      },
      {
        id: 'triage.record',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        roles: ['triage-nurse'],
      },
    ])
  })

  it('separates doctor reads, consultation writes, completion preview, and completion command', () => {
    const ids = [
      'doctor.queue.list',
      'doctor.completed-cases.list',
      'doctor.completed-cases.get',
      'doctor.case.get',
      'doctor.case.laboratory-catalog.search',
      'encounter.consultation.ask',
      'encounter.completion.preview',
      'encounter.complete',
    ]
    expect(ids.map(id => {
      const operation = getHisOperation(id)
      return {
        id: operation.id,
        mode: operation.mode,
        risk: operation.risk,
        roles: operation.roles,
      }
    })).toEqual([
      { id: 'doctor.queue.list', mode: 'query', risk: 'read', roles: ['outpatient-doctor'] },
      { id: 'doctor.completed-cases.list', mode: 'query', risk: 'read', roles: ['outpatient-doctor'] },
      { id: 'doctor.completed-cases.get', mode: 'query', risk: 'read', roles: ['outpatient-doctor'] },
      { id: 'doctor.case.get', mode: 'query', risk: 'read', roles: ['outpatient-doctor'] },
      {
        id: 'doctor.case.laboratory-catalog.search',
        mode: 'query',
        risk: 'read',
        roles: ['outpatient-doctor'],
      },
      { id: 'encounter.consultation.ask', mode: 'command', risk: 'write', roles: ['outpatient-doctor'] },
      { id: 'encounter.completion.preview', mode: 'preview', risk: 'read', roles: ['outpatient-doctor'] },
      { id: 'encounter.complete', mode: 'command', risk: 'high-risk-write', roles: ['outpatient-doctor'] },
    ])
    expect(getHisOperation('doctor.completed-cases.list').input.parse({
      diagnosisCatalogItemId: 'diagnosis:hypertension',
      page: 1,
      pageSize: 20,
    })).toMatchObject({ diagnosisCatalogItemId: 'diagnosis:hypertension' })
  })

  it('publishes the case-scoped Hospital Laboratory Service catalog', () => {
    const operation = getHisOperation('doctor.case.laboratory-catalog.search')
    expect(operation).toMatchObject({
      cliPath: ['doctor', 'case', 'laboratory-catalog', 'search'],
      handlerOwner: 'WorkflowService',
      http: {
        method: 'GET',
        path: '/api/his/v1/doctor/cases/:caseId/reference-catalogs/laboratory',
      },
      skill: 'clinmesh-doctor',
      version: 3,
    })
    expect(operation.input.parse({
      caseId: 'case-1',
      page: 2,
      pageSize: 20,
      query: '血常规',
    })).toEqual({
      caseId: 'case-1',
      page: 2,
      pageSize: 20,
      query: '血常规',
    })
    expect(operation.output.parse({
      items: [{
        allowedIndicationCodes: ['clinical-evaluation'],
        componentServiceIds: [],
        doctorOrderable: true,
        executingDepartmentId: 'department-laboratory',
        id: 'hospital-laboratory-service-wbc',
        localCode: 'CM-LAB-6690-2',
        nameEn: 'White blood cell count',
        nameZh: '白细胞计数',
        priceFen: 800,
        referenceConcept: {
          code: '6690-2',
          display: '白细胞计数',
          id: 'loinc:synthetic:6690-2',
          sourceLocator: 'concepts[0]',
          system: 'http://loinc.org',
          version: '2.83',
        },
        referenceReleaseId: 'reference-release-current',
        reportDefinition: {
          conclusionTemplate: '白细胞计数结果已完成。',
          results: [{
            referenceConcept: {
              code: '6690-2',
              display: '白细胞计数',
              id: 'loinc:synthetic:6690-2',
              sourceLocator: 'concepts[0]',
              system: 'http://loinc.org',
              version: '2.83',
            },
            referenceRange: { high: 10, low: 4, text: '4.0-10.0 x10^9/L' },
            criticalMaximum: 30,
            criticalMinimum: 2,
            unit: {
              code: '10*9/L',
              display: '10*9/L',
              system: 'http://unitsofmeasure.org',
            },
            valueType: 'quantity',
          }],
        },
        specimen: { code: 'LP7057-5', display: '血液' },
        serviceKind: 'laboratory',
        tatMinutes: 20,
        version: 1,
      }],
      page: 2,
      pageSize: 20,
      total: 21,
    })).toMatchObject({
      items: [{
        id: 'hospital-laboratory-service-wbc',
        referenceConcept: { code: '6690-2' },
      }],
    })
  })

  it('rejects unknown operation IDs at the Agent Grant contract boundary', () => {
    expect(createAgentCapabilityGrantInputSchema.safeParse({
      agentClientId: '11111111-1111-4111-8111-111111111111',
      operationIds: ['missing.operation'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      ttlSeconds: 3_600,
    }).success).toBe(false)
  })

  it('publishes only the independent diagnosis draft and confirmation lifecycle', () => {
    expect(['encounter.diagnosis.draft.set', 'encounter.diagnosis.confirm'].map(id => {
      const operation = getHisOperation(id)
      return {
        id: operation.id,
        mode: operation.mode,
        requirements: operation.requirements,
        risk: operation.risk,
      }
    })).toEqual([
      {
        id: 'encounter.diagnosis.draft.set',
        mode: 'draft',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'write',
      },
      {
        id: 'encounter.diagnosis.confirm',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'high-risk-write',
      },
    ])
    expect(listHisOperations().filter(operation => operation.id.includes('revisit')).map(operation => operation.id))
      .toEqual(['outpatient.previsit.read'])
  })

  it('publishes the independent prescription and medication conclusion lifecycle', () => {
    const expected = [
      ['encounter.prescription.draft.set', 'draft', 'write'],
      ['encounter.prescription.draft.delete', 'draft', 'write'],
      ['encounter.prescription.issue', 'command', 'high-risk-write'],
      ['encounter.medication-conclusion.confirm-none', 'command', 'high-risk-write'],
      ['encounter.medication-conclusion.withdraw-none', 'command', 'high-risk-write'],
      ['prescription.withdraw', 'command', 'high-risk-write'],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id!)
      return [operation.id, operation.mode, operation.risk, operation.requirements]
    })).toEqual(expected.map(entry => [
      ...entry,
      { expectedVersions: true, idempotency: 'required' },
    ]))
  })

  it('publishes structured clinical document draft, preview, sign, and revision', () => {
    const expected = [
      [clinicalDocumentOperationIds.draftSet, 'draft', 'write'],
      [clinicalDocumentOperationIds.previewSign, 'preview', 'write'],
      [clinicalDocumentOperationIds.sign, 'command', 'high-risk-write'],
      [clinicalDocumentOperationIds.revise, 'command', 'high-risk-write'],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id!)
      return [operation.id, operation.mode, operation.risk, operation.requirements]
    })).toEqual(expected.map(entry => [
      ...entry,
      { expectedVersions: true, idempotency: 'required' },
    ]))
  })

  it('publishes the imaging request and report lifecycle with its own narrow operations', () => {
    const expected = [
      ['doctor.case.imaging-services.list', 'query', 'read', ['outpatient-doctor']],
      ['encounter.imaging-request.draft.set', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.imaging-request.draft.delete', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.imaging-request.issue', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['imaging-request.cancel', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['imaging-request.retry', 'command', 'write', ['outpatient-doctor']],
      ['imaging-report.correct', 'command', 'high-risk-write', ['administrator']],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id as string)
      return [operation.id, operation.mode, operation.risk, operation.roles]
    })).toEqual(expected)
    // 放射草稿只接受服务与自由文本指征，不接受检验目录项或素材标识。
    const draft = getHisOperation('encounter.imaging-request.draft.set')
    expect(draft.input.safeParse({
      encounterId: 'encounter-1',
      encounterVersion: '3',
      expectedDraftVersion: 0,
      indication: '咳嗽两周',
      serviceId: 'imaging-chest-radiograph',
    }).success).toBe(true)
    expect(draft.input.safeParse({
      assetId: 'asset-1',
      encounterId: 'encounter-1',
      encounterVersion: '3',
      expectedDraftVersion: 0,
      indication: '咳嗽两周',
      serviceId: 'imaging-chest-radiograph',
    }).success).toBe(false)
  })

  it('publishes the pathology consultation request and report lifecycle with its own narrow operations', () => {
    const expected = [
      ['doctor.case.pathology-services.list', 'query', 'read', ['outpatient-doctor']],
      ['encounter.pathology-request.draft.set', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.pathology-request.draft.delete', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.pathology-request.issue', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['pathology-request.cancel', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['pathology-request.retry', 'command', 'write', ['outpatient-doctor']],
      ['pathology-report.correct', 'command', 'high-risk-write', ['administrator']],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id as string)
      return [operation.id, operation.mode, operation.risk, operation.roles]
    })).toEqual(expected)
    // 会诊草稿只接受服务、可见病史中的来源手术引用与会诊目的，不接受素材标识或放射的检查指征。
    const draft = getHisOperation('encounter.pathology-request.draft.set')
    const input = {
      encounterId: 'encounter-1',
      encounterVersion: '3',
      expectedDraftVersion: 0,
      purpose: '外院切片复核',
      serviceId: 'pathology-breast-slide-consultation',
      sourceProcedureReference: 'urn:uuid:procedure-0',
    }
    expect(draft.input.safeParse(input).success).toBe(true)
    expect(draft.input.safeParse({ ...input, assetId: 'asset-1' }).success).toBe(false)
    const { sourceProcedureReference: _reference, ...withoutProcedure } = input
    expect(draft.input.safeParse(withoutProcedure).success).toBe(false)
    expect(draft.input.safeParse({ ...withoutProcedure, indication: '咳嗽两周' }).success).toBe(false)
    expect(draft.http).toMatchObject({ method: 'PUT', path: '/api/his/v1/encounters/:encounterId/pathology-request/draft' })
    expect(draft.http.encodeBody?.(input)).toEqual({
      expectedVersions: { 'Encounter/encounter-1': '3' },
      input: {
        expectedDraftVersion: 0,
        purpose: '外院切片复核',
        serviceId: 'pathology-breast-slide-consultation',
        sourceProcedureReference: 'urn:uuid:procedure-0',
      },
    })
  })

  it('publishes the independent laboratory request and report lifecycle', () => {
    const expected = [
      ['encounter.laboratory-request.draft.set', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.laboratory-request.draft.delete', 'draft', 'write', ['outpatient-doctor']],
      ['encounter.laboratory-request.issue', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['laboratory-request.cancel', 'command', 'high-risk-write', ['outpatient-doctor']],
      ['laboratory-request.retry-generation', 'command', 'write', ['outpatient-doctor']],
      ['laboratory-report.correct', 'command', 'high-risk-write', ['administrator']],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id as string)
      return [operation.id, operation.mode, operation.risk, operation.roles]
    })).toEqual(expected)
    expect(getHisOperation('encounter.laboratory-request.issue').version).toBe(4)
    expect(getHisOperation('laboratory-request.cancel').version).toBe(3)
    expect(getHisOperation('laboratory-request.retry-generation').version).toBe(6)
    for (const id of [
      'inpatient.investigation.read',
      'inpatient.investigation.issue',
      'inpatient.investigation.send',
      'inpatient.investigation.cancel',
      'inpatient.investigation.retry',
      'inpatient.investigation.acknowledge',
      'inpatient.pci-data.read',
      'inpatient.pci-data.prepare',
    ]) {
      expect(getHisOperation(id).version).toBe(id.startsWith('inpatient.investigation.') ? 5 : 3)
    }
  })

  it('publishes version-protected Hospital Service order and completion commands', () => {
    expect(['service.order', 'service.complete'].map(id => {
      const operation = getHisOperation(id)
      return {
        id: operation.id,
        mode: operation.mode,
        requirements: operation.requirements,
        risk: operation.risk,
        roles: operation.roles,
      }
    })).toEqual([
      {
        id: 'service.order',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'high-risk-write',
        roles: ['outpatient-doctor'],
      },
      {
        id: 'service.complete',
        mode: 'command',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'high-risk-write',
        roles: ['outpatient-doctor'],
      },
    ])
  })

  it('publishes cashier payment and pharmacist fulfillment operations', () => {
    const expected = [
      ['billing.queue.list', 'query', 'read', ['cashier']],
      ['billing.case.get', 'query', 'read', ['cashier']],
      ['payment.preview', 'preview', 'write', ['cashier']],
      ['payment.confirm', 'command', 'high-risk-write', ['cashier']],
      ['payment.recover', 'command', 'high-risk-write', ['cashier']],
      ['pharmacy.queue.list', 'query', 'read', ['pharmacist']],
      ['prescription.review', 'command', 'high-risk-write', ['pharmacist']],
      ['prescription.dispense', 'command', 'high-risk-write', ['pharmacist']],
    ]
    expect(expected.map(([id]) => {
      const operation = getHisOperation(id as string)
      return [operation.id, operation.mode, operation.risk, operation.roles]
    })).toEqual(expected)
  })

  it('recovers a recorded payment using both the payment and ChargeItem versions', () => {
    const operation = getHisOperation('payment.recover')
    const input = {
      chargeItemId: 'charge-1',
      chargeVersion: 3,
      expectedPaymentVersion: 2,
      paymentId: 'payment-1',
    }
    expect(operation).toMatchObject({
      cliPath: ['payment', 'recover'],
      commandOperation: 'payment.recover',
      http: { method: 'POST', path: '/api/his/v1/payments/:paymentId/actions/recover' },
      mode: 'command',
      previewToken: 'none',
      requirements: { expectedVersions: true, idempotency: 'required' },
      risk: 'high-risk-write',
      roles: ['cashier'],
      skill: 'clinmesh-billing',
    })
    expect(operation.input.parse(input)).toEqual(input)
    expect(operation.http.encodeBody?.(input)).toEqual({
      expectedVersions: { 'ChargeItem/charge-1': '3' },
      input: { expectedPaymentVersion: 2 },
    })
    expect(operation.input.safeParse({ ...input, expectedPaymentVersion: 0 }).success).toBe(false)
    expect(operation.input.safeParse({ ...input, outcome: 'success' }).success).toBe(false)
  })

  it('reads one unified bill including unpaid registration charges', () => {
    const operation = getHisOperation('billing.case.get')
    expect(operation).toMatchObject({
      cliPath: ['billing', 'case', 'get'],
      http: { method: 'GET', path: '/api/his/v1/billing/cases/:caseId' },
      mode: 'query',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'read',
      roles: ['cashier'],
      skill: 'clinmesh-billing',
    })
    expect(operation.input.parse({ caseId: 'case-1' })).toEqual({ caseId: 'case-1', page: 1, pageSize: 20 })
    expect(operation.input.parse({ caseId: 'case-1', page: 2, pageSize: 1 })).toEqual({ caseId: 'case-1', page: 2, pageSize: 1 })
    expect(operation.input.safeParse({ caseId: 'case-1', pageSize: 101 }).success).toBe(false)
    expect(operation.input.safeParse({ caseId: 'case-1', patientId: 'other-patient' }).success).toBe(false)
    expect(operation.summary).toContain('未缴挂号费用')
    expect(operation.summary).toContain('挂号只读')
  })

  it('previews a bounded combination of payment methods and uncertain channel outcomes', () => {
    const operation = getHisOperation('payment.preview')
    const input = {
      caseId: 'case-1',
      category: 'laboratory',
      chargeItemId: 'charge-1',
      chargeVersion: 3,
      simulatorRule: 'ambiguous-decline',
      tenders: [{ method: 'cash', amountFen: 100 }, { method: 'mobile', amountFen: 200 }],
    }
    expect(operation.version).toBe(4)
    expect(operation.input.parse(input)).toEqual(input)
    expect(operation.input.parse({ ...input, category: 'examination' })).toEqual({ ...input, category: 'examination' })
    expect(operation.http.encodeBody?.(input)).toEqual({
      expectedVersions: { 'ChargeItem/charge-1': '3' },
      input: {
        caseId: 'case-1', category: 'laboratory', chargeItemId: 'charge-1', simulatorRule: 'ambiguous-decline',
        tenders: [{ method: 'cash', amountFen: 100 }, { method: 'mobile', amountFen: 200 }],
      },
    })
    expect(operation.input.safeParse({ ...input, simulatorRule: 'ambiguous-pending' }).success).toBe(true)
    expect(operation.input.safeParse({ ...input, tenders: undefined }).success).toBe(true)
    for (const tenders of [
      [],
      [{ method: 'cash', amountFen: 0 }],
      [{ method: 'mobile', amountFen: 0.5 }],
      [{ method: 'cash', amountFen: 100 }, { method: 'cash', amountFen: 200 }],
      [{ method: 'arbitrary-channel', amountFen: 100 }],
      [{ method: 'cash', amountFen: 100, url: 'https://example.com' }],
    ]) expect(operation.input.safeParse({ ...input, tenders }).success).toBe(false)
  })

  it('publishes only the implemented FHIR R5 read surfaces', () => {
    const operations = listHisOperations().filter(operation => operation.cliPath[0] === 'fhir')
    expect(operations.map(operation => ({
      id: operation.id,
      method: operation.http.method,
      mode: operation.mode,
      risk: operation.risk,
    }))).toEqual([
      { id: 'fhir.metadata.read', method: 'GET', mode: 'query', risk: 'read' },
      { id: 'fhir.resource.read', method: 'GET', mode: 'query', risk: 'read' },
      { id: 'fhir.resource.vread', method: 'GET', mode: 'query', risk: 'read' },
      { id: 'fhir.resource.history', method: 'GET', mode: 'query', risk: 'read' },
      { id: 'fhir.resource.search', method: 'GET', mode: 'query', risk: 'read' },
    ])
    expect(operations.every(operation => operation.http.method === 'GET')).toBe(true)
  })

  it('accepts only declared FHIR search parameters for the selected resource type', () => {
    const operation = getHisOperation('fhir.resource.search')
    const input = {
      parameters: {
        _count: '20',
        _total: 'accurate',
        name: '合成患者',
      },
      resourceType: 'Patient',
    }

    expect(operation.input.parse(input)).toEqual(input)
    expect(operation.http.encodeQuery?.(input)).toEqual(input.parameters)
    expect(() => operation.input.parse({
      parameters: { name: 'not-a-condition-parameter' },
      resourceType: 'Condition',
    })).toThrow()
    expect(() => operation.input.parse({
      parameters: { arbitrary: 'value' },
      resourceType: 'Patient',
    })).toThrow()
  })

  it('matches every operation from its HTTP method and concrete pathname only', () => {
    for (const operation of listHisOperations()) {
      const pathname = operation.http.path.replaceAll(/:[A-Za-z][A-Za-z0-9]*/g, 'test-id')
      expect(matchHisOperation(operation.http.method, pathname)?.id).toBe(operation.id)
    }
    for (const route of excludedHisRoutes) {
      const pathname = route.path.replaceAll(/:[A-Za-z][A-Za-z0-9]*/g, 'test-id')
      expect(matchHisOperation(route.method, pathname)).toBeUndefined()
    }
    expect(matchHisOperation('POST', '/api/his/v1/arbitrary')).toBeUndefined()
  })

  it('publishes Actor-scoped Command receipt lookup for ambiguous recovery', () => {
    const operation = getHisOperation('command.receipt.get')
    expect(operation).toMatchObject({
      cliPath: ['command', 'receipt', 'get'],
      http: { method: 'GET', path: '/api/his/v1/command-receipts' },
      mode: 'query',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'read',
    })
    const writes = listHisOperations().filter(candidate => (
      candidate.requirements.idempotency === 'required'
    ))
    expect(writes.every(candidate => candidate.commandOperation !== undefined)).toBe(true)
    expect(Object.fromEntries(writes
      .filter(candidate => candidate.commandOperation !== candidate.id)
      .map(candidate => [candidate.id, candidate.commandOperation]))).toEqual({
      'admin.authored-case-pack.prepare': 'synthetic-case.authored-pack.prepare',
      'admin.laboratory-services.publish': 'laboratory-service-publication.create',
      'admin.pci-case.prepare': 'synthetic-case.pci-source.prepare',
      [clinicalDocumentOperationIds.draftSet]: clinicalDocumentOperationIds.saveDraft,
      [clinicalDocumentOperationIds.previewSign]: clinicalDocumentOperationIds.storedPreviewSign,
      [clinicalDocumentOperationIds.sign]: clinicalDocumentOperationIds.storedSign,
      [clinicalDocumentOperationIds.cancelSign]: `clinical-${'document'}.cancel-sign`,
      'encounter.consultation.ask': 'consultation.ask-question',
      'encounter.consultation.reply.retry': 'consultation.reply.retry',
      'encounter.diagnosis.confirm': 'encounter.confirm-diagnosis',
      'encounter.diagnosis.draft.set': 'encounter.save-diagnosis-draft',
      'encounter.examination-request.draft.delete': 'examination-request.delete-draft',
      'encounter.examination-request.draft.set': 'examination-request.save-draft',
      'encounter.examination-request.issue': 'examination-request.issue',
      'encounter.imaging-request.draft.delete': 'imaging-request.delete-draft',
      'encounter.imaging-request.draft.set': 'imaging-request.save-draft',
      'encounter.imaging-request.issue': 'imaging-request.issue',
      'encounter.laboratory-request.draft.delete': 'laboratory-request.delete-draft',
      'encounter.laboratory-request.draft.set': 'laboratory-request.save-draft',
      'encounter.laboratory-request.issue': 'laboratory-request.issue',
      'encounter.medication-conclusion.confirm-none': 'encounter.confirm-no-medication',
      'encounter.medication-conclusion.withdraw-none': 'encounter.withdraw-no-medication',
      'encounter.pathology-request.draft.delete': 'pathology-request.delete-draft',
      'encounter.pathology-request.draft.set': 'pathology-request.save-draft',
      'encounter.pathology-request.issue': 'pathology-request.issue',
      'encounter.prescription.draft.delete': 'encounter.delete-prescription-draft',
      'encounter.prescription.draft.set': 'encounter.save-prescription-draft',
      'encounter.prescription.issue': 'encounter.issue-prescription',
      'patient.create': 'patient.create-synthetic',
      'registration.create': 'registration.register',
      'registration.synthetic-case.start': 'synthetic-case.start-outpatient-visit',
      'registration.synthetic-case.start-inpatient': 'synthetic-case.start-inpatient-visit',
      'service.complete': 'hospital-service.complete',
      'service.order': 'hospital-service.order',
      'triage.record': 'encounter.record-triage',
    })
  })

  it('assigns every operation to one discoverable Agent Skill', () => {
    const counts: Record<string, number> = {}
    for (const operation of listHisOperations()) {
      const skill = String(Reflect.get(operation, 'skill'))
      counts[skill] = (counts[skill] ?? 0) + 1
    }

    for (const command of ['claim-orphan', 'return-visit', 'issue-external', 'abnormal-followup']) {
      expect(getHisOperation(`longitudinal.closure.${command}`)).toMatchObject({
        skill: 'clinmesh-doctor', roles: ['outpatient-doctor'], identities: ['human'],
        cliPath: ['longitudinal', 'closure', command], mode: 'command',
      })
    }
    for (const query of ['list', 'read']) {
      expect(getHisOperation(`longitudinal.care-plan.${query}`)).toMatchObject({
        skill: 'clinmesh-doctor', roles: ['outpatient-doctor', 'followup-nurse'], identities: ['agent', 'human'],
        cliPath: ['longitudinal', 'care-plan', query], mode: 'query', risk: 'read',
      })
      expect(getHisOperation(`longitudinal.work-item.${query}`)).toMatchObject({
        skill: 'clinmesh-followup', roles: ['outpatient-doctor', 'followup-nurse'], identities: ['agent', 'human'],
        cliPath: ['longitudinal', 'work-item', query], mode: 'query', risk: 'read',
      })
    }
    expect(getHisOperation('longitudinal.work-item.outreach.list')).toMatchObject({
      skill: 'clinmesh-followup', roles: ['outpatient-doctor', 'followup-nurse'], identities: ['agent', 'human'],
      cliPath: ['longitudinal', 'work-item', 'outreach', 'list'], mode: 'query', risk: 'read',
    })
    for (const command of ['claim', 'record-contact', 'escalate', 'resolve']) {
      expect(getHisOperation(`longitudinal.work-item.${command}`)).toMatchObject({
        skill: 'clinmesh-followup', roles: ['followup-nurse', 'outpatient-doctor'], identities: ['human'],
        cliPath: ['longitudinal', 'work-item', command], mode: 'command', risk: 'write',
      })
    }
    expect(counts).toEqual({
      'clinmesh-administrator': 45,
      'clinmesh-billing': 18,
      'clinmesh-doctor': 135,
      'clinmesh-fhir': 5,
      'clinmesh-followup': 7,
      'clinmesh-inpatient': 135,
      'clinmesh-pharmacy': 4,
      'clinmesh-registration': 11,
      'clinmesh-shared': 7,
      'clinmesh-triage': 2,
    })
    for (const readId of ['inpatient.ward-monitoring.read', 'inpatient.monitoring.read'] as const) {
      expect(getHisOperation(readId)).toMatchObject({
        mode: 'query',
        ownerModule: 'inpatient',
        risk: 'read',
        roles: ['inpatient-doctor', 'ward-nurse', 'medical-records'],
        skill: 'clinmesh-inpatient',
      })
    }
    for (const writeId of ['inpatient.fluid-io.record', 'inpatient.glucose.record', 'inpatient.daily-care.record'] as const) {
      expect(getHisOperation(writeId)).toMatchObject({
        identities: ['human'],
        mode: 'command',
        ownerModule: 'inpatient',
        requirements: { expectedVersions: true, idempotency: 'required' },
        risk: 'high-risk-write',
        roles: ['ward-nurse', 'inpatient-doctor'],
        skill: 'clinmesh-inpatient',
      })
    }
  })

  it('publishes identity, error, preview, and server handler ownership metadata', () => {
    expect(listHisOperations().every(operation => (
      operation.identities.length > 0
      && operation.identities.every(identity => hisOperationIdentitySchema.safeParse(identity).success)
      && operation.error.safeParse({
        code: 'example',
        message: 'Example error',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      }).success
    ))).toBe(true)
    expect(listHisOperations()
      .filter(operation => operation.previewToken === 'required')
      .map(operation => operation.id)).toEqual([
      'payment.multi-charge.confirm',
      'inpatient.financial.refund.confirm',
      'inpatient.financial.payment.confirm',
      clinicalDocumentOperationIds.sign,
      'insurance.confirm',
      'refund.confirm',
      'payment.confirm',
      'inpatient.financial.insurance.confirm',
      'inpatient.payment.confirm',
      'inpatient.refund.confirm',
    ])
    expect(getHisOperation('reference.diagnoses.search').handlerOwner).toBe('ReferenceDataService')
    expect(getHisOperation('registration.synthetic-case.start').handlerOwner)
      .toBe('SyntheticCaseVisitService')
    expect(getHisOperation('registration.synthetic-case.list').handlerOwner)
      .toBe('SyntheticCaseVisitService')
    expect(getHisOperation('fhir.metadata.read').handlerOwner).toBe('FhirCapabilities')
    expect(getHisOperation('fhir.resource.search').handlerOwner).toBe('FhirRepository')
    expect(getHisOperation('patient.create').handlerOwner).toBe('WorkflowService')
  })

  it('publishes system identity enum, single-list identity invariants, sandbox-only worlds, 12 high-risk upgrades, and 3 financial preview corrections', () => {
    expect(hisOperationIdentitySchema.options).toEqual(['agent', 'human', 'system'])
    expect(hisOperationWorldSchema.options).toEqual(['sandbox', 'live'])

    const operations = listHisOperations()

    // W0-3c: tighten all existing command & draft writes to ['human'] except the single registered
    // recovery exception clinicalDocumentOperationIds.cancelSign (['agent', 'human']), keep all
    // query & preview operations at ['agent', 'human'], satisfy permanent identity invariants,
    // and never declare a second per-world identity list.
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
      'agent-write-approval.read',
    ])
    const systemAllowedWriteIds = new Set([
      'inbound.backfill.trigger',
      'inbound.dead-letter.retry',
    ])

    for (const operation of operations) {
      expect(operation.identities.length, operation.id).toBeGreaterThan(0)
      expect([...new Set(operation.identities)], operation.id).toEqual(operation.identities)
      for (const identity of operation.identities) {
        expect(hisOperationIdentitySchema.safeParse(identity).success, `${operation.id}: ${identity}`).toBe(true)
      }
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
      } else if (operation.id === clinicalDocumentOperationIds.cancelSign) {
        expect(operation.identities, operation.id).toEqual(['agent', 'human'])
      } else if (operation.id === 'outpatient.case.direct-intake' || operation.id === 'evidence.external-report.ingest') {
        expect(operation.identities, operation.id).toEqual(['human', 'system'])
      } else {
        expect(operation.identities, operation.id).toEqual(['human'])
      }
      expect(() => assertHisOperationIdentityInvariants(operation), operation.id).not.toThrow()
      const identityLikeKeys = Object.keys(operation).filter(key => /identit/i.test(key))
      expect(identityLikeKeys, operation.id).toEqual(['identities'])
      expect(operation.worlds.length, operation.id).toBeGreaterThan(0)
      expect([...new Set(operation.worlds)], operation.id).toEqual(operation.worlds)
      for (const world of operation.worlds) {
        expect(hisOperationWorldSchema.safeParse(world).success, `${operation.id}: ${world}`).toBe(true)
      }
    }

    expect(
      operations
        .filter(operation => (operation.mode === 'command' || operation.mode === 'draft') && operation.identities.includes('agent'))
        .map(operation => operation.id),
    ).toEqual([clinicalDocumentOperationIds.cancelSign])
    expect(
      operations
        .filter(operation => (
          (operation.mode === 'query' || operation.mode === 'preview' || operation.mode === 'propose')
          && !operation.identities.includes('agent')
        ))
        .map(operation => operation.id)
        .sort(),
    ).toEqual([
      'admin.duty-roster.list',
      'admin.model-usage.feature-quotas.read',
      'agent-write-approval.read',
      'clinical-changeset.sign.preview',
      'evidence.document.list',
      'personal-item.list',
      'voice.ambient-scribe.read',
      'workspace.events',
    ])
    expect(getHisOperation('clinical-changeset.sign.preview').identities).toEqual(['human'])

    const expectedSandboxOnlyIds = [
      'admin.authored-case-pack.prepare',
      'admin.authored-case-pack.read',
      'admin.consultation-mode.set',
      'admin.disease-packs.dev-reload',
      'admin.inpatient-monitoring-demo.prepare',
      'admin.pci-case.prepare',
      'doctor.consultation.participate',
      'encounter.consultation.ask',
      'encounter.consultation.reply.retry',
      'registration.synthetic-case.list',
      'registration.synthetic-case.start',
      'registration.synthetic-case.start-inpatient',
    ] as const
    const actualSandboxOnlyIds = operations
      .filter(operation => operation.worlds.length === 1 && operation.worlds[0] === 'sandbox')
      .map(operation => operation.id)
      .toSorted()
    expect(actualSandboxOnlyIds).toEqual([...expectedSandboxOnlyIds])
    for (const operation of operations) {
      if ((expectedSandboxOnlyIds as readonly string[]).includes(operation.id)) {
        expect(operation.worlds, operation.id).toEqual(['sandbox'])
      } else {
        expect(operation.worlds, operation.id).toEqual(['sandbox', 'live'])
      }
    }

    // 12 clinical/identity write operations upgraded to high-risk-write
    const upgradedHighRiskIds = [
      'patient.create',
      'registration.create',
      'doctor.case.bedside-questionnaire.record',
      'encounter.risk-assessment.record',
      'inpatient.investigation.acknowledge',
      'inpatient.vital-signs.record',
      'inpatient.risk-assessment.record',
      'inpatient.bedside-questionnaire.record',
    ] as const
    for (const id of upgradedHighRiskIds) {
      expect(getHisOperation(id).risk, id).toBe('high-risk-write')
    }

    // sign.cancel stays write (withdraws an unconsumed signing preparation only)
    expect(getHisOperation(clinicalDocumentOperationIds.cancelSign)).toMatchObject({
      identities: ['agent', 'human'],
      mode: 'command',
      risk: 'write',
      worlds: ['sandbox', 'live'],
    })

    // 3 inpatient post-settlement financial preview operations corrected from command to preview (risk stays write)
    for (const id of [
      'inpatient.financial.payment.preview',
      'inpatient.financial.refund.preview',
      'inpatient.financial.insurance.preview',
    ] as const) {
      expect(getHisOperation(id), id).toMatchObject({
        mode: 'preview',
        risk: 'write',
        worlds: ['sandbox', 'live'],
      })
    }
    expect(getHisOperation('inbound.dead-letter.discard')).toMatchObject({
      cliPath: ['admin', 'inbound', 'dead-letters', 'discard'],
      commandOperation: 'inbound.dead-letter.discard',
      handlerOwner: 'InboundReliabilityService',
      http: { method: 'POST', path: '/api/his/v1/inbound/dead-letters/:deadLetterId/actions/discard' },
      identities: ['human'],
      mode: 'command',
      ownerModule: 'kernel',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'high-risk-write',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      worlds: ['sandbox', 'live'],
    })
    for (const [id, mode, risk, identities] of [
      ['inbound.sources.list', 'query', 'read', ['agent', 'human', 'system']],
      ['inbound.dead-letters.list', 'query', 'read', ['agent', 'human', 'system']],
      ['inbound.backfill.trigger', 'command', 'write', ['human', 'system']],
      ['inbound.dead-letter.retry', 'command', 'write', ['human', 'system']],
    ] as const) {
      expect(getHisOperation(id), id).toMatchObject({
        handlerOwner: 'InboundReliabilityService',
        identities: [...identities],
        mode,
        ownerModule: 'kernel',
        risk,
        roles: ['administrator'],
        skill: 'clinmesh-administrator',
        worlds: ['sandbox', 'live'],
      })
    }
  })

  it('enforces that system identity is rejected on draft and high-risk-write operations while allowed on non-draft read/write operations', () => {
    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.draft.save',
      identities: ['human', 'system'],
      mode: 'draft',
      risk: 'write',
    })).toThrow(/cannot allow system identity: synthetic\.draft\.save/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.commit.high-risk',
      identities: ['system'],
      mode: 'command',
      risk: 'high-risk-write',
    })).toThrow(/cannot allow system identity: synthetic\.commit\.high-risk/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.draft.high-risk',
      identities: ['agent', 'system'],
      mode: 'draft',
      risk: 'high-risk-write',
    })).toThrow(/cannot allow system identity: synthetic\.draft\.high-risk/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.inbound.sync',
      identities: ['system'],
      mode: 'command',
      risk: 'write',
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.catalog.read',
      identities: ['agent', 'human', 'system'],
      mode: 'query',
      risk: 'read',
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.preview.write',
      identities: ['human', 'system'],
      mode: 'preview',
      risk: 'write',
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.draft.human-only',
      identities: ['human'],
      mode: 'draft',
      risk: 'write',
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.commit.human-only',
      identities: ['human'],
      mode: 'command',
      risk: 'high-risk-write',
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose',
      identities: ['agent', 'human'],
      mode: 'propose',
      requirements: { expectedVersions: false, idempotency: 'required' },
      risk: 'write',
      worlds: ['sandbox', 'live'],
    })).not.toThrow()

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose-bad-risk',
      identities: ['agent', 'human'],
      mode: 'propose',
      risk: 'high-risk-write',
    })).toThrow(/must declare risk 'write'/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose-no-agent',
      identities: ['human'],
      mode: 'propose',
      risk: 'write',
    })).toThrow(/must allow agent identity/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose-system',
      identities: ['agent', 'human', 'system'],
      mode: 'propose',
      risk: 'write',
    })).toThrow(/cannot allow system identity/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose-single-world',
      identities: ['agent', 'human'],
      mode: 'propose',
      risk: 'write',
      worlds: ['sandbox'],
    })).toThrow(/must allow both sandbox and live worlds/)

    expect(() => assertHisOperationIdentityInvariants({
      id: 'synthetic.mapping.propose-no-idempotency',
      identities: ['agent', 'human'],
      mode: 'propose',
      requirements: { expectedVersions: false, idempotency: 'none' },
      risk: 'write',
      worlds: ['sandbox', 'live'],
    })).toThrow(/must require idempotency/)
  })
})

it('功能检查开单与修订保留版本校验，门诊无逐份复核命令', () => {
  const draft = getHisOperation('encounter.examination-request.draft.set')
  const input = { encounterId: 'encounter-1', encounterVersion: '3', expectedDraftVersion: 0,
    serviceId: 'examination-ecg-12-lead', indication: '活动后心悸' }
  expect(draft.http.encodeBody?.(input)).toEqual({ expectedVersions: { 'Encounter/encounter-1': '3' },
    input: { expectedDraftVersion: 0, serviceId: 'examination-ecg-12-lead', indication: '活动后心悸' } })
  expect(draft.input.safeParse({ ...input, findings: '窦性心律' }).success).toBe(false)
  expect(draft.input.safeParse({ ...input, assetId: 'asset-1' }).success).toBe(false)
  expect(listHisOperations().filter(op => op.id.endsWith('-report.acknowledge'))).toEqual([])
  const correct = getHisOperation('examination-report.correct')
  expect(correct).toMatchObject({
    cliPath: ['examination-report', 'correct'],
    http: { method: 'POST', path: '/api/his/v1/examination-requests/:requestId/reports/:diagnosticReportId/actions/correct' },
    identities: ['human'],
    mode: 'command',
    ownerModule: 'diagnostics',
    risk: 'high-risk-write',
    roles: ['administrator'],
    skill: 'clinmesh-doctor',
  })
  expect(correct.requirements).toEqual({ expectedVersions: true, idempotency: 'required' })
  const correctInput = {
    conclusion: '窦性心律，未见明显 ST-T 改变。',
    diagnosticReportId: 'report-1',
    diagnosticReportVersion: '1',
    expectedRequestVersion: 4,
    reason: '复核心电图波形更正心室率',
    requestId: 'request-1',
    results: [{
      code: 'ventricular-rate',
      display: '心室率',
      interpretation: 'normal' as const,
      referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
      unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' as const },
      value: 76,
    }],
  }
  expect(correct.input.safeParse(correctInput).success).toBe(true)
  expect(correct.http.encodeBody?.(correctInput)).toEqual({
    expectedVersions: { 'DiagnosticReport/report-1': '1' },
    input: {
      conclusion: correctInput.conclusion,
      expectedRequestVersion: 4,
      reason: correctInput.reason,
      results: correctInput.results,
    },
  })
  for (const id of ['doctor.case.history.search', 'doctor.case.history.read']) {
    const operation = getHisOperation(id)
    expect(operation.roles).toEqual(['outpatient-doctor'])
    expect(operation.risk).toBe('read')
    expect(operation.input.safeParse({ caseId: 'case-1', source: 'case-truth', entryId: 'private' }).success).toBe(false)
  }
})

it('publishes shared deterministic guideline-topics queries', () => {
  const outpatientTopics = getHisOperation('doctor.case.guideline-topics.read')
  expect(outpatientTopics.roles).toEqual(['outpatient-doctor'])
  expect(outpatientTopics.risk).toBe('read')
  expect(outpatientTopics.input.safeParse({ caseId: 'case-1', topicId: 'acute-chest-pain-acs' }).success).toBe(true)
  expect(outpatientTopics.input.safeParse({ caseId: 'case-1', topicId: 'synthetic-pack-topic' }).success).toBe(true)
  expect(outpatientTopics.input.safeParse({ caseId: 'case-1', topicId: 'Invalid_Topic!' }).success).toBe(false)

  const inpatientTopics = getHisOperation('inpatient.guideline-topics.read')
  expect(inpatientTopics.roles).toEqual(['inpatient-doctor', 'ward-nurse', 'medical-records'])
  expect(inpatientTopics.risk).toBe('read')
  expect(inpatientTopics.input.safeParse({ admissionId: 'admission-1', topicId: 'contrast-kidney-hydration' }).success).toBe(true)
})

it('publishes read-only clinical quality preflight queries and clinicalOverride inputs across the seven gated commands', () => {
  const outpatientRead = getHisOperation('encounter.clinical-quality.read')
  expect(outpatientRead).toMatchObject({
    cliPath: ['encounter', 'clinical-quality', 'get'],
    http: { method: 'GET', path: '/api/his/v1/encounters/:encounterId/clinical-quality' },
    risk: 'read',
    roles: ['outpatient-doctor'],
    skill: 'clinmesh-doctor',
    version: 1,
  })
  expect(outpatientRead.input.parse({ encounterId: 'encounter-1', gate: 'outpatient-prescription' }))
    .toEqual({ encounterId: 'encounter-1', gate: 'outpatient-prescription' })

  const inpatientRead = getHisOperation('inpatient.clinical-quality.read')
  expect(inpatientRead).toMatchObject({
    cliPath: ['inpatient', 'clinical-quality'],
    http: { method: 'GET', path: '/api/his/v1/inpatient/admissions/:admissionId/clinical-quality' },
    risk: 'read',
    roles: ['inpatient-doctor'],
    skill: 'clinmesh-inpatient',
    version: 1,
  })
  expect(inpatientRead.input.safeParse({ admissionId: 'admission-1', gate: 'inpatient-order' }).success).toBe(false)
  expect(inpatientRead.input.safeParse({ admissionId: 'admission-1', gate: 'inpatient-order', catalogItemId: 'med-1', doseText: '500mg', frequencyCode: 'BID' }).success).toBe(true)

  const clinicalOverride = {
    reasonCode: 'documented-contraindication' as const,
    note: '活动性消化道出血，暂缓抗血小板治疗',
    acknowledgedAlerts: ['DISCHARGE_ANTIPLATELET_MISSING' as const],
  }
  const complete = getHisOperation('encounter.complete')
  expect(complete.version).toBe(4)
  expect(complete.http.encodeBody?.({ encounterId: 'enc-1', encounterVersion: '4', clinicalOverride }))
    .toEqual({ expectedVersions: { 'Encounter/enc-1': '4' }, input: { clinicalOverride } })

  const dischargeIssue = getHisOperation('inpatient.discharge.issue')
  expect(dischargeIssue.version).toBe(2)
  expect(dischargeIssue.http.encodeBody?.({ admissionId: 'adm-1', encounterVersion: '3', reason: '好转出院', clinicalOverride }))
    .toEqual({ input: { encounterVersion: '3', reason: '好转出院', clinicalOverride } })

  expect(getHisOperation('encounter.prescription.issue').version).toBe(8)
  expect(getHisOperation('doctor.case.get').version).toBe(24)
  expect(getHisOperation('doctor.completed-cases.get').version).toBe(9)
  expect(getHisOperation('doctor.case.history.read').version).toBe(3)
  expect(getHisOperation('inpatient.catalog.search').version).toBe(4)
  expect(getHisOperation('inpatient.clinical.catalog').version).toBe(5)
  expect(getHisOperation('inpatient.order.issue').version).toBe(10)
  expect(getHisOperation('inpatient.surgery.catalog').version).toBe(4)
  expect(getHisOperation('inpatient.surgery.catalog').roles).toEqual(['inpatient-doctor', 'ward-nurse', 'medical-records'])
  expect(getHisOperation('inpatient.surgery.read').version).toBe(6)
  expect(getHisOperation('inpatient.surgery.read').roles).toEqual(['inpatient-doctor', 'ward-nurse', 'medical-records'])
  expect(getHisOperation('inpatient.surgery.request').version).toBe(6)
  expect(getHisOperation('inpatient.surgery.check-preop').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.confirm-consent').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.cancel').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.start').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.record-material').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.record-medication').version).toBe(3)
  expect(getHisOperation('inpatient.surgery.correct-material').version).toBe(4)
  expect(getHisOperation('inpatient.surgery.supplement-material').version).toBe(4)
  expect(getHisOperation('inpatient.surgery.preview-completion').version).toBe(5)
  expect(getHisOperation('inpatient.surgery.complete').version).toBe(7)
  expect(getHisOperation('inpatient.surgery.execute').version).toBe(7)
  expect(getHisOperation('inpatient.surgery.convert-to-pci')).toMatchObject({
    cliPath: ['inpatient', 'convert-surgery-to-pci'],
    http: { method: 'POST', path: '/api/his/v1/inpatient/admissions/:admissionId/surgeries/convert-to-pci' },
    risk: 'high-risk-write',
    roles: ['inpatient-doctor'],
    skill: 'clinmesh-inpatient',
    version: 2,
  })
  expect(getHisOperation('inpatient.surgery.finalize-standby')).toMatchObject({
    cliPath: ['inpatient', 'finalize-surgery-standby'],
    http: { method: 'POST', path: '/api/his/v1/inpatient/admissions/:admissionId/surgeries/finalize-standby' },
    risk: 'high-risk-write',
    roles: ['inpatient-doctor'],
    skill: 'clinmesh-inpatient',
    version: 2,
  })
  expect(getHisOperation('inpatient.drg.simulate').version).toBe(7)
  expect(getHisOperation('inpatient.material-estimate.read').version).toBe(6)
  expect(getHisOperation('inpatient.pci-selection.confirm').version).toBe(3)
  expect(getHisOperation('inpatient.record.submit').version).toBe(3)
})

it('validates six-element surgery notice requests and structured one-procedure-one-consent inputs', () => {
  const request = getHisOperation('inpatient.surgery.request')
  const validNotice = {
    admissionId: 'adm-1',
    encounterVersion: '2',
    surgeryType: 'elective' as const,
    procedureId: 'hospital-surgery-3',
    catalogVersion: 1,
    plannedFor: '2026-08-25T09:00:00+08:00',
    locationId: 'location-catheterization-lab' as const,
    surgeonPractitionerId: 'practitioner-inpatient-doctor',
    assistantPractitionerId: 'practitioner-surgeon-attending',
    anesthesiaMethod: 'local-infiltration' as const,
    preopOrderPolicy: 'continue-active' as const,
    reason: '拟行冠脉支架置入',
  }
  expect(request.input.parse(validNotice)).toEqual(validNotice)
  expect(request.input.parse({ ...validNotice, preopOrderPolicy: 'stop-on-completion' })).toMatchObject({ preopOrderPolicy: 'stop-on-completion' })
  expect(request.input.safeParse({ ...validNotice, preopOrderPolicy: undefined }).success).toBe(false)
  const { preopOrderPolicy: _droppedPolicy, ...legacyV5Notice } = validNotice
  expect(request.input.safeParse({ ...legacyV5Notice, standbyAdHocPci: true }).success).toBe(false)
  expect(getHisOperation('inpatient.surgery.read').output.parse({
    admissionId: 'adm-1',
    encounterVersion: '2',
    virtualTime: '2026-08-25T08:00:00+08:00',
    requests: [{
      id: 'req-legacy',
      admissionId: 'adm-1',
      version: 1,
      status: 'requested',
      plannedProcedure: {
        id: 'hospital-surgery-3',
        version: 1,
        coding: {
          system: 'urn:clinmesh:classification:icd-9-cm-3-clinical',
          version: '3.0',
          code: '36.0700',
          display: '药物洗脱冠状动脉支架置入',
          category: '介入治疗',
          releaseId: 'clinmesh-surgery-subset-2026-10-20',
          sourceUrl: 'https://example.test/surgery',
          sourceSha256: 'a'.repeat(64),
          sourceLocator: 'row:3',
        },
        chargeDefinition: {
          id: 'charge-surgery-3',
          priceFen: 180000,
          unit: '次',
          synthetic: true,
          trigger: 'execution',
        },
      },
      plannedFor: '2026-08-25T09:00:00+08:00',
      reason: '升级前持久回执缺省 preopOrderPolicy',
      requestedAt: '2026-08-24T09:00:00+08:00',
      requestedBy: 'doctor',
      organizationId: 'org-1',
    }],
    executions: [],
    inProgress: [],
  })).toMatchObject({ requests: [{ id: 'req-legacy', preopOrderPolicy: 'continue-active' }] })
  expect(request.input.parse({ ...validNotice, standbyAdHocPci: true })).toEqual({ ...validNotice, standbyAdHocPci: true })
  const convert = getHisOperation('inpatient.surgery.convert-to-pci')
  expect(convert.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 3,
    procedureId: 'hospital-surgery-3',
    catalogVersion: 1,
  })).toMatchObject({ requestId: 'req-1', procedureId: 'hospital-surgery-3' })
  const finalize = getHisOperation('inpatient.surgery.finalize-standby')
  expect(finalize.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 3,
    note: '轻度狭窄，暂行药物保守治疗',
  })).toMatchObject({ requestId: 'req-1', note: '轻度狭窄，暂行药物保守治疗' })
  expect(request.input.safeParse({ ...validNotice, assistantPractitionerId: 'practitioner-inpatient-doctor' }).success).toBe(false)
  expect(request.input.safeParse({
    admissionId: 'adm-1',
    encounterVersion: '2',
    procedureId: 'hospital-surgery-3',
    catalogVersion: 1,
    plannedFor: '2026-08-25T09:00:00+08:00',
    reason: '缺少六要素',
  }).success).toBe(false)

  const consent = getHisOperation('inpatient.surgery.confirm-consent')
  expect(consent.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 1,
    expectedDiagnosisRevision: 0,
    signerRole: 'patient',
    signerName: '患者甲',
    patientChoice: 'agree',
  })).toMatchObject({ signerRole: 'patient', patientChoice: 'agree', expectedDiagnosisRevision: 0 })
  expect(consent.input.safeParse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 1,
    signerRole: 'patient',
    signerName: '患者甲',
    patientChoice: 'agree',
  }).success).toBe(false)
  expect(consent.input.safeParse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 1,
    expectedDiagnosisRevision: 1,
    signerRole: 'family-proxy',
    signerName: '家属乙',
    patientChoice: 'agree',
  }).success).toBe(false)
  expect(consent.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 1,
    expectedDiagnosisRevision: 2,
    signerRole: 'family-proxy',
    signerName: '家属乙',
    signerRelationship: '配偶',
    patientChoice: 'agree',
    individualizedRisks: '合并慢性肾脏病，已告知对比剂肾损水化预防',
  })).toMatchObject({ signerRole: 'family-proxy', signerRelationship: '配偶', expectedDiagnosisRevision: 2 })
})

it('accepts omitted routine surgery notes on the five routine operations while keeping legal and correction notes mandatory', () => {
  const start = getHisOperation('inpatient.surgery.start')
  expect(start.input.parse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 2, procedureId: 'proc-1', catalogVersion: 1 }))
    .toEqual({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 2, procedureId: 'proc-1', catalogVersion: 1 })
  expect(start.input.safeParse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 2, procedureId: 'proc-1', catalogVersion: 1, note: 'x'.repeat(2001) }).success).toBe(false)

  const execute = getHisOperation('inpatient.surgery.execute')
  expect(execute.input.parse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 2, procedureId: 'proc-1', catalogVersion: 1, materials: [] }))
    .toEqual({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 2, procedureId: 'proc-1', catalogVersion: 1, materials: [] })
  expect(execute.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 2,
    procedureId: 'proc-1',
    catalogVersion: 1,
    materials: [],
    medications: [{ medicationId: 'medication-pci-iohexol', catalogVersion: 1, doseText: '50 mL', quantity: 50, routeCode: 'IV' }],
  })).toMatchObject({
    medications: [{ medicationId: 'medication-pci-iohexol', quantity: 50, routeCode: 'IV' }],
  })
  expect(execute.input.safeParse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 2,
    procedureId: 'proc-1',
    catalogVersion: 1,
    materials: [],
    medications: [
      { medicationId: 'medication-pci-iohexol', catalogVersion: 1, doseText: '50 mL', quantity: 50, routeCode: 'IV' },
      { medicationId: 'medication-pci-iohexol', catalogVersion: 1, doseText: '20 mL', quantity: 20, routeCode: 'IV' },
    ],
  }).success).toBe(false)

  const recordMed = getHisOperation('inpatient.surgery.record-medication')
  expect(recordMed.input.parse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 3,
    executionId: 'exec-1',
    medication: { medicationId: 'medication-pci-heparin', catalogVersion: 1, doseText: '1 mL', quantity: 1, routeCode: 'IV' },
  })).toMatchObject({
    executionId: 'exec-1',
    medication: { medicationId: 'medication-pci-heparin', routeCode: 'IV' },
  })
  expect(recordMed.input.safeParse({
    admissionId: 'adm-1',
    requestId: 'req-1',
    expectedRequestVersion: 3,
    executionId: 'exec-1',
    medication: { medicationId: 'medication-pci-heparin', catalogVersion: 1, doseText: '1 mL', quantity: 1, routeCode: 'UNKNOWN', priceFen: 100 },
  }).success).toBe(false)

  const record = getHisOperation('inpatient.surgery.record-material')
  expect(record.input.parse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 3, executionId: 'exec-1', material: { materialId: 'mat-1', catalogVersion: 1, quantity: 1, reservationId: 'res-1', expectedReservationVersion: 1 } }))
    .toMatchObject({ executionId: 'exec-1', material: { reservationId: 'res-1', expectedReservationVersion: 1 } })

  const preview = getHisOperation('inpatient.surgery.preview-completion')
  expect(preview.input.parse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1', finalMaterials: [], releaseReservations: [] }))
    .toEqual({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1', finalMaterials: [], releaseReservations: [] })

  const complete = getHisOperation('inpatient.surgery.complete')
  expect(complete.input.parse({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1' }))
    .toEqual({ admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1' })

  for (const [id, payload] of [
    ['inpatient.surgery.check-preop', { admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 1 }],
    ['inpatient.surgery.confirm-consent', { admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 1 }],
    ['inpatient.surgery.cancel', { admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 1 }],
    ['inpatient.surgery.supplement-material', { admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1', material: { materialId: 'mat-1', catalogVersion: 1, quantity: 1 }, expectedCharge: { id: 'chg-1', priceFen: 100, unit: '根' } }],
    ['inpatient.surgery.correct-material', { admissionId: 'adm-1', requestId: 'req-1', expectedRequestVersion: 4, executionId: 'exec-1', materialUseId: 'use-1' }],
  ] as const) {
    expect(getHisOperation(id).input.safeParse(payload).success, id).toBe(false)
  }
})

it('publishes narrow read-only order set template and draft operations without raw override inputs', () => {
  const templates = getHisOperation('catalog.order-set-templates.list')
  expect(templates.roles).toEqual(['administrator', 'outpatient-doctor', 'inpatient-doctor'])
  expect(templates.risk).toBe('read')
  expect(templates.input.safeParse({ scope: 'outpatient' }).success).toBe(true)
  expect(templates.input.safeParse({ scope: 'pharmacy' }).success).toBe(false)

  const outpatientDrafts = getHisOperation('doctor.case.order-set-drafts.read')
  expect(outpatientDrafts.roles).toEqual(['outpatient-doctor'])
  expect(outpatientDrafts.risk).toBe('read')
  expect(outpatientDrafts.input.safeParse({ caseId: 'case-1', templateId: 'chest-pain-stat-workup' }).success).toBe(true)
  expect(outpatientDrafts.input.safeParse({ caseId: 'case-1', egfrOverride: 90 }).success).toBe(false)

  const inpatientDrafts = getHisOperation('inpatient.order-set-drafts.read')
  expect(inpatientDrafts.roles).toEqual(['inpatient-doctor'])
  expect(inpatientDrafts.risk).toBe('read')
  expect(inpatientDrafts.input.safeParse({ admissionId: 'admission-1', templateId: 'cin-perioperative-hydration' }).success).toBe(true)
  expect(inpatientDrafts.input.safeParse({ admissionId: 'admission-1', pulseBpm: 80 }).success).toBe(false)

  const angiography = getHisOperation('inpatient.angiography-reports.read')
  expect(angiography).toMatchObject({
    cliPath: ['inpatient', 'angiography-reports'],
    handlerOwner: 'InpatientService',
    http: { method: 'GET', path: '/api/his/v1/inpatient/admissions/:admissionId/angiography-reports' },
    mode: 'query',
    requirements: { expectedVersions: false, idempotency: 'none' },
    risk: 'read',
    roles: ['inpatient-doctor', 'ward-nurse', 'medical-records'],
    skill: 'clinmesh-inpatient',
    version: 1,
  })
  expect(angiography.input.parse({ admissionId: 'adm-1' })).toEqual({ admissionId: 'adm-1' })

  const packRead = getHisOperation('admin.authored-case-pack.read')
  expect(packRead).toMatchObject({
    cliPath: ['admin', 'authored-case-pack', 'get'],
    handlerOwner: 'ScenarioDataService',
    http: { method: 'GET', path: '/api/sim/v1/synthetic-cases/authored-pack' },
    mode: 'query',
    requirements: { expectedVersions: false, idempotency: 'none' },
    risk: 'read',
    roles: ['administrator'],
    skill: 'clinmesh-administrator',
    version: 1,
  })

  const packPrepare = getHisOperation('admin.authored-case-pack.prepare')
  expect(packPrepare).toMatchObject({
    cliPath: ['admin', 'authored-case-pack', 'prepare'],
    commandOperation: 'synthetic-case.authored-pack.prepare',
    handlerOwner: 'ScenarioDataService',
    http: { method: 'POST', path: '/api/sim/v1/synthetic-cases/authored-pack/prepare' },
    mode: 'command',
    requirements: { expectedVersions: true, idempotency: 'required' },
    risk: 'write',
    roles: ['administrator'],
    skill: 'clinmesh-administrator',
    version: 1,
  })
  expect(packPrepare.http.encodeBody?.({ expectedEpoch: 'epoch-1' })).toEqual({ input: { expectedEpoch: 'epoch-1' } })
  expect(packPrepare.input.safeParse({ expectedEpoch: 'epoch-1', rawBundle: {} }).success).toBe(false)
  const demoPrepare = getHisOperation('admin.inpatient-monitoring-demo.prepare')
  expect(demoPrepare).toMatchObject({
    cliPath: ['admin', 'inpatient-monitoring-demo', 'prepare'],
    mode: 'command',
    ownerModule: 'case-simulation',
    requirements: { expectedVersions: true, idempotency: 'required' },
    risk: 'write',
    roles: ['administrator'],
    skill: 'clinmesh-administrator',
    version: 1,
    worlds: ['sandbox'],
  })
  expect(demoPrepare.http.encodeBody?.({ expectedEpoch: 'epoch-1' })).toEqual({ input: { expectedEpoch: 'epoch-1' } })
  expect(demoPrepare.input.safeParse({ expectedEpoch: 'epoch-1', extra: true }).success).toBe(false)
  const localBatchIngest = getHisOperation('local-ingestion.batch.ingest')
  expect(localBatchIngest).toMatchObject({
    cliPath: ['local-ingestion', 'batch', 'ingest'],
    commandOperation: 'local-ingestion.batch.ingest',
    handlerOwner: 'LocalSourceIngestionService',
    http: { method: 'POST', path: '/api/his/v1/local-ingestion/batches' },
    identities: ['human'],
    mode: 'command',
    requirements: { expectedVersions: false, idempotency: 'required' },
    risk: 'high-risk-write',
    roles: ['administrator'],
    skill: 'clinmesh-administrator',
    version: 1,
    worlds: ['sandbox', 'live'],
  })
})

it('marks inpatient fact verification, disease-pack toggle, and prompt dismiss operations with expectedVersions false', () => {
  for (const operationId of [
    'inpatient.clinical-fact-verification.record',
    'inpatient.disease-packs.toggle',
    'inpatient.clinical-prompts.dismiss',
  ] as const) {
    const operation = getHisOperation(operationId)
    expect(operation.requirements).toEqual({
      expectedVersions: false,
      idempotency: 'required',
    })
  }
})

it('marks exactly the initial clinical-changeset step operations as previewable and forbids cache-mutating operations', () => {
  const expectedPreviewableIds = [
    clinicalDocumentOperationIds.draftSet,
    clinicalDocumentOperationIds.previewSign,
    clinicalDocumentOperationIds.sign,
    clinicalDocumentOperationIds.revise,
    'encounter.diagnosis.draft.set',
    'encounter.diagnosis.confirm',
    'encounter.laboratory-request.issue',
    'encounter.imaging-request.issue',
    'encounter.pathology-request.issue',
    'encounter.examination-request.issue',
    'encounter.prescription.draft.set',
    'encounter.prescription.issue',
    'encounter.medication-conclusion.confirm-none',
    'inpatient.order.issue',
    'inpatient.order.request-stop',
    'inpatient.investigation.issue',
    'inpatient.discharge.issue',
  ] as const

  const actualPreviewableIds = listHisOperations()
    .filter(operation => operation.previewable)
    .map(operation => operation.id)
    .toSorted()

  expect(actualPreviewableIds).toEqual([...expectedPreviewableIds].toSorted())

  for (const operation of listHisOperations()) {
    expect(typeof operation.previewable, operation.id).toBe('boolean')
    expect(() => assertHisOperationPreviewableInvariants(operation), operation.id).not.toThrow()
  }

  for (const id of expectedPreviewableIds) {
    const op = getHisOperation(id)
    expect(op.previewable, id).toBe(true)
    expect(isHisOperationPreviewable(op.id), id).toBe(true)
    if (op.commandOperation !== undefined) {
      expect(isHisOperationPreviewable(op.commandOperation), op.commandOperation).toBe(true)
    }
  }

  // 默认不可预演：非首批范围写操作、读操作与未知操作均不可预演
  for (const nonPreviewable of [
    'patient.create',
    'patient.create-synthetic',
    'patient.search',
    'encounter.complete',
    'unknown.non-existent.operation',
  ]) {
    expect(isHisOperationPreviewable(nonPreviewable), nonPreviewable).toBe(false)
  }

  // 带进程内缓存写入或医院配置包／手术目录相关的操作严禁标记为可预演
  const forbiddenIds = [
    'inpatient.surgery.request',
    'inpatient.surgery.record-material',
    'inpatient.surgery.complete',
    'inpatient.surgery.convert-to-pci',
    'admin.laboratory-services.publish',
    'admin.deployment-policy.update',
    'admin.disease-packs.disable',
      'admin.disease-packs.enable',
    'admin.integration-assessment.confirm',
    'catalog.concept-mappings.approve',
    'catalog.concept-mappings.deprecate',
  ] as const
  for (const id of forbiddenIds) {
    const op = getHisOperation(id)
    expect(op.previewable, id).toBe(false)
    expect(isPreviewableForbiddenOperation(op), id).toBe(true)
    expect(() => assertHisOperationPreviewableInvariants({ ...op, previewable: true }), id).toThrow(
      /cannot be marked previewable/i,
    )
  }

  // 查询与提议模式操作也不允许标记为可预演
  const queryOp = getHisOperation('patient.search')
  expect(() => assertHisOperationPreviewableInvariants({ ...queryOp, previewable: true })).toThrow(
    /cannot be marked previewable/i,
  )
  const proposeOp = getHisOperation('catalog.concept-mappings.propose')
  expect(() => assertHisOperationPreviewableInvariants({ ...proposeOp, previewable: true })).toThrow(
    /cannot be marked previewable/i,
  )
})
