import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  approveHospitalConceptMappingsResponseSchema,
  conceptVocabularyCatalogResponseSchema,
  deprecateHospitalConceptMappingsResponseSchema,
  hospitalConceptMappingListResponseSchema,
  proposeHospitalConceptMappingsResponseSchema,
  rejectHospitalConceptMappingsResponseSchema,
} from '@clinmesh/contracts/concept-vocabulary'
import { getHisOperation } from '@clinmesh/contracts/his-operations'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import {
  CONCEPT_MAPPING_PORT,
  syntheticNhcMedicalServiceSnapshot,
  syntheticNhsaMedicationProductSnapshot,
  syntheticWstValueSetSnapshot,
} from '../src/modules/hospital-catalog/index.ts'
import { assertOperationGatewayPolicy } from '../src/modules/identity/index.ts'
import {
  BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
  BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
} from '../src/modules/identity/infra/prehashed-demo-accounts.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import {
  FAST_TEST_PASSWORD_HASHER,
  createTestClinMeshRuntime as createClinMeshRuntime,
} from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup()
  }
})

interface AuthHeader {
  readonly cookie?: string | undefined
  readonly token?: string | undefined
}

interface TestHarness {
  readonly runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>
  readonly password: string
  readonly login: (emailPrefix: string) => Promise<string>
  readonly get: (auth: AuthHeader, path: string) => Promise<Response>
  readonly post: (
    auth: AuthHeader,
    path: string,
    body: unknown,
    idempotencyKey?: string,
  ) => Promise<Response>
  readonly createSecondAdmin: () => Promise<{ readonly actorId: string; readonly cookie: string }>
  readonly createAgentGrant: (
    adminCookie: string,
    input: {
      readonly name: string
      readonly operationIds: readonly string[]
      readonly practitionerRoleId: string
      readonly purpose?: 'assist' | 'evaluation'
    },
  ) => Promise<{
    readonly actorId: string
    readonly grantId: string
    readonly response: Response
    readonly token?: string
  }>
}

async function createHarness(options?: {
  readonly customReferenceConcepts?: ReadonlyArray<{
    readonly code: string
    readonly display: string
    readonly domain: 'diagnosis'
    readonly id: string
    readonly sourceLocator: string
    readonly status: 'active'
    readonly system: string
    readonly version: string
  }>
}): Promise<TestHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w2-13-'))
  const password = `Test-${randomUUID()}-Aa1!`
  const referenceDatabasePath = join(directory, 'reference.sqlite')
  const hasCustomReference = (options?.customReferenceConcepts?.length ?? 0) > 0

  if (hasCustomReference) {
    const artifact = JSON.stringify({
      concepts: options!.customReferenceConcepts,
      medicationProducts: syntheticNhsaMedicationProductSnapshot,
      schemaVersion: '1',
      services: syntheticNhcMedicalServiceSnapshot,
      valueSetEntries: syntheticWstValueSetSnapshot,
    })
    await writeFile(join(directory, 'reference.json'), artifact)
    await writeFile(join(directory, 'release.json'), JSON.stringify({
      createdAt: '2026-08-24T00:00:00.000Z',
      releaseId: 'custom-clinical-2026',
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'generated',
        artifactPath: 'reference.json',
        checksum: createHash('sha256').update(artifact).digest('hex'),
        licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-24T00:00:00.000Z',
        sourceId: 'custom-clinical-dx',
        sourceUrl: 'https://example.test/custom-clinical-dx',
        upstreamVersion: '2026.r1',
      }],
    }))
    await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
    await runReferenceDatabaseCli([
      'import',
      '--database',
      referenceDatabasePath,
      '--manifest',
      join(directory, 'release.json'),
    ])
  }

  const runtimeOptions: CreateClinMeshRuntimeOptions = {
    authBaseUrl: ORIGIN,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(directory, 'hospital.sqlite'),
    demoPassword: password,
    migrationMode: 'apply',
    trustedOrigins: [ORIGIN],
    ...(hasCustomReference
      ? { activeReferenceReleaseId: 'custom-clinical-2026', referenceDatabasePath }
      : {}),
  }

  const runtime = await createClinMeshRuntime(runtimeOptions)
  cleanups.push(async () => {
    await runtime.close()
    await rm(directory, { force: true, recursive: true })
  })

  const login = async (emailPrefix: string): Promise<string> => {
    const email = emailPrefix.includes('@') ? emailPrefix : `${emailPrefix}@demo.clinmesh.local`
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      method: 'POST',
    })
    expect(response.status, `login failed for ${email}`).toBe(200)
    return response.headers.get('set-cookie')!.split(';', 1)[0]!
  }

  const buildHeaders = (auth: AuthHeader, extra?: Record<string, string>) => {
    const headers: Record<string, string> = { accept: 'application/json', ...extra }
    if (auth.cookie !== undefined) {
      headers.cookie = auth.cookie
      headers.origin = ORIGIN
    }
    if (auth.token !== undefined) {
      headers.authorization = `Bearer ${auth.token}`
    }
    return headers
  }

  const get = async (auth: AuthHeader, path: string): Promise<Response> => (
    runtime.app.request(path, { headers: buildHeaders(auth), method: 'GET' })
  )

  const post = async (
    auth: AuthHeader,
    path: string,
    body: unknown,
    idempotencyKey: string = randomUUID(),
  ): Promise<Response> => runtime.app.request(path, {
    body: JSON.stringify(body),
    headers: buildHeaders(auth, {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    }),
    method: 'POST',
  })

  const createSecondAdmin = async (): Promise<{ readonly actorId: string; readonly cookie: string }> => {
    const workspaceRow = z.object({
      active_epoch: z.string(),
      workspace_id: z.string(),
    }).parse(
      runtime.database.driver
        .prepare('SELECT workspace_id, active_epoch FROM workspace LIMIT 1')
        .get(),
    )
    const userId = `user-admin-2-${randomUUID().slice(0, 8)}`
    const actorId = 'actor-administrator-2'
    const practitionerId = 'practitioner-administrator-2'
    const roleId = 'practitioner-role-administrator-2'
    const membershipId = 'membership-administrator-2'
    const email = 'admin2@demo.clinmesh.local'
    const nowIso = '2026-08-24T01:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const passwordHash = await FAST_TEST_PASSWORD_HASHER.hash(password)

    runtime.database.driver.prepare(`
      INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
      VALUES (?, '第二合成管理员', ?, 0, NULL, ?, ?)
    `).run(userId, email, nowMs, nowMs)
    runtime.database.driver.prepare(`
      INSERT INTO account (id, issuer, account_id, provider_id, user_id, password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
      userId,
      BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
      userId,
      passwordHash,
      nowMs,
      nowMs,
    )
    runtime.database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
      ) VALUES (?, ?, ?, 'administrator', 'organization-clinmesh', 'location-administrator', 1)
    `).run(workspaceRow.workspace_id, roleId, practitionerId)
    runtime.database.driver.prepare(`
      INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at)
      VALUES (?, ?, ?, ?, 'active', ?)
    `).run(membershipId, workspaceRow.workspace_id, userId, actorId, nowIso)
    runtime.database.driver.prepare(`
      INSERT INTO membership_practitioner_role (membership_id, workspace_id, practitioner_role_id)
      VALUES (?, ?, ?)
    `).run(membershipId, workspaceRow.workspace_id, roleId)

    const fhir = new FhirRepository(runtime.database)
    const scope = { epoch: workspaceRow.active_epoch, workspaceId: workspaceRow.workspace_id }
    fhir.create(scope, {
      active: true,
      id: practitionerId,
      name: [{ text: '第二合成管理员' }],
      resourceType: 'Practitioner',
    })
    fhir.create(scope, {
      active: true,
      code: [{
        coding: [{
          code: 'administrator',
          display: 'Administrator',
          system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/practitioner-role',
        }],
      }],
      id: roleId,
      location: [{ reference: 'Location/location-administrator' }],
      organization: { reference: 'Organization/organization-clinmesh' },
      practitioner: { reference: `Practitioner/${practitionerId}` },
      resourceType: 'PractitionerRole',
    })

    const cookie = await login(email)
    return { actorId, cookie }
  }

  const createAgentGrant: TestHarness['createAgentGrant'] = async (adminCookie, input) => {
    const clientRes = await post({ cookie: adminCookie }, '/api/agent/v1/clients', { name: input.name })
    expect(clientRes.status).toBe(200)
    const client = agentClientSchema.parse(await clientRes.json())

    const grantRes = await post({ cookie: adminCookie }, '/api/agent/v1/grants', {
      agentClientId: client.agentClientId,
      operationIds: [...input.operationIds],
      practitionerRoleId: input.practitionerRoleId,
      purpose: input.purpose ?? 'assist',
      ttlSeconds: 3600,
    })
    if (grantRes.status !== 200) {
      return {
        actorId: client.actorId,
        grantId: '',
        response: grantRes,
      }
    }
    const grant = agentCapabilityGrantSchema.parse(await grantRes.json())
    return {
      actorId: client.actorId,
      grantId: grant.grantId,
      response: grantRes,
      ...(grant.token === undefined ? {} : { token: grant.token }),
    }
  }

  return {
    createAgentGrant,
    createSecondAdmin,
    get,
    login,
    password,
    post,
    runtime,
  }
}

