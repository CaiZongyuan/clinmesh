import { createDefaultIntegrationAssessmentChecklist } from '@clinmesh/contracts/integration-assessment'
import type { AgentCapabilityGrantPurpose } from '@clinmesh/contracts/agent'
import type { WorldMode } from '@clinmesh/contracts/his'
import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertCliOperationPolicy, runCli } from '../src/cli.ts'
import { createHttpExecutor } from '../src/http-executor.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

function humanContext(worldMode: WorldMode = 'sandbox') {
  return {
    actor: {
      actorId: 'actor-outpatient-doctor',
      actorKind: 'human' as const,
      epoch: 'epoch-1',
      locationId: 'location-outpatient-doctor',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor' as const,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [],
    user: {
      email: 'doctor@demo.clinmesh.local',
      id: 'user-doctor',
      name: '合成门诊医生',
    },
    worldMode,
  }
}

function agentContext(input: {
  readonly operationIds: readonly string[]
  readonly purpose: AgentCapabilityGrantPurpose
  readonly worldMode: WorldMode
}) {
  return {
    actor: {
      actorId: 'agent-actor-1',
      epoch: 'epoch-1',
      locationId: 'location-cashier',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-cashier',
      practitionerRoleId: 'practitioner-role-cashier',
      roleCode: 'cashier' as const,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    agent: {
      agentClientId: '11111111-1111-4111-8111-111111111111',
      name: 'Synthetic CLI agent',
    },
    grant: {
      expiresAt: '2026-12-08T01:00:00.000Z',
      grantId: '22222222-2222-4222-8222-222222222222',
      operationIds: [...input.operationIds],
      policyVersion: 1,
      purpose: input.purpose,
    },
    purpose: input.purpose,
    worldMode: input.worldMode,
  }
}

describe('catalog-backed operation execution', () => {
  it('合并确认与原款恢复只编码全费用版本，项目退款保留显式原分配', async () => {
    const charges = [{ chargeItemId: 'lab', chargeVersion: 2 }, { chargeItemId: 'imaging', chargeVersion: 3 }]
    const versions = { 'ChargeItem/lab': '2', 'ChargeItem/imaging': '3' }
    const payment = { kind: 'multi-charge', paymentId: 'original-payment', version: 1, caseId: 'case', patientId: 'patient', encounterId: 'encounter',
      amountFen: 8800, outcome: 'ambiguous', tenders: [{ method: 'cash', amountFen: 8800 }],
      allocations: charges.map((charge, index) => ({ ...charge, amountFen: index === 0 ? 800 : 8000, remainingFen: index === 0 ? 800 : 8000, status: 'ambiguous' })) }
    const allocationInput = { paymentId: 'original-payment', chargeItemId: 'imaging', amountFen: 500, expectedSourceVersion: 1, simulatorRule: 'success' }
    const cases = [
      { id: 'payment.multi-charge.confirm', purpose: 'evaluation' as const, command: ['payment', 'confirm-multi-charge'], input: { previewId: 'preview', commitToken: 'synthetic-reviewed-token', charges },
        path: '/payments/preview/actions/confirm-multi-charge', body: { expectedVersions: versions, input: { commitToken: 'synthetic-reviewed-token' } }, data: payment },
      { id: 'payment.multi-charge.recover', purpose: 'evaluation' as const, command: ['payment', 'recover-multi-charge'], input: { paymentId: 'original-payment', expectedPaymentVersion: 1, charges },
        path: '/payments/original-payment/actions/recover-multi-charge', body: { expectedVersions: versions, input: { expectedPaymentVersion: 1 } }, data: payment },
      { id: 'refund.allocation.preview', purpose: 'assist' as const, command: ['refund', 'preview-allocation'], input: { ...allocationInput, chargeVersion: 3 }, path: '/refunds/actions/preview-allocation',
        body: { expectedVersions: { 'ChargeItem/imaging': '3' }, input: allocationInput }, data: { previewId: 'refund-preview', commitToken: 'synthetic-reviewed-token',
          sourceId: 'original-payment', chargeItemId: 'imaging', amountFen: 500, refundableFen: 500, expectedSourceVersion: 1, expectedOutcome: 'success', expiresAt: '2026-11-10T00:05:00Z' } },
    ]
    for (const scenario of cases) {
      const stdout = captureStream(), stderr = captureStream()
      const fetch = vi.fn().mockResolvedValue(Response.json({ auditId: 'audit', effects: [], requestId: 'request', warnings: [], data: scenario.data }))
      const execute = createHttpExecutor({ baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch })
      const readContext = async () => agentContext({ operationIds: [scenario.id], purpose: scenario.purpose, worldMode: 'sandbox' })
      const args = [...scenario.command, '--input', '-', '--idempotency-key', 'synthetic-original-key']
      expect(await runCli(args, { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext, readStdin: async () => JSON.stringify(scenario.input) })).toBe(0)
      const [url, request] = fetch.mock.calls[0]!
      expect(String(url)).toBe(`http://127.0.0.1:51868/api/his/v1${scenario.path}`)
      expect(JSON.parse(request.body)).toEqual(scenario.body)
      expect(await runCli(args, { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext,
        readStdin: async () => JSON.stringify({ ...scenario.input, allocations: [{ chargeItemId: 'imaging', amountFen: 1 }] }) })).toBe(2)
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  })

  it('多费用预览只发送精确原费用版本和ID，不接受客户端分摊金额', async () => {
    const stdout = captureStream(), stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({ auditId: 'audit-preview', effects: [], requestId: 'request-preview', warnings: [],
      data: { amountFen: 8800, caseId: 'case', patientId: 'patient', encounterId: 'encounter',
        charges: [
          { chargeItemId: 'lab', chargeVersion: 1, category: 'laboratory', descriptionZh: '合成检验', descriptionEn: 'Laboratory', amountFen: 800, paidFen: 0, insuranceFen: 0, remainingFen: 800, collectionAmountFen: 800 },
          { chargeItemId: 'imaging', chargeVersion: 2, category: 'imaging', descriptionZh: '合成放射', descriptionEn: 'Imaging', amountFen: 8000, paidFen: 0, insuranceFen: 0, remainingFen: 8000, collectionAmountFen: 8000 },
        ], channel: 'synthetic-payment', commitToken: 'synthetic-token', expectedOutcome: 'success', expiresAt: '2026-11-10T08:05:00Z', previewId: 'preview-multi',
        totalFen: 8800, paidFen: 0, insuranceFen: 0, remainingFen: 8800, tenders: [{ method: 'cash', amountFen: 8800 }] },
    }))
    const execute = createHttpExecutor({ baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch })
    const readContext = async () => agentContext({ operationIds: ['payment.multi-charge.preview'], purpose: 'assist', worldMode: 'sandbox' })
    const input = { caseId: 'case', charges: [{ chargeItemId: 'lab', chargeVersion: 1 }, { chargeItemId: 'imaging', chargeVersion: 2 }], simulatorRule: 'success' }
    expect(await runCli(['payment', 'preview-multi-charge', '--input', '-', '--idempotency-key', 'multi-preview'],
      { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext, readStdin: async () => JSON.stringify(input) })).toBe(0)
    expect(stderr.value()).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, request] = fetch.mock.calls[0]!
    expect(String(url)).toBe('http://127.0.0.1:51868/api/his/v1/payments/actions/preview-multi-charge')
    expect(JSON.parse(request.body)).toEqual({ expectedVersions: { 'ChargeItem/lab': '1', 'ChargeItem/imaging': '2' },
      input: { caseId: 'case', chargeItemIds: ['lab', 'imaging'], simulatorRule: 'success' } })
    expect(JSON.parse(stdout.value())).toMatchObject({ ok: true, operation: { id: 'payment.multi-charge.preview' }, data: { data: { amountFen: 8800 } } })
    const invalid = { ...input, charges: input.charges.map(charge => ({ ...charge, amountFen: 1 })) }
    expect(await runCli(['payment', 'preview-multi-charge', '--input', '-', '--idempotency-key', 'multi-invalid'],
      { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext, readStdin: async () => JSON.stringify(invalid) })).toBe(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['laboratory', 'imaging', 'pathology', 'medication'])(
    'keeps two %s charge targets in one encounter distinct through payment preview HTTP requests', async category => {
      const stdout = captureStream(), stderr = captureStream()
      const charges = ['charge-first', 'charge-second'].map(chargeItemId => ({
        amountFen: 800, category, chargeItemId, chargeVersion: 3,
        descriptionEn: 'Synthetic service', descriptionZh: '合成收费项目',
        paidFen: 0, remainingFen: 800, status: 'billable',
      }))
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({
        accountId: 'account-1', caseId: 'case-1', encounterId: 'encounter-1', charges,
        paidFen: 0, remainingFen: 1600, totalFen: 1600, payments: [],
        paymentsPagination: { page: 1, pageSize: 20, total: 0 },
        patient: { id: 'patient-1', identifier: 'CM-SYNTHETIC-1', name: '合成收费患者', synthetic: true, versionId: '1' },
      }))
      for (const chargeItemId of ['charge-first', 'charge-second']) {
        fetch.mockResolvedValueOnce(Response.json({
          auditId: 'audit-preview', effects: [], requestId: 'request-preview', warnings: [],
          data: { allocations: [{ amountFen: 800, chargeItemId }], amountFen: 800,
            channel: 'synthetic-payment', chargeItemId, chargeVersion: 3,
            commitToken: 'synthetic-preview-token', expectedOutcome: 'success',
            expiresAt: '2026-10-26T08:05:00Z', previewId: `preview-${chargeItemId}` },
        }))
      }
      const execute = createHttpExecutor({
        baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch,
      })
      const readContext = async () => agentContext({
        operationIds: ['billing.case.get', 'payment.preview'],
        purpose: 'assist',
        worldMode: 'sandbox',
      })
      expect(await runCli(['billing', 'case', 'get', '--case-id', 'case-1'],
        { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext })).toBe(0)
      expect(JSON.parse(stdout.value())).toMatchObject({ data: { encounterId: 'encounter-1', charges } })
      for (const chargeItemId of ['charge-first', 'charge-second']) {
        expect(await runCli(['payment', 'preview', '--case-id', 'case-1', '--category', category,
          '--charge-item-id', chargeItemId, '--charge-version', '3', '--simulator-rule', 'success',
          '--idempotency-key', `preview-${chargeItemId}`],
        { stdout: stdout.stream, stderr: stderr.stream }, { authMode: 'agent', execute, readContext })).toBe(0)
      }
      expect(stderr.value()).toBe('')
      expect(fetch.mock.calls.slice(1).map(([url, request]) => ({
        url: String(url), key: request.headers['idempotency-key'], body: JSON.parse(request.body),
      }))).toEqual([
        { url: 'http://127.0.0.1:51868/api/his/v1/payments/actions/preview', key: 'preview-charge-first',
          body: { expectedVersions: { 'ChargeItem/charge-first': '3' },
            input: { caseId: 'case-1', category, chargeItemId: 'charge-first', simulatorRule: 'success' } } },
        { url: 'http://127.0.0.1:51868/api/his/v1/payments/actions/preview', key: 'preview-charge-second',
          body: { expectedVersions: { 'ChargeItem/charge-second': '3' },
            input: { caseId: 'case-1', category, chargeItemId: 'charge-second', simulatorRule: 'success' } } },
      ])
    },
  )

  it('queries the original refund with its reviewed version and never forwards a new amount or outcome', async () => {
    const stdout = captureStream(), stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({ auditId: 'audit-refund', effects: [], requestId: 'request-refund', warnings: [],
      data: { refundId: 'refund-1', sourceKind: 'outpatient-payment', sourceId: 'payment-1', basisId: 'outpatient-charge:charge-1',
        ownerKind: 'outpatient', ownerId: 'case-1', amountFen: 300, initialOutcome: 'ambiguous', outcome: 'declined',
        correlationId: 'sim-refund-1', createdAt: '2026-10-22T00:00:00Z', resolvedAt: '2026-10-22T00:01:00Z', version: 2 } }))
    const execute = createHttpExecutor({ baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch })
    const result = await runCli(['refund', 'recover', '--refund-id', 'refund-1', '--expected-refund-version', '1',
      '--charge-item-id', 'charge-1', '--charge-version', '4', '--idempotency-key', 'refund-recovery-1'],
    { stdout: stdout.stream, stderr: stderr.stream }, {
      authMode: 'agent',
      execute,
      readContext: async () => agentContext({ operationIds: ['refund.recover'], purpose: 'evaluation', worldMode: 'sandbox' }),
    })
    expect(result).toBe(0)
    expect(stderr.value()).toBe('')
    const [url, request] = fetch.mock.calls[0]!
    expect(String(url)).toBe('http://127.0.0.1:51868/api/his/v1/refunds/refund-1/actions/recover')
    expect(JSON.parse(request.body)).toEqual({ expectedVersions: { 'ChargeItem/charge-1': '4' }, input: { expectedRefundVersion: 1 } })
    expect(request.headers['idempotency-key']).toBe('refund-recovery-1')
    expect(JSON.parse(stdout.value())).toMatchObject({ ok: true, operation: { id: 'refund.recover' }, data: { data: { outcome: 'declined' } } })
  })
  it.each(['confirm','cancel'] as const)('binds insurance %s to its target path and preserves the original reviewed input',async action=>{
    const stdout=captureStream(),stderr=captureStream()
    const fetch=vi.fn().mockResolvedValue(Response.json({auditId:'audit-1',effects:[],requestId:'request-1',warnings:[],data:{target:{kind:'outpatient',id:'case-1'},balance:{patientId:'patient-1',year:'2026',version:2,accountFen:0,eligibleFen:0,fundFen:0,outpatientEligibleFen:0,outpatientFundFen:0,inpatientEligibleFen:0,inpatientFundFen:0},activeSettlements:[],history:[]}}))
    const execute=createHttpExecutor({baseUrl:'http://127.0.0.1:51868',credential:{kind:'agent',token:'cma_synthetic'},fetch})
    const flags=action==='confirm'?['--preview-id','preview-1','--commit-token','synthetic-commit-token-1']:['--settlement-id','settlement-1','--expected-balance-version','1']
    expect(await runCli(['insurance',action,'--kind','outpatient','--id','case-1',...flags,'--idempotency-key','original-insurance-key'],{stdout:stdout.stream,stderr:stderr.stream},{
      authMode:'agent',
      execute,
      readContext: async () => agentContext({ operationIds: [`insurance.${action}`], purpose: 'evaluation', worldMode: 'sandbox' }),
    })).toBe(0)
    expect(stderr.value()).toBe('')
    const [url,request]=fetch.mock.calls[0]!
    expect(String(url)).toBe(`http://127.0.0.1:51868/api/his/v1/insurance/outpatient/case-1/${action}`)
    expect(request.headers).toMatchObject({'idempotency-key':'original-insurance-key'})
    expect(JSON.parse(request.body)).toEqual({expectedVersions:{},input:action==='confirm'?{previewId:'preview-1',commitToken:'synthetic-commit-token-1'}:{settlementId:'settlement-1',expectedBalanceVersion:1}})
  })

  it('reads a unified bill through the cashier command without forwarding the case as a query parameter', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({
      accountId: 'account-1', caseId: 'case-1', encounterId: 'encounter-1',
      charges: [{ amountFen: 1000, category: 'registration', chargeItemId: 'charge-registration',
        chargeVersion: 1, descriptionEn: 'Registration', descriptionZh: '挂号费',
        paidFen: 0, remainingFen: 1000, status: 'billable' }],
      paidFen: 0, remainingFen: 1000, totalFen: 1000, payments: [], paymentsPagination: { page: 2, pageSize: 10, total: 0 },
      patient: { id: 'patient-1', identifier: 'CM-SYNTHETIC-1', name: '合成收费患者', synthetic: true, versionId: '1' },
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch,
    })
    const exitCode = await runCli(['billing', 'case', 'get', '--case-id', 'case-1', '--page', '2', '--page-size', '10'], {
      stdout: stdout.stream, stderr: stderr.stream,
    }, {
      authMode: 'agent',
      execute,
      readContext: async () => agentContext({ operationIds: ['billing.case.get'], purpose: 'assist', worldMode: 'sandbox' }),
    })
    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:51868/api/his/v1/billing/cases/case-1?page=2&pageSize=10')
    expect(JSON.parse(stdout.value())).toMatchObject({
      ok: true, data: { paidFen: 0, remainingFen: 1000, charges: [{ category: 'registration', status: 'billable' }] },
    })
  })

  it('preserves payment and charge versions when the cashier requests recovery through typed flags', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({
      auditId: 'audit-1', effects: [], requestId: 'request-1', warnings: [],
      data: { amountFen: 300, outcome: 'ambiguous', paymentId: 'payment-1', status: 'ambiguous' },
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868', credential: { kind: 'agent', token: 'cma_synthetic' }, fetch,
    })
    const exitCode = await runCli([
      'payment', 'recover', '--payment-id', 'payment-1', '--charge-item-id', 'charge-1',
      '--charge-version', '3', '--expected-payment-version', '2', '--idempotency-key', 'recovery-1',
    ], { stdout: stdout.stream, stderr: stderr.stream }, {
      authMode: 'agent',
      execute,
      readContext: async () => agentContext({ operationIds: ['payment.recover'], purpose: 'evaluation', worldMode: 'sandbox' }),
    })
    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    const [url, request] = fetch.mock.calls[0]!
    expect(String(url)).toBe('http://127.0.0.1:51868/api/his/v1/payments/payment-1/actions/recover')
    expect(request).toMatchObject({ method: 'POST', headers: { 'idempotency-key': 'recovery-1' } })
    expect(JSON.parse(request.body)).toEqual({
      expectedVersions: { 'ChargeItem/charge-1': '3' }, input: { expectedPaymentVersion: 2 },
    })
    expect(JSON.parse(stdout.value())).toMatchObject({
      ok: true, data: { data: { outcome: 'ambiguous', paymentId: 'payment-1' } },
      operation: { id: 'payment.recover', mode: 'command' },
    })
  })

  it('queries the laboratory catalog in one authorized case context', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn().mockResolvedValue({
      items: [],
      page: 2,
      pageSize: 20,
      total: 0,
    })

    const exitCode = await runCli([
      'doctor', 'case', 'laboratory-catalog', 'search',
      '--case-id', 'case-1',
      '--query', '血常规',
      '--page', '2',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      execute,
      readContext: async () => humanContext('sandbox'),
    })

    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    expect(execute).toHaveBeenCalledWith('doctor.case.laboratory-catalog.search', {
      caseId: 'case-1',
      page: 2,
      pageSize: 20,
      query: '血常规',
    })
    expect(JSON.parse(stdout.value())).toMatchObject({
      data: { items: [], page: 2, total: 0 },
      ok: true,
      operation: { id: 'doctor.case.laboratory-catalog.search', mode: 'query' },
    })
  })

  it('parses typed flags and validates the executor response', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn().mockResolvedValue({
      items: [],
      page: 2,
      pageSize: 20,
      releaseId: 'reference-release-current',
      total: 0,
    })

    const exitCode = await runCli([
      'reference',
      'diagnoses',
      'search',
      '--query',
      '糖尿病',
      '--page',
      '2',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      execute,
      readContext: async () => humanContext('sandbox'),
    })

    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledWith('reference.diagnoses.search', {
      page: 2,
      pageSize: 20,
      query: '糖尿病',
    })
    expect(JSON.parse(stdout.value())).toMatchObject({
      data: {
        items: [],
        page: 2,
        releaseId: 'reference-release-current',
      },
      ok: true,
      operation: {
        id: 'reference.diagnoses.search',
        mode: 'query',
        version: 2,
      },
      schemaVersion: 1,
    })
  })

  it('reads strict nested input from a workspace file and keeps idempotency out of business input', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-cli-'))
    try {
      const inputPath = join(workspace, 'diagnosis-draft.json')
      await writeFile(inputPath, JSON.stringify({
        encounterId: 'encounter-1',
        encounterVersion: '3',
        entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
        expectedDraftVersion: 0,
      }))
      const stdout = captureStream()
      const stderr = captureStream()
      const execute = vi.fn().mockResolvedValue({
        auditId: 'audit-1',
        data: { draftVersion: 1 },
        effects: [],
        requestId: 'request-1',
        warnings: [],
      })

      const exitCode = await runCli([
        'encounter', 'diagnosis', 'draft', 'set',
        '--input', '@diagnosis-draft.json',
        '--idempotency-key', 'diagnosis-draft-call-1',
      ], { stderr: stderr.stream, stdout: stdout.stream }, {
        cwd: workspace,
        execute,
        readContext: async () => humanContext('sandbox'),
      })

      expect(exitCode).toBe(0)
      expect(stderr.value()).toBe('')
      expect(execute).toHaveBeenCalledWith(
        'encounter.diagnosis.draft.set',
        {
          encounterId: 'encounter-1',
          encounterVersion: '3',
          entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
          expectedDraftVersion: 0,
        },
        { idempotencyKey: 'diagnosis-draft-call-1' },
      )
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  describe('enforces local worldMode × identity × purpose pre-check matching server gateway without issuing business HTTP requests on rejection', () => {
    const diagnosisDraftInput = JSON.stringify({
      encounterId: 'encounter-1',
      encounterVersion: '3',
      entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
      expectedDraftVersion: 0,
    })
    const patientCreateInput = JSON.stringify({
      birthDate: '1991-06-15',
      gender: 'male',
      identifier: 'SYN-MATRIX-001',
      name: '合成矩阵患者',
    })
    const signCancelInput = JSON.stringify({
      encounterId: 'encounter-1',
      encounterVersion: '3',
      previewId: 'preview-1',
    })

    const authoredPackSummary = {
      cases: [{
        case: null,
        draftId: 'authored-case-1',
        profileId: 'profile-1',
        recommendedEntry: 'outpatient' as const,
        sourceHash: 'a'.repeat(64),
        title: '合成心血管病例',
        titleEn: 'Synthetic cardiology case',
      }],
      name: '专病病例包',
      nameEn: 'Authored Case Pack',
      packageId: 'authored-case-pack-v1',
      packageVersion: '1.0.0',
      readyCount: 0,
      totalCount: 1,
    }

    const operations = {
      sandboxRead: {
        args: ['admin', 'authored-case-pack', 'get'],
        id: 'admin.authored-case-pack.read',
        response: authoredPackSummary,
        stdin: undefined,
      },
      sandboxWrite: {
        args: ['admin', 'authored-case-pack', 'prepare', '--expected-epoch', 'epoch-1', '--idempotency-key', 'matrix-pack-prepare-1'],
        id: 'admin.authored-case-pack.prepare',
        response: {
          auditId: 'audit-1',
          data: authoredPackSummary,
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: undefined,
      },
      liveRead: {
        args: ['patient', 'search', '--query', '合成患者'],
        id: 'patient.search',
        response: { items: [], page: 1, pageSize: 20, total: 0 },
        stdin: undefined,
      },
      liveCommandAgentException: {
        args: ['encounter', 'clinical-document', 'sign', 'cancel', '--input', '-', '--idempotency-key', 'matrix-sign-cancel-1'],
        id: 'encounter.clinical-document.sign.cancel',
        response: {
          auditId: 'audit-1',
          data: { previewId: 'preview-1' },
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: signCancelInput,
      },
      liveDraftHumanOnly: {
        args: ['encounter', 'diagnosis', 'draft', 'set', '--input', '-', '--idempotency-key', 'matrix-draft-1'],
        id: 'encounter.diagnosis.draft.set',
        response: {
          auditId: 'audit-1',
          data: { draftVersion: 1 },
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: diagnosisDraftInput,
      },
      liveCommandHumanOnly: {
        args: ['patient', 'create', '--input', '-', '--idempotency-key', 'matrix-patient-1'],
        id: 'patient.create',
        response: {
          auditId: 'audit-1',
          data: {
            patient: {
              id: 'patient-1',
              identifier: 'SYN-MATRIX-001',
              name: '合成矩阵患者',
              synthetic: true,
              versionId: '1',
            },
          },
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: patientCreateInput,
      },
      liveProposeAgentAllowed: {
        args: ['catalog', 'concept-mappings', 'propose', '--input', '-', '--idempotency-key', 'matrix-propose-1'],
        id: 'catalog.concept-mappings.propose',
        response: {
          auditId: 'audit-1',
          data: {
            items: [{
              approvedAt: null,
              createdAt: '2026-12-08T05:00:00.000Z',
              deprecatedAt: null,
              domain: 'diagnosis',
              effectiveDate: '2026-12-08',
              hospitalId: 'hosp-demo',
              mappingId: 'hcm-1',
              mappingVersion: '1.0.0',
              notesZh: null,
              proposedByActorId: 'actor-agent-1',
              rejectedAt: null,
              relation: 'exact',
              reviewStatus: 'proposed',
              reviewerActorId: null,
              reviewerId: null,
              sourceCode: 'LOCAL-CAD-1',
              sourceDisplay: '本地冠心病编码',
              sourceKind: 'agent-proposal',
              sourceSystem: 'urn:hosp:local',
              supersedesMappingId: null,
              targetConceptCode: 'coronary-artery-disease',
              updatedAt: '2026-12-08T05:00:00.000Z',
            }],
          },
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: JSON.stringify({
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-12-08',
            relation: 'exact',
            sourceCode: 'LOCAL-CAD-1',
            sourceDisplay: '本地冠心病编码',
            sourceSystem: 'urn:hosp:local',
            targetConceptCode: 'coronary-artery-disease',
          }],
        }),
      },
      liveConceptMappingApproveHumanOnly: {
        args: ['catalog', 'concept-mappings', 'approve', '--input', '-', '--idempotency-key', 'matrix-approve-1'],
        id: 'catalog.concept-mappings.approve',
        response: {
          auditId: 'audit-1',
          data: {
            deprecatedMappingIds: [],
            items: [{
              approvedAt: '2026-12-08T05:05:00.000Z',
              createdAt: '2026-12-08T05:00:00.000Z',
              deprecatedAt: null,
              domain: 'diagnosis',
              effectiveDate: '2026-12-08',
              hospitalId: 'hosp-demo',
              mappingId: 'hcm-1',
              mappingVersion: '1.0.0',
              notesZh: null,
              proposedByActorId: 'actor-agent-1',
              rejectedAt: null,
              relation: 'exact',
              reviewStatus: 'approved',
              reviewerActorId: 'actor-admin-1',
              reviewerId: 'practitioner-admin-1',
              sourceCode: 'LOCAL-CAD-1',
              sourceDisplay: '本地冠心病编码',
              sourceKind: 'agent-proposal',
              sourceSystem: 'urn:hosp:local',
              supersedesMappingId: null,
              targetConceptCode: 'coronary-artery-disease',
              updatedAt: '2026-12-08T05:05:00.000Z',
            }],
          },
          effects: [],
          requestId: 'request-1',
          warnings: [],
        },
        stdin: JSON.stringify({ mappingIds: ['hcm-1'] }),
      },
    } as const

    type MatrixCase = {
      readonly authMode: 'agent' | 'human'
      readonly expectedCode: 'ALLOW' | 'OPERATION_IDENTITY_NOT_ALLOWED' | 'OPERATION_NOT_ALLOWED' | 'OPERATION_WORLD_NOT_ALLOWED'
      readonly granted?: boolean
      readonly humanYes?: boolean
      readonly opKey: keyof typeof operations
      readonly purpose?: AgentCapabilityGrantPurpose
      readonly worldMode: WorldMode
    }

    const matrix: readonly MatrixCase[] = [
      // Human × sandbox
      { worldMode: 'sandbox', authMode: 'human', opKey: 'sandboxRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'sandboxWrite', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveProposeAgentAllowed', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveConceptMappingApproveHumanOnly', humanYes: true, expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveCommandAgentException', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveDraftHumanOnly', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'human', opKey: 'liveCommandHumanOnly', humanYes: true, expectedCode: 'ALLOW' },
      // Human × live
      { worldMode: 'live', authMode: 'human', opKey: 'sandboxRead', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'human', opKey: 'sandboxWrite', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveRead', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveProposeAgentAllowed', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveConceptMappingApproveHumanOnly', humanYes: true, expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveCommandAgentException', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveDraftHumanOnly', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'human', opKey: 'liveCommandHumanOnly', humanYes: true, expectedCode: 'ALLOW' },
      // Agent (assist) × sandbox: allowlist precedes identity; propose allowed in both worlds
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'sandboxRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'sandboxRead', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'sandboxWrite', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'sandboxWrite', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveRead', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveProposeAgentAllowed', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveProposeAgentAllowed', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveCommandAgentException', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveCommandAgentException', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      // Agent (assist) × live: world precedes allowlist, allowlist precedes identity; propose allowed identically
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'sandboxRead', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'sandboxRead', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'sandboxWrite', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'sandboxWrite', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveRead', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveRead', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveProposeAgentAllowed', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveProposeAgentAllowed', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveCommandAgentException', expectedCode: 'ALLOW' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: true, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'assist', granted: false, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      // Agent (evaluation) × sandbox — allowed ONLY when allowlisted (ungranted -> OPERATION_NOT_ALLOWED)
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'sandboxRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'sandboxWrite', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'sandboxWrite', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveRead', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'liveRead', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveProposeAgentAllowed', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'liveConceptMappingApproveHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveCommandAgentException', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveDraftHumanOnly', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveCommandHumanOnly', expectedCode: 'ALLOW' },
      { worldMode: 'sandbox', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_NOT_ALLOWED' },
      // Agent (evaluation) × live — Step 1 world -> Step 2 allowlist -> Step 3 identity
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'sandboxRead', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'sandboxRead', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'sandboxWrite', expectedCode: 'OPERATION_WORLD_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveRead', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: false, opKey: 'liveRead', expectedCode: 'OPERATION_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveProposeAgentAllowed', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveCommandAgentException', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveDraftHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      { worldMode: 'live', authMode: 'agent', purpose: 'evaluation', granted: true, opKey: 'liveCommandHumanOnly', expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    ]

    it.each(matrix)('$worldMode / $authMode ($purpose, granted=$granted) / $opKey → $expectedCode', async testCase => {
      const op = operations[testCase.opKey]
      const label = `${testCase.worldMode} / ${testCase.authMode}${testCase.purpose ? `(${testCase.purpose}, granted=${testCase.granted})` : ''} / ${op.id}`
      const stdout = captureStream()
      const stderr = captureStream()
      const fetch = vi.fn().mockResolvedValue(Response.json(op.response))
      const execute = createHttpExecutor({
        baseUrl: 'http://127.0.0.1:51868',
        credential: testCase.authMode === 'human'
          ? { cookie: 'better-auth.session_token=synthetic', kind: 'human' }
          : { kind: 'agent', token: 'cma_synthetic' },
        fetch,
      })
      const argv = [...op.args, ...(testCase.humanYes === true ? ['--yes'] : [])]
      const exitCode = await runCli(argv, { stderr: stderr.stream, stdout: stdout.stream }, {
        authMode: testCase.authMode,
        execute,
        readContext: async () => testCase.authMode === 'human'
          ? humanContext(testCase.worldMode)
          : agentContext({
              operationIds: testCase.granted === true ? [op.id] : ['fhir.metadata.read'],
              purpose: testCase.purpose ?? 'assist',
              worldMode: testCase.worldMode,
            }),
        ...(op.stdin === undefined ? {} : { readStdin: async () => op.stdin }),
      })

      if (testCase.expectedCode === 'ALLOW') {
        expect(exitCode, label).toBe(0)
        expect(stderr.value(), label).toBe('')
        expect(fetch, label).toHaveBeenCalledOnce()
      } else {
        expect(exitCode, label).toBe(3)
        expect(stdout.value(), label).toBe('')
        expect(fetch, label).not.toHaveBeenCalled()
        expect(JSON.parse(stderr.value()), label).toMatchObject({
          error: {
            code: testCase.expectedCode,
            operationId: op.id,
            outcome: 'definitely_not_sent',
            retryable: false,
            type: 'authorization',
          },
          ok: false,
          schemaVersion: 1,
        })
      }
    })

    it('rejects system-only operations for both human and sandbox evaluation Agent Grants', () => {
      const systemOnlyOperation = {
        id: 'synthetic.system-only.report',
        identities: ['system'] as const,
        worlds: ['sandbox', 'live'] as const,
      }
      expect(() => assertCliOperationPolicy({
        authMode: 'human',
        operation: systemOnlyOperation,
        worldMode: 'sandbox',
      })).toThrow(/not allowed for human identity/)
      expect(() => assertCliOperationPolicy({
        authMode: 'agent',
        grantOperationIds: ['synthetic.system-only.report'],
        grantPurpose: 'evaluation',
        operation: systemOnlyOperation,
        worldMode: 'sandbox',
      })).toThrow(/not allowed for evaluation Agent Grants/)
    })
  })

  it('executes admin integration-assessment get/propose/probe/confirm through CLI and rejects write probe methods locally', async () => {
    const checklist = createDefaultIntegrationAssessmentChecklist({
      hospitalId: 'hosp-cli-test',
      hospitalNameZh: '命令行评估测试医院',
    })
    const probeResult = {
      probeId: '019b0000-0000-7000-8000-000000000001',
      probedAt: '2026-12-08T10:00:00.000Z',
      probedByActorId: 'agent-actor-1',
      probedByActorKind: 'agent' as const,
      endpointId: 'his-fhir',
      endpointSource: 'integration-probe' as const,
      endpointUrl: 'http://10.10.0.10:8080/fhir/metadata',
      portKey: 'diagnostic-report-feed' as const,
      method: 'HEAD' as const,
      reachable: true,
      statusCode: 200,
      latencyMs: 42,
      redirectCount: 0,
      headersSummary: {
        contentType: 'application/fhir+json',
        server: 'Hospital-GW',
        date: 'Tue, 08 Dec 2026 10:00:00 GMT',
        allow: 'GET, HEAD',
        cacheControl: 'no-cache',
        etagPresent: true,
        fhirVersion: '5.0',
      },
      clockSkewObservedSeconds: 0,
      capabilitiesDetected: ['http-2xx', 'head-supported', 'fhir-media-type'],
      errorCode: null,
      errorSummary: null,
    }
    const draftRecord = {
      draftRevision: 1,
      status: 'draft' as const,
      checklist,
      probeResults: [probeResult],
      proposedByActorId: 'agent-actor-1',
      proposedByActorKind: 'agent' as const,
      sourceKind: 'probe-assisted' as const,
      updatedAt: '2026-12-08T10:00:00.000Z',
    }

    // 1. Agent assist grant runs typed CLI probe with HEAD
    const probeStdout = captureStream()
    const probeStderr = captureStream()
    const probeFetch = vi.fn().mockResolvedValue(Response.json({
      auditId: 'audit-probe-1',
      effects: [{ kind: 'created', reference: 'IntegrationAssessment/draft', versionId: '1' }],
      requestId: 'req-probe-1',
      warnings: [],
      data: {
        workspaceId: 'workspace-demo',
        worldMode: 'live',
        probe: probeResult,
        draft: draftRecord,
        confirmed: null,
        hasUnconfirmedDraftChanges: true,
      },
    }))
    const agentExecute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_synthetic' },
      fetch: probeFetch,
    })
    const probeExit = await runCli(
      [
        'admin', 'integration-assessment', 'probe',
        '--endpoint', 'his-fhir',
        '--method', 'HEAD',
        '--read-only-path', '/metadata',
        '--port-key', 'diagnostic-report-feed',
        '--idempotency-key', 'cli-probe-key-001',
      ],
      { stdout: probeStdout.stream, stderr: probeStderr.stream },
      {
        authMode: 'agent',
        execute: agentExecute,
        readContext: async () => agentContext({
          operationIds: ['admin.integration-assessment.probe'],
          purpose: 'assist',
          worldMode: 'live',
        }),
      },
    )
    expect(probeExit).toBe(0)
    expect(probeStderr.value()).toBe('')
    expect(probeFetch).toHaveBeenCalledOnce()
    const [probeUrl, probeReq] = probeFetch.mock.calls[0]!
    expect(String(probeUrl)).toBe('http://127.0.0.1:51868/api/his/v1/admin/integration-assessment/probe')
    expect(JSON.parse(probeReq.body)).toEqual({
      endpoint: 'his-fhir',
      method: 'HEAD',
      portKey: 'diagnostic-report-feed',
      readOnlyPath: '/metadata',
      timeoutMs: 5_000,
    })

    // 2. Non-read-only --method POST is rejected locally before any network request (exit code 2)
    const badMethodStdout = captureStream()
    const badMethodStderr = captureStream()
    const badMethodFetch = vi.fn()
    const badMethodExit = await runCli(
      [
        'admin', 'integration-assessment', 'probe',
        '--endpoint', 'his-fhir',
        '--method', 'POST',
        '--idempotency-key', 'cli-probe-bad-method',
      ],
      { stdout: badMethodStdout.stream, stderr: badMethodStderr.stream },
      {
        authMode: 'human',
        execute: createHttpExecutor({
          baseUrl: 'http://127.0.0.1:51868',
          credential: { cookie: 'better-auth.session_token=synthetic', kind: 'human' },
          fetch: badMethodFetch,
        }),
        readContext: async () => humanContext('live'),
      },
    )
    expect(badMethodExit).toBe(2)
    expect(badMethodFetch).not.toHaveBeenCalled()

    // 3. Human administrator confirms draft via typed CLI flag without requiring --yes (risk: 'write')
    const confirmStdout = captureStream()
    const confirmStderr = captureStream()
    const confirmFetch = vi.fn().mockResolvedValue(Response.json({
      auditId: 'audit-confirm-1',
      effects: [{ kind: 'created', reference: 'IntegrationAssessment/confirmed', versionId: '1' }],
      requestId: 'req-confirm-1',
      warnings: [],
      data: {
        workspaceId: 'workspace-demo',
        worldMode: 'live',
        draft: draftRecord,
        confirmed: {
          confirmedVersion: 1,
          status: 'confirmed',
          basedOnDraftRevision: 1,
          checklist,
          confirmedByActorId: 'actor-admin',
          confirmationNoteZh: '确认通过',
          confirmedAt: '2026-12-08T10:05:00.000Z',
        },
        hasUnconfirmedDraftChanges: false,
      },
    }))
    const confirmExit = await runCli(
      [
        'admin', 'integration-assessment', 'confirm',
        '--expected-draft-revision', '1',
        '--confirmation-note-zh', '确认通过',
        '--idempotency-key', 'cli-confirm-key-001',
      ],
      { stdout: confirmStdout.stream, stderr: confirmStderr.stream },
      {
        authMode: 'human',
        execute: createHttpExecutor({
          baseUrl: 'http://127.0.0.1:51868',
          credential: { cookie: 'better-auth.session_token=synthetic', kind: 'human' },
          fetch: confirmFetch,
        }),
        readContext: async () => humanContext('live'),
      },
    )
    expect(confirmExit).toBe(0)
    expect(confirmStderr.value()).toBe('')
    expect(confirmFetch).toHaveBeenCalledOnce()
    const [confirmUrl, confirmReq] = confirmFetch.mock.calls[0]!
    expect(String(confirmUrl)).toBe('http://127.0.0.1:51868/api/his/v1/admin/integration-assessment/actions/confirm')
    expect(JSON.parse(confirmReq.body)).toEqual({
      expectedDraftRevision: 1,
      confirmationNoteZh: '确认通过',
    })
  })
})
