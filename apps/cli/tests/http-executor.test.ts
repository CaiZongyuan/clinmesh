import { describe, expect, it, vi } from 'vitest'
import { createHttpExecutor } from '../src/http-executor.ts'

describe('HIS HTTP operation executor', () => {
  it('encodes a declared action context as strict JSON without forwarding admissionId', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      blockedAuditCount: 0, cards: [], evaluatedAt: '2026-12-10T00:00:00Z', historicalReplay: null,
      llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'admission-1', subjectKind: 'inpatient',
    }))
    const execute = createHttpExecutor({ baseUrl: 'http://localhost', credential: { kind: 'human', cookie: 'synthetic' }, fetch })
    const actionContext = { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }
    await execute('inpatient.clinical-prompts.read', { admissionId: 'admission-1', timing: 'action', actionContext })
    const url = new URL(String(fetch.mock.calls[0]![0]))
    expect(url.pathname).toBe('/api/his/v1/inpatient/admissions/admission-1/clinical-prompts')
    expect(JSON.parse(url.searchParams.get('actionContext')!)).toEqual(actionContext)
    expect(url.searchParams.get('timing')).toBe('action')
    expect(url.searchParams.has('admissionId')).toBe(false)
  })

  it('encodes a Catalog query and validates the response for a human session', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      items: [],
      page: 2,
      pageSize: 20,
      releaseId: 'reference-release-current',
      total: 0,
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { cookie: 'better-auth.session_token=synthetic', kind: 'human' },
      fetch,
    })

    await expect(execute('reference.diagnoses.search', {
      page: 2,
      pageSize: 20,
      query: '糖尿病',
    })).resolves.toMatchObject({ page: 2, total: 0 })

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toBe(
      'http://127.0.0.1:51868/api/his/v1/reference-catalogs/diagnoses?page=2&pageSize=20&query=%E7%B3%96%E5%B0%BF%E7%97%85',
    )
    expect(init).toMatchObject({
      headers: {
        accept: 'application/json',
        cookie: 'better-auth.session_token=synthetic',
      },
      method: 'GET',
    })
    expect(init.body).toBeUndefined()
  })

  it('encodes a versioned diagnosis draft write for an injected Agent token', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      auditId: 'audit-1',
      data: { draftVersion: 1 },
      effects: [],
      requestId: 'request-1',
      warnings: [],
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch,
    })

    await execute('encounter.diagnosis.draft.set', {
      encounterId: 'encounter-1',
      encounterVersion: '3',
      entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
      expectedDraftVersion: 0,
    }, { idempotencyKey: 'diagnosis-draft-call-1' })

    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toBe(
      'http://127.0.0.1:51868/api/his/v1/encounters/encounter-1/diagnosis/draft',
    )
    expect(init).toMatchObject({
      body: JSON.stringify({
        expectedVersions: { 'Encounter/encounter-1': '3' },
        input: {
          entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
          expectedDraftVersion: 0,
        },
      }),
      headers: {
        accept: 'application/json',
        authorization: 'Bearer cma_synthetic_task_token',
        'content-type': 'application/json',
        'idempotency-key': 'diagnosis-draft-call-1',
      },
      method: 'PUT',
    })
  })

  it('encodes one declared FHIR search without forwarding the resource type as a parameter', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      entry: [],
      link: [],
      resourceType: 'Bundle',
      total: 0,
      type: 'searchset',
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch,
    })

    await execute('fhir.resource.search', {
      parameters: {
        _count: '20',
        _total: 'accurate',
        name: '合成患者',
      },
      resourceType: 'Patient',
    })

    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toBe(
      'http://127.0.0.1:51868/fhir/R5/Patient?_count=20&_total=accurate&name=%E5%90%88%E6%88%90%E6%82%A3%E8%80%85',
    )
    expect(init).toMatchObject({ method: 'GET' })
  })

  it('maps a FHIR OperationOutcome to the structured CLI error contract', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      issue: [{
        code: 'not-supported',
        diagnostics: 'Search parameter name is not supported for Condition',
        severity: 'error',
      }],
      resourceType: 'OperationOutcome',
    }, { status: 400 }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch,
    })

    await expect(execute('fhir.resource.search', {
      parameters: { patient: 'Patient/patient-1' },
      resourceType: 'Condition',
    })).rejects.toMatchObject({
      problem: {
        code: 'not-supported',
        message: 'Search parameter name is not supported for Condition',
        operationId: 'fhir.resource.search',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      },
    })
  })

  it('treats an interrupted successful write response body as ambiguous', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('response body lost'))
      },
    })
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch: vi.fn().mockResolvedValue(new Response(body, { status: 200 })),
    })

    await expect(execute('patient.create', {
      birthDate: '1992-05-06',
      gender: 'female',
      identifier: 'SYN-RESPONSE-LOST',
      name: '合成患者',
    }, { idempotencyKey: 'patient-response-lost-1' })).rejects.toMatchObject({
      exitCode: 7,
      problem: {
        code: 'ambiguous_outcome',
        idempotencyKey: 'patient-response-lost-1',
        operationId: 'patient.create',
        outcome: 'ambiguous',
        type: 'network',
      },
    })
  })

  it.each([
    {
      failure: 'transport failure',
      request: async (): Promise<Response> => { throw new Error('connection lost') },
      exitCode: 4, code: 'transport_error', retryable: true, type: 'network',
    },
    {
      failure: 'malformed JSON',
      request: async () => new Response('{', { status: 200 }),
      exitCode: 4, code: 'transport_error', retryable: true, type: 'network',
    },
    {
      failure: 'interrupted response body',
      request: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error('response body lost')) },
      }), { status: 200 }),
      exitCode: 4, code: 'transport_error', retryable: true, type: 'network',
    },
    {
      failure: 'invalid response schema',
      request: async () => Response.json({ unexpected: true }),
      exitCode: 8, code: 'invalid_response', retryable: false, type: 'protocol',
    },
    {
      failure: 'HTTP 503',
      request: async () => Response.json({ error: {
        code: 'INTERNAL_ERROR', message: 'The Server could not build the preview',
      } }, { status: 503 }),
      exitCode: 1, code: 'INTERNAL_ERROR', retryable: false, type: 'api',
    },
  ])('keeps a POST preview $failure on the read recovery path', async ({ request, exitCode, code, retryable, type }) => {
    const fetch = vi.fn(request)
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch,
    })

    await expect(execute('inpatient.surgery.preview-completion', {
      admissionId: 'admission-1', requestId: 'surgery-request-1',
      expectedRequestVersion: 4, executionId: 'execution-1', note: '合成最终用量核实',
      finalMaterials: [], releaseReservations: [],
    })).rejects.toMatchObject({
      exitCode,
      problem: {
        code, retryable, type, operationId: 'inpatient.surgery.preview-completion',
        outcome: 'definitely_not_sent', message: expect.not.stringContaining('Command receipt'),
      },
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: 'POST' }))
  })

  it('treats an invalid successful write response schema as ambiguous', async () => {
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch: vi.fn().mockResolvedValue(Response.json({ unexpected: true })),
    })

    await expect(execute('patient.create', {
      birthDate: '1992-05-06',
      gender: 'female',
      identifier: 'SYN-INVALID-RESPONSE',
      name: '合成患者',
    }, { idempotencyKey: 'patient-invalid-response-1' })).rejects.toMatchObject({
      exitCode: 7,
      problem: {
        code: 'invalid_response',
        idempotencyKey: 'patient-invalid-response-1',
        operationId: 'patient.create',
        outcome: 'ambiguous',
        type: 'protocol',
      },
    })
  })

  it('treats a write HTTP 5xx response as ambiguous', async () => {
    const correlationId = '01991234-7abc-7def-8abc-0123456789ab'
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch: vi.fn().mockResolvedValue(Response.json({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'The Server failed after accepting the request',
        },
      }, {
        headers: { 'X-Correlation-Id': correlationId },
        status: 503,
      })),
    })

    await expect(execute('patient.create', {
      birthDate: '1992-05-06',
      gender: 'female',
      identifier: 'SYN-WRITE-5XX',
      name: 'Synthetic Patient',
    }, { idempotencyKey: 'patient-write-5xx-1' })).rejects.toMatchObject({
      exitCode: 7,
      problem: {
        code: 'ambiguous_outcome',
        correlationId,
        idempotencyKey: 'patient-write-5xx-1',
        operationId: 'patient.create',
        outcome: 'ambiguous',
        retryable: false,
        type: 'api',
      },
    })
  })

  it('preserves server error reason codes on 409 conflict responses', async () => {
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch: vi.fn().mockResolvedValue(Response.json({
        error: {
          code: 'CATALOG_CONFLICT',
          message: 'The confirmed diagnosis does not allow medication-oseltamivir',
          reason: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
          details: { medicationCatalogItemIds: ['medication-oseltamivir'] },
        },
      }, { status: 409 })),
    })

    await expect(execute('encounter.prescription.issue', {
      encounterId: 'encounter-1',
      encounterVersion: '2',
      expectedDraftVersion: 1,
    }, { idempotencyKey: 'prescription-issue-conflict-1' })).rejects.toMatchObject({
      exitCode: 5,
      problem: {
        code: 'CATALOG_CONFLICT',
        details: { medicationCatalogItemIds: ['medication-oseltamivir'] },
        outcome: 'definitely_not_sent',
        reason: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
        retryable: false,
        type: 'conflict',
      },
    })
  })

  it('preserves structured clinicalQuality payloads on 409 clinical quality responses', async () => {
    const clinicalQuality = {
      evaluatedAt: '2026-11-18T10:00:00+08:00',
      gate: 'outpatient-completion' as const,
      redLines: [],
      alerts: [{
        code: 'CHEST_PAIN_WORKUP_INCOMPLETE' as const,
        tier: 'alert' as const,
        message: '急性胸痛尚未完成心电图或心肌损伤标志物评估',
        evidence: [{ label: '主诊断 R07.400', reference: 'Condition/cond-1' }],
      }],
    }
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic_task_token' },
      fetch: vi.fn().mockResolvedValue(Response.json({
        error: {
          code: 'CLINICAL_QUALITY_ALERT',
          message: clinicalQuality.alerts[0]!.message,
          clinicalQuality,
        },
      }, { status: 409 })),
    })

    await expect(execute('encounter.complete', {
      encounterId: 'encounter-1',
      encounterVersion: '4',
    }, { idempotencyKey: 'complete-quality-alert-1' })).rejects.toMatchObject({
      exitCode: 5,
      problem: {
        code: 'CLINICAL_QUALITY_ALERT',
        clinicalQuality,
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'conflict',
      },
    })
  })
})