async function advanceTime(h: TestHarness, adminCookie: string, expectedVirtualTime: string, targetVirtualTime: string) {
  const res = await h.post(
    { cookie: adminCookie },
    '/api/sim/v1/scenario-runs/scenario-run-1/actions/advance-time',
    { input: { expectedVirtualTime, targetVirtualTime } },
  )
  expect(res.status).toBe(200)
}

async function admitPatient(h: TestHarness) {
  const registrar = await h.login('registrar')
  const doctor = await h.login('inpatient-doctor')
  const nurse = await h.login('ward-nurse')
  const cashier = await h.login('cashier')
  const coder = await h.login('medical-records')

  const patientRes = await h.post({ cookie: registrar }, '/api/his/v1/patients', {
    expectedVersions: {},
    input: {
      birthDate: '1976-04-12',
      gender: 'male',
      identifier: `SYN-W213-${randomUUID().slice(0, 8)}`,
      name: '合成映射验证患者',
    },
  })
  expect(patientRes.status).toBe(200)
  const patient = (await patientRes.json()).data.patient as { id: string; versionId: string }

  const regRes = await h.post({ cookie: registrar }, '/api/his/v1/inpatient/admissions', {
    input: {
      admissionRoute: 'direct',
      depositFen: 100_000,
      expectedEpoch: 'epoch-1',
      patientId: patient.id,
      patientVersion: patient.versionId,
      wardId: 'ward-general',
    },
  })
  expect(regRes.status).toBe(200)
  const registered = (await regRes.json()).data.admission as { id: string; versionId: string }

  const recvRes = await h.post(
    { cookie: nurse },
    `/api/his/v1/inpatient/admissions/${registered.id}/receive`,
    { input: { bedId: 'bed-general-1', encounterVersion: registered.versionId } },
  )
  expect(recvRes.status).toBe(200)
  const admission = (await recvRes.json()).data.admission as { id: string; versionId: string }
  return {
    admission,
    cashier,
    coder,
    doctor,
    nurse,
    path: `/api/his/v1/inpatient/admissions/${admission.id}`,
    patient,
    registrar,
  }
}

async function dischargeAndClear(
  h: TestHarness,
  stay: Awaited<ReturnType<typeof admitPatient>>,
) {
  const issuedRes = await h.post({ cookie: stay.doctor }, `${stay.path}/discharge/issue`, {
    input: { encounterVersion: stay.admission.versionId, reason: '症状平稳出院' },
  })
  expect(issuedRes.status).toBe(200)
  const issuedVersion = (await issuedRes.json()).data.admission.versionId as string

  const departRes = await h.post({ cookie: stay.nurse }, `${stay.path}/discharge/depart`, {
    input: { departureMethod: 'home', encounterVersion: issuedVersion, reason: '核对后离院' },
  })
  expect(departRes.status).toBe(200)

  const previewRes = await h.get({ cookie: stay.cashier }, `${stay.path}/discharge/preview`)
  expect(previewRes.status).toBe(200)
  const preview = await previewRes.json() as {
    balanceFen: number
    chargesFen: number
    encounterVersion: string
    fingerprint: string
  }

  const settleRes = await h.post({ cookie: stay.cashier }, `${stay.path}/discharge/settle`, {
    input: {
      encounterVersion: preview.encounterVersion,
      expectedBalanceFen: preview.balanceFen,
      expectedChargesFen: preview.chargesFen,
      fingerprint: preview.fingerprint,
    },
  })
  expect(settleRes.status).toBe(200)
  const settledVersion = (await settleRes.json()).data.encounterVersion as string

  const clearRes = await h.post({ cookie: stay.nurse }, `${stay.path}/discharge/clear`, {
    input: { encounterVersion: settledVersion, reason: '床单元终末消毒完成' },
  })
  expect(clearRes.status).toBe(200)
}

describe('Preview W2-13：propose 操作模式、术语映射审核工作流与住院诊断编码放行', () => {
  it('支持智能体以 assist Grant 批量 propose、幂等重放与回执查询，且双世界策略完全一致', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')

    // 验证操作目录网关策略在 sandbox 与 live 两个世界对 propose 与审核操作完全对称
    const proposeOp = getHisOperation('catalog.concept-mappings.propose')
    const approveOp = getHisOperation('catalog.concept-mappings.approve')
    for (const world of ['sandbox', 'live'] as const) {
      expect(() => assertOperationGatewayPolicy({
        actorKind: 'agent',
        currentWorld: world,
        grantPurpose: 'assist',
        isAllowlisted: () => true,
        operation: proposeOp,
        roleCode: 'administrator',
      })).not.toThrow()
      expect(() => assertOperationGatewayPolicy({
        actorKind: 'human',
        currentWorld: world,
        operation: proposeOp,
        roleCode: 'administrator',
      })).not.toThrow()
      expect(() => assertOperationGatewayPolicy({
        actorKind: 'agent',
        currentWorld: world,
        grantPurpose: 'assist',
        isAllowlisted: () => true,
        operation: approveOp,
        roleCode: 'administrator',
      })).toThrow(/not allowed for assist Agent Grants/)
    }

    // 签发 assist Grant（包含 catalog.concept-mappings.propose 与 list，自动附带 command.receipt.get）
    const grant = await h.createAgentGrant(adminCookie, {
      name: '术语映射辅助智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(grant.response.status).toBe(200)
    expect(grant.token).toBeTruthy()

    const proposeKey = `propose-batch-${randomUUID()}`
    const payload = {
      input: {
        items: [
          {
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            notesZh: '智能体依据院内诊断词典自动归类建议',
            relation: 'exact',
            sourceCode: 'HOSP-DX-CAD-01',
            sourceDisplay: '院内冠心病标准码',
            sourceSystem: 'urn:hosp:local:diagnosis',
            targetConceptCode: 'coronary-artery-disease',
          },
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            relation: 'exact',
            sourceCode: 'HOSP-LAB-CR-01',
            sourceDisplay: '院内血清肌酐',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '2160-0',
          },
        ],
      },
    }

    // 首次批量 propose
    const res1 = await h.post({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', payload, proposeKey)
    expect(res1.status).toBe(200)
    const proposed = proposeHospitalConceptMappingsResponseSchema.parse(await res1.json())
    expect(proposed.data.items).toHaveLength(2)
    expect(proposed.effects).toHaveLength(2)
    for (const item of proposed.data.items) {
      expect(item.reviewStatus).toBe('proposed')
      expect(item.sourceKind).toBe('agent-proposal')
      expect(item.proposedByActorId).toBe(grant.actorId)
      expect(item.reviewerActorId).toBeNull()
      expect(item.reviewerId).toBeNull()
      expect(item.approvedAt).toBeNull()
      expect(item.rejectedAt).toBeNull()
      expect(item.deprecatedAt).toBeNull()
    }

    // 同幂等键 + 同输入 -> 原样重放回执，不重复插行
    const resReplay = await h.post({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', payload, proposeKey)
    expect(resReplay.status).toBe(200)
    const replayed = proposeHospitalConceptMappingsResponseSchema.parse(await resReplay.json())
    expect(replayed).toEqual(proposed)

    // 同幂等键 + 不同输入 -> 409 幂等冲突
    const resMismatch = await h.post({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: {
        items: [{
          domain: 'diagnosis',
          effectiveDate: '2026-08-24',
          relation: 'exact',
          sourceCode: 'HOSP-DX-DIFF',
          sourceDisplay: '冲突测试编码',
          sourceSystem: 'urn:hosp:local:diagnosis',
          targetConceptCode: 'coronary-artery-disease',
        }],
      },
    }, proposeKey)
    expect(resMismatch.status).toBe(409)

    // 智能体可经 command.receipt.get 查询原 propose 回执（含 agentGrantId 与完整响应）
    const receiptRes = await h.get(
      { token: grant.token },
      `/api/his/v1/command-receipts?operationId=${encodeURIComponent('catalog.concept-mappings.propose')}&idempotencyKey=${encodeURIComponent(proposeKey)}`,
    )
    expect(receiptRes.status).toBe(200)
    const receiptBody = z.object({
      agentGrantId: z.string().optional(),
      idempotencyKey: z.string(),
      operationId: z.string(),
      response: z.unknown(),
      status: z.enum(['completed', 'executing']),
    }).parse(getHisOperation('command.receipt.get').output.parse(await receiptRes.json()))
    expect(receiptBody.status).toBe('completed')
    expect(receiptBody.agentGrantId).toBe(grant.grantId)
    expect(proposeHospitalConceptMappingsResponseSchema.parse(receiptBody.response)).toEqual(proposed)

    // 待审队列查询：两条均处于待审且未取得正式算分/放行资格
    const queueRes = await h.get({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings?reviewQueueOnly=true')
    expect(queueRes.status).toBe(200)
    const queue = hospitalConceptMappingListResponseSchema.parse(await queueRes.json())
    expect(queue.total).toBe(2)
    expect(queue.items.every(item => item.reviewStatus === 'proposed')).toBe(true)
    expect(queue.items.every(item => !item.eligibility.eligibleForScoreAndRedLine)).toBe(true)
    expect(queue.items.every(item => item.eligibility.reasonCode === 'MAPPING_NOT_APPROVED')).toBe(true)

    // 同映射键重复提出待审项 -> 409 CONCEPT_MAPPING_PENDING_CONFLICT
    const dupRes = await h.post({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: { items: [payload.input.items[0]] },
    })
    expect(dupRes.status).toBe(409)
    expect((await dupRes.json()).error.code).toBe('CONCEPT_MAPPING_PENDING_CONFLICT')

    // 智能体试图显式伪造 manual 来源 -> 403 CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN
    const spoofRes = await h.post({ token: grant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: {
        items: [{
          domain: 'diagnosis',
          effectiveDate: '2026-08-24',
          relation: 'exact',
          sourceCode: 'HOSP-DX-SPOOF',
          sourceDisplay: '伪造人工来源',
          sourceKind: 'manual',
          sourceSystem: 'urn:hosp:local:diagnosis',
          targetConceptCode: 'coronary-artery-disease',
        }],
      },
    })
    expect(spoofRes.status).toBe(403)
    expect((await spoofRes.json()).error.code).toBe('CONCEPT_MAPPING_SOURCE_KIND_FORBIDDEN')
  })

  it('严格执行智能体拒审、非管理员拒审、管理员自审双防、另一管理员批准/驳回/作废及按判断日期回看历史资格', async () => {
    const h = await createHarness()
    const admin1Cookie = await h.login('admin')
    const admin2 = await h.createSecondAdmin()
    const doctorCookie = await h.login('doctor')
    const coderCookie = await h.login('medical-records')

    // 1. 尝试为 assist Grant 或 sandbox evaluation Grant 签发审核权限 -> 均在签发与操作网关阶段被 403 OPERATION_IDENTITY_NOT_ALLOWED 硬拦截
    for (const reviewOpId of [
      'catalog.concept-mappings.approve',
      'catalog.concept-mappings.reject',
      'catalog.concept-mappings.deprecate',
    ] as const) {
      for (const purpose of ['assist', 'evaluation'] as const) {
        const deniedGrant = await h.createAgentGrant(admin1Cookie, {
          name: `非法审核-${purpose}-${reviewOpId}`,
          operationIds: [reviewOpId],
          practitionerRoleId: 'practitioner-role-administrator',
          purpose,
        })
        expect(deniedGrant.response.status, `${purpose} Grant must reject ${reviewOpId}`).toBe(403)
        expect((await deniedGrant.response.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

        expect(() => assertOperationGatewayPolicy({
          actorKind: 'agent',
          currentWorld: 'sandbox',
          grantPurpose: purpose,
          isAllowlisted: () => true,
          operation: getHisOperation(reviewOpId),
          roleCode: 'administrator',
        }), `gateway must reject ${purpose} Agent for ${reviewOpId}`).toThrow(/not allowed for .* Agent Grants/)
      }
    }

    // 2. evaluation Grant 仍可签发 propose 并提交待审提案，但调用未授权的审核端点在网关被 403 OPERATION_NOT_ALLOWED 拦截；
    // 业务层亦保留 CONCEPT_MAPPING_REVIEW_HUMAN_ONLY 纵深防线。
    const evalAgent = await h.createAgentGrant(admin1Cookie, {
      name: '评测智能体提案验证',
      operationIds: ['catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'evaluation',
    })
    expect(evalAgent.response.status).toBe(200)

    const agentProposalRes = await h.post(
      { token: evalAgent.token },
      '/api/his/v1/catalogs/concept-mappings/proposals',
      {
        input: {
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            relation: 'exact',
            sourceCode: 'HOSP-AGENT-PROP-1',
            sourceDisplay: '智能体提议待审诊断',
            sourceSystem: 'urn:hosp:local:dx',
            targetConceptCode: 'coronary-artery-disease',
          }],
        },
      },
    )
    expect(agentProposalRes.status).toBe(200)
    const agentMappingId = proposeHospitalConceptMappingsResponseSchema.parse(await agentProposalRes.json())
      .data.items[0]!.mappingId

    for (const [action, body] of [
      ['approve', { input: { mappingIds: [agentMappingId] } }],
      ['reject', { input: { mappingIds: [agentMappingId], reason: '智能体试图自审驳回' } }],
      ['deprecate', { input: { mappingIds: [agentMappingId], reason: '智能体试图作废' } }],
    ] as const) {
      const denied = await h.post(
        { token: evalAgent.token },
        `/api/his/v1/catalogs/concept-mappings/actions/${action}`,
        body,
      )
      expect(denied.status, `agent evaluation ${action} must be denied`).toBe(403)
      expect((await denied.json()).error.code).toBe('OPERATION_NOT_ALLOWED')
    }

    // 3. 门诊医生与病案人员可以 propose，但不能审核（403 ROLE_NOT_ALLOWED）
    const doctorPropRes = await h.post({ cookie: doctorCookie }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: {
        items: [{
          domain: 'diagnosis',
          effectiveDate: '2026-08-24',
          relation: 'exact',
          sourceCode: 'HOSP-DOC-PROP-1',
          sourceDisplay: '医生手动提议映射',
          sourceSystem: 'urn:hosp:local:dx',
          targetConceptCode: 'coronary-artery-disease',
        }],
      },
    })
    expect(doctorPropRes.status).toBe(200)
    const doctorMappingId = proposeHospitalConceptMappingsResponseSchema.parse(await doctorPropRes.json())
      .data.items[0]!.mappingId

    for (const nonAdminCookie of [doctorCookie, coderCookie]) {
      const deniedApprove = await h.post(
        { cookie: nonAdminCookie },
        '/api/his/v1/catalogs/concept-mappings/actions/approve',
        { input: { mappingIds: [doctorMappingId] } },
      )
      expect(deniedApprove.status).toBe(403)
      expect((await deniedApprove.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // 4. 管理员 1 手动提出两条映射 -> 管理员 1 自审（批准/驳回）均被业务层拒绝，且数据库 CHECK 约束亦拦截自审
    const admin1PropRes = await h.post({ cookie: admin1Cookie }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: {
        items: [
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: 'HOSP-ADMIN1-APP',
            sourceDisplay: '管理员1提议待批准肌酐',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '2160-0',
          },
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: 'HOSP-ADMIN1-REJ',
            sourceDisplay: '管理员1提议待驳回肌酐',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '2160-0',
          },
        ],
      },
    })
    expect(admin1PropRes.status).toBe(200)
    const [toApprove, toReject] = proposeHospitalConceptMappingsResponseSchema.parse(await admin1PropRes.json()).data.items
    expect(toApprove!.proposedByActorId).toBe('actor-administrator')
    expect(toApprove!.sourceKind).toBe('manual')

    // 业务层拒绝自审批准与自审驳回
    const selfApproveRes = await h.post(
      { cookie: admin1Cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [toApprove!.mappingId] } },
    )
    expect(selfApproveRes.status).toBe(403)
    expect((await selfApproveRes.json()).error.code).toBe('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')

    const selfRejectRes = await h.post(
      { cookie: admin1Cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/reject',
      { input: { mappingIds: [toReject!.mappingId], reason: '试图自审驳回' } },
    )
    expect(selfRejectRes.status).toBe(403)
    expect((await selfRejectRes.json()).error.code).toBe('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')

    // 数据库层 CHECK 约束直接拒绝自审 UPDATE
    expect(() => h.runtime.database.driver.prepare(`
      UPDATE hospital_concept_mapping
      SET review_status = 'approved',
          reviewer_id = 'practitioner-administrator',
          reviewer_actor_id = proposed_by_actor_id,
          approved_at = '2026-08-24T02:00:00.000Z'
      WHERE mapping_id = ?
    `).run(toApprove!.mappingId)).toThrow(/CHECK constraint failed/)

    // 5. 另一管理员（admin2）批准 toApprove、驳回 toReject
    const approvedRes = await h.post(
      { cookie: admin2.cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [toApprove!.mappingId], notesZh: '第二管理员复核通过' } },
    )
    expect(approvedRes.status).toBe(200)
    const approved = approveHospitalConceptMappingsResponseSchema.parse(await approvedRes.json())
    expect(approved.data.deprecatedMappingIds).toEqual([])
    expect(approved.data.items[0]).toMatchObject({
      mappingId: toApprove!.mappingId,
      reviewStatus: 'approved',
      reviewerActorId: admin2.actorId,
    })
    expect(approved.data.items[0]!.approvedAt).not.toBeNull()

    const rejectedRes = await h.post(
      { cookie: admin2.cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/reject',
      { input: { mappingIds: [toReject!.mappingId], reason: '编码与血清肌酐定义不符' } },
    )
    expect(rejectedRes.status).toBe(200)
    const rejected = rejectHospitalConceptMappingsResponseSchema.parse(await rejectedRes.json())
    expect(rejected.data.items[0]).toMatchObject({
      mappingId: toReject!.mappingId,
      reviewStatus: 'rejected',
      reviewerActorId: admin2.actorId,
    })
    expect(rejected.data.items[0]!.rejectedAt).not.toBeNull()

    // rejected 为终态：不能再次批准
    const reapproveRejected = await h.post(
      { cookie: admin2.cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [toReject!.mappingId] } },
    )
    expect(reapproveRejected.status).toBe(409)
    expect((await reapproveRejected.json()).error.code).toBe('CONCEPT_MAPPING_STATE_CONFLICT')

    // 6. 推进虚拟时间至 2026-08-27，测试作废防自审与按判断日期回看历史资格
    await advanceTime(h, admin1Cookie, '2026-08-24T09:00:00+08:00', '2026-08-27T09:00:00+08:00')

    // 提出人 admin1 不能作废自己提出的映射
    const selfDeprecateRes = await h.post(
      { cookie: admin1Cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/deprecate',
      { input: { mappingIds: [toApprove!.mappingId], reason: '提出人试图自作废' } },
    )
    expect(selfDeprecateRes.status).toBe(403)
    expect((await selfDeprecateRes.json()).error.code).toBe('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')

    // admin2 作废成功，保留原 approvedAt
    const deprecateRes = await h.post(
      { cookie: admin2.cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/deprecate',
      { input: { mappingIds: [toApprove!.mappingId], reason: '院内检验编码停用' } },
    )
    expect(deprecateRes.status).toBe(200)
    const deprecated = deprecateHospitalConceptMappingsResponseSchema.parse(await deprecateRes.json())
    expect(deprecated.data.items[0]).toMatchObject({
      approvedAt: approved.data.items[0]!.approvedAt,
      mappingId: toApprove!.mappingId,
      reviewStatus: 'deprecated',
    })
    expect(deprecated.data.items[0]!.deprecatedAt).not.toBeNull()

    // 按判断日期回看历史资格
    const beforeEffective = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: admin2.cookie }, '/api/his/v1/catalogs/concept-mappings?asOf=2026-08-23')).json(),
    )
    expect(beforeEffective.items.find(i => i.mappingId === toApprove!.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_EFFECTIVE',
    })
    expect(beforeEffective.items.find(i => i.mappingId === toReject!.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_REJECTED',
    })

    const duringActiveWindow = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: admin2.cookie }, '/api/his/v1/catalogs/concept-mappings?asOf=2026-08-25')).json(),
    )
    expect(duringActiveWindow.items.find(i => i.mappingId === toApprove!.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
    })

    const afterDeprecated = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: admin2.cookie }, '/api/his/v1/catalogs/concept-mappings?asOf=2026-08-27')).json(),
    )
    expect(afterDeprecated.items.find(i => i.mappingId === toApprove!.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
    })
  })

  it('支持改版新增行审核、驳回改版释放 supersedes 链、批准新行同事务原子作废旧行，以及 external-sync 成批审核', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '术语改版与同步智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    // 1. v1 提出并批准（2026-08-24）
    const v1Prop = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: 'HOSP-REV-CREA',
            sourceDisplay: '肌酐旧称',
            sourceSystem: 'urn:hosp:lis',
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!

    const v1Approve = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
        input: { mappingIds: [v1Prop.mappingId] },
      })).json(),
    )
    expect(v1Approve.data.deprecatedMappingIds).toEqual([])

    // 2. 提出改版 v2（自动绑定 supersedesMappingId = v1），v1 仍保持 approved 未原地改写
    const v2Prop = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-25',
            mappingVersion: '2.0.0',
            relation: 'exact',
            sourceCode: 'HOSP-REV-CREA',
            sourceDisplay: '肌酐有误改版',
            sourceSystem: 'urn:hosp:lis',
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect(v2Prop.supersedesMappingId).toBe(v1Prop.mappingId)

    // 驳回 v2 须清空 supersedesMappingId，避免永久锁死 v1 的后续改版
    const v2Reject = rejectHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/reject', {
        input: { mappingIds: [v2Prop.mappingId], reason: '改版名称拼写有误' },
      })).json(),
    )
    expect(v2Reject.data.items[0]!.reviewStatus).toBe('rejected')
    expect(v2Reject.data.items[0]!.supersedesMappingId).toBeNull()

    // 3. 推进虚拟时间至 2026-08-26，提出改版 v3 并批准 -> 同事务内先原子作废 v1，再批准 v3
    await advanceTime(h, adminCookie, '2026-08-24T09:00:00+08:00', '2026-08-26T09:00:00+08:00')

    const v3Prop = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-26',
            mappingVersion: '3.0.0',
            relation: 'exact',
            sourceCode: 'HOSP-REV-CREA',
            sourceDisplay: '血清肌酐（酶法新版）',
            sourceSystem: 'urn:hosp:lis',
            supersedesMappingId: v1Prop.mappingId,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect(v3Prop.supersedesMappingId).toBe(v1Prop.mappingId)

    const v3Approve = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
        input: { mappingIds: [v3Prop.mappingId], notesZh: '改版审核通过并原子取代 v1' },
      })).json(),
    )
    expect(v3Approve.data.deprecatedMappingIds).toEqual([v1Prop.mappingId])
    expect(v3Approve.data.items[0]).toMatchObject({
      mappingId: v3Prop.mappingId,
      reviewStatus: 'approved',
      supersedesMappingId: v1Prop.mappingId,
    })

    // 核查按日期回看：2026-08-25 命中 v1，2026-08-26 命中 v3
    const day25 = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings?sourceCode=HOSP-REV-CREA&asOf=2026-08-25')).json(),
    )
    expect(day25.items.find(i => i.mappingId === v1Prop.mappingId)?.eligibility.reasonCode).toBe('ELIGIBLE_EXACT')
    expect(day25.items.find(i => i.mappingId === v3Prop.mappingId)?.eligibility.reasonCode).toBe('MAPPING_NOT_EFFECTIVE')

    const day26 = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings?sourceCode=HOSP-REV-CREA&asOf=2026-08-26')).json(),
    )
    expect(day26.items.find(i => i.mappingId === v1Prop.mappingId)?.eligibility.reasonCode).toBe('MAPPING_DEPRECATED')
    expect(day26.items.find(i => i.mappingId === v3Prop.mappingId)?.eligibility.reasonCode).toBe('ELIGIBLE_EXACT')

    // 4. 外部同步（external-sync）：以 proposed 入库、保留医院侧 reviewer_id 参考，管理员成批审核后才生效
    const extRes = await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
      input: {
        items: [
          {
            domain: 'diagnosis',
            effectiveDate: '2026-08-26',
            externalReviewerId: 'hosp-term-committee-01',
            mappingVersion: '2026.1',
            relation: 'exact',
            sourceCode: 'EXT-DX-HTN',
            sourceDisplay: '院端外部同步高血压编码',
            sourceKind: 'external-sync',
            sourceSystem: 'urn:hosp:terminology-svc',
            targetConceptCode: 'coronary-artery-disease',
          },
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-26',
            externalReviewerId: 'hosp-term-committee-02',
            mappingVersion: '2026.1',
            relation: 'exact',
            sourceCode: 'EXT-LAB-LDL',
            sourceDisplay: '院端外部同步 LDL-C',
            sourceKind: 'external-sync',
            sourceSystem: 'urn:hosp:terminology-svc',
            targetConceptCode: '13457-7',
          },
        ],
      },
    })
    expect(extRes.status).toBe(200)
    const extProposed = proposeHospitalConceptMappingsResponseSchema.parse(await extRes.json()).data.items
    expect(extProposed).toHaveLength(2)
    expect(extProposed[0]).toMatchObject({
      proposedByActorId: agentGrant.actorId,
      reviewStatus: 'proposed',
      reviewerActorId: null,
      reviewerId: 'hosp-term-committee-01',
      sourceKind: 'external-sync',
    })
    expect(extProposed[1]).toMatchObject({
      proposedByActorId: agentGrant.actorId,
      reviewStatus: 'proposed',
      reviewerActorId: null,
      reviewerId: 'hosp-term-committee-02',
      sourceKind: 'external-sync',
    })

    // 审核前未生效
    const extQueue = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings?reviewQueueOnly=true&sourceKind=external-sync')).json(),
    )
    expect(extQueue.total).toBe(2)
    expect(extQueue.items.every(item => !item.eligibility.eligibleForScoreAndRedLine)).toBe(true)

    // 管理员成批审核通过，保留医院侧原审核人参考
    const batchApprove = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
        input: {
          mappingIds: extProposed.map(item => item.mappingId),
          notesZh: '外部术语同步批量核验通过',
        },
      })).json(),
    )
    expect(batchApprove.data.items).toHaveLength(2)
    expect(batchApprove.data.items[0]).toMatchObject({
      reviewStatus: 'approved',
      reviewerActorId: 'actor-administrator',
    })
    expect(batchApprove.data.items[0]!.notesZh).toContain('医院侧原审核人参考: hosp-term-committee-01')
    expect(batchApprove.data.items[1]!.notesZh).toContain('医院侧原审核人参考: hosp-term-committee-02')

    // 5. 回归：人类管理员 A 以 sourceKind: 'external-sync' 提交提案后尝试自审，必须返回 403 CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN
    const humanExtSyncPropRes = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/proposals',
      {
        input: {
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-08-26',
            externalReviewerId: 'ext-spoof-reviewer',
            mappingVersion: '2026.2',
            relation: 'exact',
            sourceCode: 'EXT-SELF-REVIEW-BLOCK',
            sourceDisplay: '人类外部同步防自审回归',
            sourceKind: 'external-sync',
            sourceSystem: 'urn:hosp:terminology-svc',
            targetConceptCode: 'coronary-artery-disease',
          }],
        },
      },
    )
    expect(humanExtSyncPropRes.status).toBe(200)
    const humanExtSyncItem = proposeHospitalConceptMappingsResponseSchema
      .parse(await humanExtSyncPropRes.json())
      .data.items[0]!
    expect(humanExtSyncItem.sourceKind).toBe('external-sync')
    expect(humanExtSyncItem.proposedByActorId).toBe('actor-administrator')

    const selfApproveExtSync = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [humanExtSyncItem.mappingId] } },
    )
    expect(selfApproveExtSync.status).toBe(403)
    expect((await selfApproveExtSync.json()).error.code).toBe('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')

    const selfRejectExtSync = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/reject',
      { input: { mappingIds: [humanExtSyncItem.mappingId], reason: '尝试自审驳回' } },
    )
    expect(selfRejectExtSync.status).toBe(403)
    expect((await selfRejectExtSync.json()).error.code).toBe('CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN')

    // 另一位人类管理员 B 可正常批准该 external-sync 提案
    const admin2 = await h.createSecondAdmin()
    const peerApproveExtSync = await h.post(
      { cookie: admin2.cookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [humanExtSyncItem.mappingId] } },
    )
    expect(peerApproveExtSync.status).toBe(200)
  })

  it('解除住院诊断编码前缀硬锁：覆盖非固定前缀参考库编码、已批准精确映射放行与未映射/待审/驳回/非精确/作废拒绝', async () => {
    const customDxId = 'custom-ref-dx:icd11-2026:BA00'
    const h = await createHarness({
      customReferenceConcepts: [{
        code: 'BA00',
        display: '合成自定义发行版原发性高血压（非2022前缀）',
        domain: 'diagnosis',
        id: customDxId,
        sourceLocator: 'custom-org:icd11-2026:diagnosis:100',
        status: 'active',
        system: 'urn:example:custom-icd11',
        version: '2026.r1',
      }],
    })
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '诊断映射提议智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    // 场景 A：参考发行版中不含旧固定 2022 / nhsa-diagnosis 前缀的 active 诊断编码直接放行
    const stayRef = await admitPatient(h)
    await dischargeAndClear(h, stayRef)
    const refClinical = await (await h.get({ cookie: stayRef.doctor }, `${stayRef.path}/clinical`)).json() as {
      encounterVersion: string
    }
    const confirmCustomRef = await h.post({ cookie: stayRef.doctor }, `${stayRef.path}/diagnoses/confirm`, {
      input: {
        encounterVersion: refClinical.encounterVersion,
        entries: [{ admissionCondition: '1', catalogItemId: customDxId, role: 'primary' }],
        expectedRevision: 0,
      },
    })
    expect(confirmCustomRef.status).toBe(200)

    const refDraft = await (await h.get({ cookie: stayRef.doctor }, `${stayRef.path}/record`)).json() as {
      sourcesHash: string
    }
    expect((await h.post({ cookie: stayRef.doctor }, `${stayRef.path}/record/submit`, {
      input: { expectedRevision: 0, expectedSourcesHash: refDraft.sourcesHash, mainProcedureExecutionId: null },
    })).status).toBe(200)

    const refReview = await h.post({ cookie: stayRef.coder }, `${stayRef.path}/record/review`, {
      input: { expectedRevision: 1, expectedSourcesHash: refDraft.sourcesHash, outcome: 'approved' },
    })
    expect(refReview.status).toBe(200)
    const refArchive = await h.post({ cookie: stayRef.coder }, `${stayRef.path}/record/archive`, {
      input: { expectedRevision: 1, expectedSourcesHash: refDraft.sourcesHash },
    })
    expect(refArchive.status).toBe(200)

    // 场景 B：院内本地诊断编码按术语映射资格放行/拒绝
    const stayLocal = await admitPatient(h)
    await dischargeAndClear(h, stayLocal)
    const localClinical = await (await h.get({ cookie: stayLocal.doctor }, `${stayLocal.path}/clinical`)).json() as {
      encounterVersion: string
    }
    const localCatalog = await (await h.get({ cookie: stayLocal.doctor }, '/api/his/v1/inpatient/clinical-catalog')).json() as {
      diagnoses: Array<{ code: string; display: string; id: string; system: string }>
    }
    const fallbackDx = localCatalog.diagnoses[0]!
    expect(fallbackDx).toBeDefined()

    expect((await h.post({ cookie: stayLocal.doctor }, `${stayLocal.path}/diagnoses/confirm`, {
      input: {
        encounterVersion: localClinical.encounterVersion,
        entries: [{ admissionCondition: '1', catalogItemId: fallbackDx.id, role: 'primary' }],
        expectedRevision: 0,
      },
    })).status).toBe(200)

    const localDraft = await (await h.get({ cookie: stayLocal.doctor }, `${stayLocal.path}/record`)).json() as {
      sourcesHash: string
    }
    expect((await h.post({ cookie: stayLocal.doctor }, `${stayLocal.path}/record/submit`, {
      input: { expectedRevision: 0, expectedSourcesHash: localDraft.sourcesHash, mainProcedureExecutionId: null },
    })).status).toBe(200)

    const reviewPayload = {
      input: { expectedRevision: 1, expectedSourcesHash: localDraft.sourcesHash, outcome: 'approved' },
    }

    // B1：无映射 -> 409 INPATIENT_RECORD_CODING_UNSUPPORTED
    const unmappedReview = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/review`, reviewPayload)
    expect(unmappedReview.status).toBe(409)
    expect((await unmappedReview.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')

    // B2：待审（proposed）exact 映射 -> 仍拒绝
    const proposedExact = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: fallbackDx.code,
            sourceDisplay: fallbackDx.display,
            sourceSystem: fallbackDx.system,
            targetConceptCode: 'coronary-artery-disease',
          }],
        },
      })).json(),
    ).data.items[0]!

    const proposedReview = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/review`, reviewPayload)
    expect(proposedReview.status).toBe(409)
    expect((await proposedReview.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')

    // B3：驳回（rejected）exact 映射 -> 仍拒绝
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/reject', {
      input: { mappingIds: [proposedExact.mappingId], reason: '暂不批准该诊断映射' },
    })).status).toBe(200)

    const rejectedReview = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/review`, reviewPayload)
    expect(rejectedReview.status).toBe(409)
    expect((await rejectedReview.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')

    // B4：已批准但非精确（close）映射 -> 仅作提示，仍拒绝
    const closeProp = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.1.0',
            relation: 'close',
            sourceCode: fallbackDx.code,
            sourceDisplay: fallbackDx.display,
            sourceSystem: fallbackDx.system,
            targetConceptCode: 'coronary-artery-disease',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: [closeProp.mappingId] },
    })).status).toBe(200)

    const closeReview = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/review`, reviewPayload)
    expect(closeReview.status).toBe(409)
    expect((await closeReview.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')

    // B5：已批准精确（exact）映射落到 diagnosis 域标准概念 -> 审核放行（同事务原子作废 close 旧行）
    const exactProp = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            mappingVersion: '2.0.0',
            relation: 'exact',
            sourceCode: fallbackDx.code,
            sourceDisplay: fallbackDx.display,
            sourceSystem: fallbackDx.system,
            targetConceptCode: 'coronary-artery-disease',
          }],
        },
      })).json(),
    ).data.items[0]!
    const approvedExact = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
        input: { mappingIds: [exactProp.mappingId] },
      })).json(),
    )
    expect(approvedExact.data.deprecatedMappingIds).toEqual([closeProp.mappingId])

    const passedReview = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/review`, reviewPayload)
    expect(passedReview.status).toBe(200)

    // B6：作废该精确映射后，归档复检再次拒绝
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/deprecate', {
      input: { mappingIds: [exactProp.mappingId], reason: '映射已废止' },
    })).status).toBe(200)

    const deprecatedArchive = await h.post({ cookie: stayLocal.coder }, `${stayLocal.path}/record/archive`, {
      input: { expectedRevision: 1, expectedSourcesHash: localDraft.sourcesHash },
    })
    expect(deprecatedArchive.status).toBe(409)
    expect((await deprecatedArchive.json()).error.code).toBe('INPATIENT_RECORD_CODING_UNSUPPORTED')
  })

  it('仅已批准精确映射参与概念词表资格与临床事实总账规范化，待审/驳回/非精确映射不参与正式规范化', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '事实总账映射提议智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    const stay = await admitPatient(h)
    const workspaceRow = z.object({
      active_epoch: z.string(),
      workspace_id: z.string(),
    }).parse(
      h.runtime.database.driver
        .prepare('SELECT workspace_id, active_epoch FROM workspace LIMIT 1')
        .get(),
    )
    const fhir = new FhirRepository(h.runtime.database)
    const localLabCode = 'HOSP-LOCAL-CR-99'
    const localLabSystem = 'urn:hosp:local:lis'
    fhir.create({ epoch: workspaceRow.active_epoch, workspaceId: workspaceRow.workspace_id }, {
      category: [{
        coding: [{
          code: 'laboratory',
          display: 'Laboratory',
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
        }],
      }],
      code: {
        coding: [{
          code: localLabCode,
          display: '院内定制血清肌酐',
          system: localLabSystem,
        }],
        text: '院内定制血清肌酐',
      },
      effectiveDateTime: '2026-08-24T08:30:00+08:00',
      encounter: { reference: `Encounter/${stay.admission.id}` },
      id: `obs-local-cr-${randomUUID().slice(0, 8)}`,
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${stay.patient.id}` },
      valueQuantity: {
        code: 'umol/L',
        system: 'http://unitsofmeasure.org',
        unit: 'umol/L',
        value: 168,
      },
    })

    const readLedger = async () => clinicalFactLedgerSchema.parse(
      await (await h.get({ cookie: stay.doctor }, `${stay.path}/clinical-fact-ledger`)).json(),
    )
    const readVocab = async () => {
      const res = await h.get({ cookie: stay.doctor }, '/api/his/v1/catalogs/concept-vocabulary?packId=coronary-cad')
      expect(res.status).toBe(200)
      return conceptVocabularyCatalogResponseSchema.parse(await res.json())
    }

    // 1. 待审（proposed）exact 映射 -> 不参与事实总账规范化
    const proposedLab = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: localLabCode,
            sourceDisplay: '院内定制血清肌酐',
            sourceSystem: localLabSystem,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!

    const ledgerWhileProposed = await readLedger()
    expect(ledgerWhileProposed.facts.some(f => f.itemCode.code === '2160-0')).toBe(false)
    expect(ledgerWhileProposed.facts.some(f => f.itemCode.code === localLabCode)).toBe(true)

    const vocabWhileProposed = await readVocab()
    expect(vocabWhileProposed.mappingEligibility.find(e => e.mappingId === proposedLab.mappingId)).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_APPROVED',
    })

    // 2. 驳回后 -> 仍不参与，词表返回 MAPPING_REJECTED
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/reject', {
      input: { mappingIds: [proposedLab.mappingId], reason: '待核对单位后重提' },
    })).status).toBe(200)

    const vocabWhileRejected = await readVocab()
    expect(vocabWhileRejected.mappingEligibility.find(e => e.mappingId === proposedLab.mappingId)).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_REJECTED',
    })
    expect((await readLedger()).facts.some(f => f.itemCode.code === '2160-0')).toBe(false)

    // 3. 已批准但 relation = 'close' -> 仅作提示，不参与事实总账规范化
    const closeLab = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.5.0',
            relation: 'close',
            sourceCode: localLabCode,
            sourceDisplay: '院内定制血清肌酐',
            sourceSystem: localLabSystem,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: [closeLab.mappingId] },
    })).status).toBe(200)

    const vocabWhileClose = await readVocab()
    expect(vocabWhileClose.mappingEligibility.find(e => e.mappingId === closeLab.mappingId)).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_CLOSE_HINT_ONLY',
      usableForHint: true,
    })
    expect((await readLedger()).facts.some(f => f.itemCode.code === '2160-0')).toBe(false)

    // 4. 改版为 exact 并批准 -> 立即参与概念词表准入与事实总账规范化（落到 2160-0 并携带 mappingVersion）
    const exactLab = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '2.0.0',
            relation: 'exact',
            sourceCode: localLabCode,
            sourceDisplay: '院内定制血清肌酐',
            sourceSystem: localLabSystem,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: [exactLab.mappingId] },
    })).status).toBe(200)

    const vocabWhileApprovedExact = await readVocab()
    expect(vocabWhileApprovedExact.mappingEligibility.find(e => e.mappingId === exactLab.mappingId)).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
    })

    const ledgerWhileApprovedExact = await readLedger()
    const mappedFact = ledgerWhileApprovedExact.facts.find(f => f.itemCode.code === '2160-0')
    expect(mappedFact).toBeDefined()
    expect(mappedFact!.mappingVersion).toBe('2.0.0')
    expect(mappedFact!.eligibleForScoringAndRedLine).toBe(true)
  })

  it('严格按当前有效医院过滤运行时术语映射，其他医院已批准映射绝不跨院生效', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '跨院隔离验证智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    const otherHospitalId = 'hospital-other-branch-99'
    const foreignLabCode = 'FOREIGN-LAB-CR-99'
    const foreignLabSystem = 'urn:hosp:other:lis'
    const foreignDxCode = 'FOREIGN-DX-CAD-99'
    const foreignDxSystem = 'urn:hosp:other:dx'

    const proposed = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [
            {
              domain: 'laboratory',
              effectiveDate: '2026-08-24',
              hospitalId: otherHospitalId,
              mappingVersion: '1.0.0',
              relation: 'exact',
              sourceCode: foreignLabCode,
              sourceDisplay: '外分院肌酐',
              sourceSystem: foreignLabSystem,
              targetConceptCode: '2160-0',
            },
            {
              domain: 'diagnosis',
              effectiveDate: '2026-08-24',
              hospitalId: otherHospitalId,
              mappingVersion: '1.0.0',
              relation: 'exact',
              sourceCode: foreignDxCode,
              sourceDisplay: '外分院冠心病',
              sourceSystem: foreignDxSystem,
              targetConceptCode: 'coronary-artery-disease',
            },
          ],
        },
      })).json(),
    ).data.items
    expect(proposed).toHaveLength(2)

    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: proposed.map(item => item.mappingId) },
    })).status).toBe(200)

    const scope = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
    const asOfDate = '2026-08-24'
    const conceptMappings = h.runtime.moduleHost.ports.resolve(CONCEPT_MAPPING_PORT)

    // 未指定 hospitalId（即按当前活动医院解析）：不得命中其他医院的已批准映射
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate,
      sourceCode: foreignLabCode,
      sourceSystem: foreignLabSystem,
    })).toBeUndefined()
    expect(conceptMappings.resolveApprovedExactTargets?.(scope, {
      asOfDate,
      queries: [{ sourceCode: foreignLabCode, sourceSystem: foreignLabSystem }],
    })).toEqual([undefined])
    expect(conceptMappings.hasApprovedExactDiagnosisMapping(scope, {
      asOfDate,
      sourceCode: foreignDxCode,
      sourceSystem: foreignDxSystem,
    })).toBe(false)
    expect(conceptMappings.listConceptMappingsForVocabulary(scope).some(
      m => m.sourceCode === foreignLabCode || m.sourceCode === foreignDxCode,
    )).toBe(false)

    // 显式指定目标医院 hospitalId 时可精确命中
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate,
      hospitalId: otherHospitalId,
      sourceCode: foreignLabCode,
      sourceSystem: foreignLabSystem,
    })?.targetConceptCode).toBe('2160-0')
    expect(conceptMappings.resolveApprovedExactTargets?.(scope, {
      asOfDate,
      hospitalId: otherHospitalId,
      queries: [{ sourceCode: foreignLabCode, sourceSystem: foreignLabSystem }],
    })?.[0]?.targetConceptCode).toBe('2160-0')
    expect(conceptMappings.hasApprovedExactDiagnosisMapping(scope, {
      asOfDate,
      hospitalId: otherHospitalId,
      sourceCode: foreignDxCode,
      sourceSystem: foreignDxSystem,
    })).toBe(true)
    expect(conceptMappings.listConceptMappingsForVocabulary(scope, { hospitalId: otherHospitalId })).toHaveLength(2)
  })

  it('提前批准未来生效的改版映射时，保留旧映射有效窗口直至新改版生效日无缝接替', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '未来生效改版验证智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    const sourceCode = 'HOSP-FUTURE-HANDOFF-CR'
    const sourceSystem = 'urn:hosp:lis'

    // 1. 2026-08-24 提出并批准 v1
    const v1 = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode,
            sourceDisplay: '院内肌酐旧版',
            sourceSystem,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: [v1.mappingId] },
    })).status).toBe(200)

    // 2. 2026-08-26 提前提出并批准 2026-09-01 生效的改版 v2
    await advanceTime(h, adminCookie, '2026-08-24T09:00:00+08:00', '2026-08-26T09:00:00+08:00')
    const v2 = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-09-01',
            mappingVersion: '2.0.0',
            relation: 'exact',
            sourceCode,
            sourceDisplay: '院内肌酐新版',
            sourceSystem,
            supersedesMappingId: v1.mappingId,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    const approveV2 = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
        input: { mappingIds: [v2.mappingId] },
      })).json(),
    )
    expect(approveV2.data.deprecatedMappingIds).toEqual([v1.mappingId])

    const scope = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
    const conceptMappings = h.runtime.moduleHost.ports.resolve(CONCEPT_MAPPING_PORT)

    // 2026-08-26 至 2026-08-31：旧映射仍保持有效，无空窗期；新映射尚未生效
    for (const dateDuringWindow of ['2026-08-26', '2026-08-31']) {
      const list = hospitalConceptMappingListResponseSchema.parse(
        await (await h.get(
          { cookie: adminCookie },
          `/api/his/v1/catalogs/concept-mappings?sourceCode=${sourceCode}&asOf=${dateDuringWindow}`,
        )).json(),
      )
      const v1Entry = list.items.find(item => item.mappingId === v1.mappingId)!
      const v2Entry = list.items.find(item => item.mappingId === v2.mappingId)!
      expect(v1Entry.deprecatedAt).toBe('2026-09-01T00:00:00+08:00')
      expect(v1Entry.eligibility).toMatchObject({
        eligibleForScoreAndRedLine: true,
        reasonCode: 'ELIGIBLE_EXACT',
      })
      expect(v2Entry.eligibility).toMatchObject({
        eligibleForScoreAndRedLine: false,
        reasonCode: 'MAPPING_NOT_EFFECTIVE',
      })
      expect(conceptMappings.resolveApprovedExactTarget(scope, {
        asOfDate: dateDuringWindow,
        sourceCode,
        sourceSystem,
      })?.mappingId).toBe(v1.mappingId)
      expect(conceptMappings.resolveApprovedExactTargets?.(scope, {
        asOfDate: dateDuringWindow,
        queries: [{ sourceCode, sourceSystem }],
      })?.[0]?.mappingId).toBe(v1.mappingId)
    }

    // 2026-09-01：旧映射作废，新改版无缝接替
    const onEffectiveDate = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get(
        { cookie: adminCookie },
        `/api/his/v1/catalogs/concept-mappings?sourceCode=${sourceCode}&asOf=2026-09-01`,
      )).json(),
    )
    expect(onEffectiveDate.items.find(item => item.mappingId === v1.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
    })
    expect(onEffectiveDate.items.find(item => item.mappingId === v2.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
    })
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-09-01',
      sourceCode,
      sourceSystem,
    })?.mappingId).toBe(v2.mappingId)
    expect(conceptMappings.resolveApprovedExactTargets?.(scope, {
      asOfDate: '2026-09-01',
      queries: [{ sourceCode, sourceSystem }],
    })?.[0]?.mappingId).toBe(v2.mappingId)

    // 3. 在切换日前（2026-08-27）发现尚在有效窗口内的计划作废旧映射有误，允许立即作废并立刻停止生效
    await advanceTime(h, adminCookie, '2026-08-26T09:00:00+08:00', '2026-08-27T09:00:00+08:00')
    const immediateDeprecate = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/deprecate',
      { input: { mappingIds: [v1.mappingId], reason: '切换前发现旧映射存在错误，需立即停用' } },
    )
    expect(immediateDeprecate.status).toBe(200)
    const immediateDeprecated = deprecateHospitalConceptMappingsResponseSchema.parse(await immediateDeprecate.json())
    expect(immediateDeprecated.data.items[0]!.deprecatedAt).toMatch(/^2026-08-27T/)

    // 2026-08-27 当日旧映射立即失效，且重复作废已被 409 拒绝；2026-08-26 历史回看仍保留
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-27',
      sourceCode,
      sourceSystem,
    })).toBeUndefined()
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-26',
      sourceCode,
      sourceSystem,
    })?.mappingId).toBe(v1.mappingId)

    const duplicateDeprecate = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/deprecate',
      { input: { mappingIds: [v1.mappingId], reason: '重复作废应拒绝' } },
    )
    expect(duplicateDeprecate.status).toBe(409)
    expect((await duplicateDeprecate.json()).error.code).toBe('CONCEPT_MAPPING_STATE_CONFLICT')
  })

  it('按精确 ISO 时间戳截点执行同日术语映射审批生效边界（asOf 09:00 不应用 11:00 才批准的映射，11:30 正常应用）', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '同日精确截点验证智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    const stay = await admitPatient(h)
    const workspaceRow = z.object({
      active_epoch: z.string(),
      workspace_id: z.string(),
    }).parse(
      h.runtime.database.driver
        .prepare('SELECT workspace_id, active_epoch FROM workspace LIMIT 1')
        .get(),
    )
    const fhir = new FhirRepository(h.runtime.database)
    const localCode = 'HOSP-SAMEDAY-CR-01'
    const localSystem = 'urn:hosp:sameday:lis'
    fhir.create({ epoch: workspaceRow.active_epoch, workspaceId: workspaceRow.workspace_id }, {
      category: [{
        coding: [{
          code: 'laboratory',
          display: 'Laboratory',
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
        }],
      }],
      code: {
        coding: [{
          code: localCode,
          display: '同日截点肌酐',
          system: localSystem,
        }],
        text: '同日截点肌酐',
      },
      effectiveDateTime: '2026-08-24T08:30:00+08:00',
      issued: '2026-08-24T08:40:00+08:00',
      encounter: { reference: `Encounter/${stay.admission.id}` },
      id: `obs-sameday-cr-${randomUUID().slice(0, 8)}`,
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${stay.patient.id}` },
      valueQuantity: {
        code: 'umol/L',
        system: 'http://unitsofmeasure.org',
        unit: 'umol/L',
        value: 112,
      },
    })

    // 推进虚拟时间至同日 11:00 后提出并批准映射（effectiveDate 为当天 2026-08-24）
    await advanceTime(h, adminCookie, '2026-08-24T09:00:00+08:00', '2026-08-24T11:00:00+08:00')
    const prop = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            mappingVersion: '1.0.0',
            relation: 'exact',
            sourceCode: localCode,
            sourceDisplay: '同日截点肌酐',
            sourceSystem: localSystem,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect((await h.post({ cookie: adminCookie }, '/api/his/v1/catalogs/concept-mappings/actions/approve', {
      input: { mappingIds: [prop.mappingId] },
    })).status).toBe(200)

    // 推进虚拟时间至 11:30
    await advanceTime(h, adminCookie, '2026-08-24T11:00:00+08:00', '2026-08-24T11:30:00+08:00')

    // 1. 回看同日 09:00（早于 11:00 审批时刻）：列表接口报 MAPPING_NOT_APPROVED，总账不应用该映射
    const listAt0900 = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get(
        { cookie: adminCookie },
        `/api/his/v1/catalogs/concept-mappings?sourceCode=${localCode}&asOf=${encodeURIComponent('2026-08-24T09:00:00+08:00')}`,
      )).json(),
    )
    expect(listAt0900.items.find(i => i.mappingId === prop.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_APPROVED',
    })

    const ledgerAt0900 = clinicalFactLedgerSchema.parse(
      await (await h.get(
        { cookie: stay.doctor },
        `${stay.path}/clinical-fact-ledger?asOf=${encodeURIComponent('2026-08-24T09:00:00+08:00')}`,
      )).json(),
    )
    expect(ledgerAt0900.facts.some(f => f.itemCode.code === '2160-0')).toBe(false)
    expect(ledgerAt0900.facts.some(f => f.itemCode.code === localCode)).toBe(true)

    // 2. 查看同日 11:30（晚于 11:00 审批时刻）：列表接口报 ELIGIBLE_EXACT，总账规范化为 2160-0
    const listAt1130 = hospitalConceptMappingListResponseSchema.parse(
      await (await h.get(
        { cookie: adminCookie },
        `/api/his/v1/catalogs/concept-mappings?sourceCode=${localCode}&asOf=${encodeURIComponent('2026-08-24T11:30:00+08:00')}`,
      )).json(),
    )
    expect(listAt1130.items.find(i => i.mappingId === prop.mappingId)?.eligibility).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
    })

    const ledgerAt1130 = clinicalFactLedgerSchema.parse(
      await (await h.get(
        { cookie: stay.doctor },
        `${stay.path}/clinical-fact-ledger?asOf=${encodeURIComponent('2026-08-24T11:30:00+08:00')}`,
      )).json(),
    )
    expect(ledgerAt1130.facts.some(f => f.itemCode.code === '2160-0')).toBe(true)
    expect(ledgerAt1130.facts.some(f => f.itemCode.code === localCode)).toBe(false)
  })

  it('禁止同源编码并存多个已批准精确目标，支持跨目标原子取代，且库内若出现歧义精确目标时临床解析安全闭合', async () => {
    const h = await createHarness()
    const adminCookie = await h.login('admin')
    const agentGrant = await h.createAgentGrant(adminCookie, {
      name: '精确目标唯一性验证智能体',
      operationIds: ['catalog.concept-mappings.list', 'catalog.concept-mappings.propose'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
    })
    expect(agentGrant.response.status).toBe(200)

    const sourceCode = 'HOSP-EXACT-UNIQ-01'
    const sourceSystem = 'urn:hosp:uniq:lis'

    // 1. 提出两个指向不同标准概念的 exact 提案（2823-3 与 2160-0）
    const propDual = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [
            {
              domain: 'laboratory',
              effectiveDate: '2026-08-24',
              mappingVersion: '1.0.0',
              relation: 'exact',
              sourceCode,
              sourceDisplay: '待定生化项',
              sourceSystem,
              targetConceptCode: '2823-3',
            },
            {
              domain: 'laboratory',
              effectiveDate: '2026-08-24',
              mappingVersion: '1.0.0',
              relation: 'exact',
              sourceCode,
              sourceDisplay: '待定生化项',
              sourceSystem,
              targetConceptCode: '2160-0',
            },
          ],
        },
      })).json(),
    ).data.items
    const [propK, propCr] = propDual

    // 2. 同一批同时批准两个冲突的 exact 目标 -> 409 CONCEPT_MAPPING_STATE_CONFLICT
    const batchConflictRes = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [propK!.mappingId, propCr!.mappingId] } },
    )
    expect(batchConflictRes.status).toBe(409)
    expect((await batchConflictRes.json()).error.code).toBe('CONCEPT_MAPPING_STATE_CONFLICT')

    // 3. 先批准 propK（-> 2823-3），再试图无 supersedesMappingId 直接批准 propCr（-> 2160-0）-> 409 拒绝
    expect((await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [propK!.mappingId] } },
    )).status).toBe(200)

    const concurrentExactReject = await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/approve',
      { input: { mappingIds: [propCr!.mappingId] } },
    )
    expect(concurrentExactReject.status).toBe(409)
    expect((await concurrentExactReject.json()).error.code).toBe('CONCEPT_MAPPING_REVISION_CONFLICT')

    // 驳回未挂取代关系的 propCr，改为显式携带 supersedesMappingId = propK 提出跨目标原子更正
    expect((await h.post(
      { cookie: adminCookie },
      '/api/his/v1/catalogs/concept-mappings/actions/reject',
      { input: { mappingIds: [propCr!.mappingId], reason: '须通过显式取代完成跨目标更正' } },
    )).status).toBe(200)

    await advanceTime(h, adminCookie, '2026-08-24T09:00:00+08:00', '2026-08-25T09:00:00+08:00')
    const replaceProp = proposeHospitalConceptMappingsResponseSchema.parse(
      await (await h.post({ token: agentGrant.token }, '/api/his/v1/catalogs/concept-mappings/proposals', {
        input: {
          items: [{
            domain: 'laboratory',
            effectiveDate: '2026-08-25',
            mappingVersion: '2.0.0',
            relation: 'exact',
            sourceCode,
            sourceDisplay: '更正为血清肌酐',
            sourceSystem,
            supersedesMappingId: propK!.mappingId,
            targetConceptCode: '2160-0',
          }],
        },
      })).json(),
    ).data.items[0]!
    expect(replaceProp.supersedesMappingId).toBe(propK!.mappingId)

    const replaceApproved = approveHospitalConceptMappingsResponseSchema.parse(
      await (await h.post(
        { cookie: adminCookie },
        '/api/his/v1/catalogs/concept-mappings/actions/approve',
        { input: { mappingIds: [replaceProp.mappingId], notesZh: '跨目标原子更正为肌酐' } },
      )).json(),
    )
    expect(replaceApproved.data.deprecatedMappingIds).toEqual([propK!.mappingId])
    expect(replaceApproved.data.items[0]?.targetConceptCode).toBe('2160-0')

    const scope = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
    const conceptMappings = h.runtime.moduleHost.ports.resolve(CONCEPT_MAPPING_PORT)
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-24T12:00:00+08:00',
      sourceCode,
      sourceSystem,
    })?.targetConceptCode).toBe('2823-3')
    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-25T12:00:00+08:00',
      sourceCode,
      sourceSystem,
    })?.targetConceptCode).toBe('2160-0')

    // 4. 纵深防线：模拟历史库中已并存两条同源编码 approved exact 行 -> 临床解析 fail-closed 返回 undefined / false，绝不静默取首项
    const ambigCode = 'HOSP-AMBIG-LEGACY-01'
    const ambigSys = 'urn:hosp:legacy:lis'
    const ambigDxCode = 'HOSP-AMBIG-DX-01'
    const ambigDxSys = 'urn:hosp:legacy:dx'
    const defaultHospitalId = conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-25T12:00:00+08:00',
      sourceCode,
      sourceSystem,
    })!.hospitalId
    const nowIso = '2026-08-25T01:00:00.000Z'
    for (const [id, domain, sys, code, target] of [
      ['hcm-ambig-lab-1', 'laboratory', ambigSys, ambigCode, '2823-3'],
      ['hcm-ambig-lab-2', 'laboratory', ambigSys, ambigCode, '2160-0'],
      ['hcm-ambig-dx-1', 'diagnosis', ambigDxSys, ambigDxCode, 'coronary-artery-disease'],
      ['hcm-ambig-dx-2', 'diagnosis', ambigDxSys, ambigDxCode, 'acute-coronary-syndrome'],
    ] as const) {
      h.runtime.database.driver.prepare(`
        INSERT INTO hospital_concept_mapping (
          workspace_id, epoch, mapping_id, hospital_id, domain,
          source_system, source_code, source_display, target_concept_code,
          relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
          mapping_version, effective_date, supersedes_mapping_id,
          approved_at, rejected_at, deprecated_at, notes_zh, source_kind,
          created_at, updated_at
        ) VALUES (
          'workspace-demo', 'epoch-1', ?, ?, ?,
          ?, ?, '遗留歧义测试项', ?,
          'exact', 'approved', 'rev-legacy', NULL, NULL,
          '1.0.0', '2026-08-24', NULL,
          ?, NULL, NULL, NULL, 'hospital-catalog-import',
          ?, ?
        )
      `).run(id, defaultHospitalId, domain, sys, code, target, nowIso, nowIso, nowIso)
    }

    expect(conceptMappings.resolveApprovedExactTarget(scope, {
      asOfDate: '2026-08-25T12:00:00+08:00',
      sourceCode: ambigCode,
      sourceSystem: ambigSys,
    })).toBeUndefined()
    expect(conceptMappings.resolveApprovedExactTargets?.(scope, {
      asOfDate: '2026-08-25T12:00:00+08:00',
      queries: [
        { sourceCode: ambigCode, sourceSystem: ambigSys },
        { sourceCode: ambigCode },
      ],
    })).toEqual([undefined, undefined])
    expect(conceptMappings.hasApprovedExactDiagnosisMapping(scope, {
      asOfDate: '2026-08-25T12:00:00+08:00',
      sourceCode: ambigDxCode,
      sourceSystem: ambigDxSys,
    })).toBe(false)
  })
})
