import { useSyntheticLaboratoryCatalog } from './fixtures/consultation.ts'
import { openReport, resolveReportDraft } from './fixtures/visit-reports.ts'
import { execFile, spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ServerType } from '@hono/node-server'
import {
  agentCapabilityGrantSchema,
  agentClientSchema,
  type AgentCapabilityGrantPurpose,
} from '@clinmesh/contracts/agent'
import type { WorldMode } from '@clinmesh/contracts/his'
import type { HisOperationIdentity } from '@clinmesh/contracts/his-operations'
import { CliProblem, assertCliOperationPolicy } from '../../cli/src/operation-policy.ts'
import { IdentityError, assertOperationGatewayPolicy } from '../src/modules/identity/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { startServer } from '../src/server.ts'
import { z } from 'zod'
import { pciCaseSourceResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  sendConsultationMessageResponseSchema,
  retryConsultationReplyResponseSchema,
  billingQueueSchema,
  caseLaboratoryCatalogSearchSchema,
  clinicalCatalogSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  commandResponseSchema,
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  dispenseResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  registrationCatalogSchema,
  triageQueueSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  startSyntheticCaseResultSchema,
  syntheticCaseInstanceSchema,
  type PatientPersonaContent,
  type ScenarioGenerationRequest,
  type ScenarioProviderCapabilities,
} from '@clinmesh/contracts/scenario'
import type {
  ScenarioGenerationProvider,
  SourcePatientCorpus,
} from '../src/modules/case-simulation/index.ts'
import { sourceArtifactHash } from '../src/modules/case-simulation/index.ts'
import type {
  JsonChatCompletionInput,
  JsonChatCompletionsProvider,
} from '../src/infrastructure/ai/openai-chat-completions.ts'

const cleanups: Array<() => Promise<void>> = []
const execFileAsync = promisify(execFile)
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url))

function generatedPatientBundle() {
  const patient = {
    birthDate: '1988-03-12',
    gender: 'female',
    id: 'synthea-patient',
    name: [{ text: '合成全流程患者' }],
    resourceType: 'Patient',
  }
  const encounter = {
    id: 'synthea-index-encounter',
    period: {
      end: '2026-08-01T09:30:00+08:00',
      start: '2026-08-01T09:00:00+08:00',
    },
    reasonCode: [{ text: '发热伴咽痛' }],
    resourceType: 'Encounter',
    status: 'finished',
    subject: { reference: 'urn:uuid:synthea-patient' },
  }
  const condition = {
    code: {
      coding: [{ code: 'J10.1', display: '流感伴呼吸道表现', system: 'http://hl7.org/fhir/sid/icd-10' }],
    },
    encounter: { reference: 'urn:uuid:synthea-index-encounter' },
    id: 'synthea-index-condition',
    recordedDate: '2026-08-01T09:10:00+08:00',
    resourceType: 'Condition',
    subject: { reference: 'urn:uuid:synthea-patient' },
  }
  const observation = {
    code: {
      coding: [{
        code: '6690-2',
        display: '白细胞计数',
        system: 'http://loinc.org',
      }],
    },
    effectiveDateTime: '2026-08-01T09:15:00+08:00',
    encounter: { reference: 'urn:uuid:synthea-index-encounter' },
    id: 'synthea-index-observation',
    referenceRange: [{
      high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10^9/L', value: 9.5 },
      low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10^9/L', value: 3.5 },
      text: '3.5-9.5 x10^9/L',
    }],
    resourceType: 'Observation',
    status: 'final',
    subject: { reference: 'urn:uuid:synthea-patient' },
    valueQuantity: {
      code: '10*9/L',
      system: 'http://unitsofmeasure.org',
      unit: '10^9/L',
      value: 11.2,
    },
  }
  return {
    entry: [
      { fullUrl: 'urn:uuid:synthea-patient', resource: patient },
      { fullUrl: 'urn:uuid:synthea-index-encounter', resource: encounter },
      { fullUrl: 'urn:uuid:synthea-index-condition', resource: condition },
      { fullUrl: 'urn:uuid:synthea-index-observation', resource: observation },
    ],
    resourceType: 'Bundle',
    type: 'collection',
  }
}

class CliE2eSyntheaProvider implements ScenarioGenerationProvider {
  async capabilities(): Promise<ScenarioProviderCapabilities> {
    return {
      available: true,
      maxPopulation: 1,
      modules: ['fever'],
      providerId: 'synthea',
      providerName: 'Synthetic CLI E2E Synthea',
    }
  }

  async generate(_request: ScenarioGenerationRequest): Promise<SourcePatientCorpus> {
    const raw = generatedPatientBundle()
    return {
      kind: 'synthea-r4',
      sources: [{
        format: 'fhir-r4-bundle',
        hash: sourceArtifactHash(raw),
        patientId: 'synthea-patient',
        raw,
      }],
    }
  }
}

class CliE2eChatProvider implements JsonChatCompletionsProvider {
  readonly #outputs: unknown[]
  readonly requests: JsonChatCompletionInput[] = []
  currentModel = 'synthetic-model-a'

  async resolveModel(): Promise<string> { return this.currentModel }

  constructor(brief: PatientPersonaContent) {
    this.#outputs = [
      brief,
      { reply: '两天前开始发热，咽口水也疼。' },
      new Error('Synthetic temporary dialogue failure'),
      { reply: '没有自己加药。' },
      { conclusion: '白细胞计数升高。', interpretation: 'high', value: 11.2 },
    ]
  }

  async completeJson(input: JsonChatCompletionInput) {
    if (input.schemaName === 'clinical_document_quality' || input.schemaName === 'clinical_document_quality_verification') {
      return { content: JSON.stringify({ issues: [], agentFactChecks: [] }), model: input.model }
    }
    this.requests.push(input)
    const output = this.#outputs.shift()
    if (output === undefined) throw new Error('No synthetic CLI E2E model output remains')
    if (output instanceof Error) throw output
    return { content: JSON.stringify(output), model: input.model }
  }
}

beforeAll(async () => {
  const viteCli = fileURLToPath(new URL('bin/vite.js', import.meta.resolve('vite/package.json')))
  await execFileAsync(process.execPath, [viteCli, 'build'], { cwd: join(repositoryRoot, 'apps/cli') })
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()))
})

async function listen(server: ServerType): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.once('listening', resolve)
  })
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

async function closeServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
}

async function reservePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await listen(server)
  const port = (server.address() as AddressInfo).port
  await closeServer(server)
  return port
}

async function runCli(
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  const entry = fileURLToPath(new URL('../../cli/dist/clinmesh.js', import.meta.url))
  const child = spawn(process.execPath, [entry, ...args], {
    env: {
      PATH: process.env.PATH,
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.end(stdin)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  return { code, stderr, stdout }
}

function cliData<Schema extends z.ZodType>(
  result: Awaited<ReturnType<typeof runCli>>,
  operationId: string,
  schema: Schema,
): z.infer<Schema> {
  expect(result).toMatchObject({ code: 0, stderr: '' })
  const envelope = z.object({
    data: z.unknown(),
    ok: z.literal(true),
    operation: z.object({ id: z.literal(operationId) }).loose(),
    schemaVersion: z.literal(1),
  }).loose().parse(JSON.parse(result.stdout) as unknown)
  return schema.parse(envelope.data)
}

function responseDroppingProxy(upstreamOrigin: string): Server {
  let dropped = false
  return createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || ['connection', 'content-length', 'host'].includes(name)) continue
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
      }
      const body = Buffer.concat(chunks)
      const upstream = await fetch(new URL(request.url ?? '/', upstreamOrigin), {
        ...(body.length === 0 ? {} : { body }),
        headers,
        method: request.method ?? 'GET',
      })
      const payload = Buffer.from(await upstream.arrayBuffer())
      if (
        !dropped
        && request.method === 'POST'
        && request.url?.startsWith('/api/his/v1/patients') === true
      ) {
        dropped = true
        response.destroy()
        return
      }
      const responseHeaders: Record<string, string> = {}
      upstream.headers.forEach((value, name) => { responseHeaders[name] = value })
      response.writeHead(upstream.status, responseHeaders)
      response.end(payload)
    } catch {
      response.destroy()
    }
  })
}

async function createAdministratorCliProcessFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-cli-process-'))
  const password = 'synthetic-cli-process-password'
  const port = await reservePort()
  const serverOrigin = `http://127.0.0.1:${port}`
  const runtime = await createClinMeshRuntime({
    authBaseUrl: serverOrigin,
    authSecret: 'synthetic-cli-process-secret-32-bytes',
    cursorSecret: 'synthetic-cli-process-cursor-secret',
    databasePath: join(directory, 'clinmesh.sqlite'),
    demoPassword: password,
    migrationMode: 'apply',
    trustedOrigins: [serverOrigin],
  })
  const server = startServer({ app: runtime.app, hostname: '127.0.0.1', port })
  expect(await listen(server)).toBe(serverOrigin)
  cleanups.push(async () => {
    await closeServer(server)
    await runtime.close()
    await rm(directory, { force: true, recursive: true })
  })

  const humanEnv = { CLINMESH_CONFIG_DIR: join(directory, 'cli-config') }
  const humanLogin = await runCli([
    'auth', 'login',
    '--profile', 'admin',
    '--server-url', serverOrigin,
    '--email', 'admin@demo.clinmesh.local',
    '--password-stdin',
  ], humanEnv, `${password}\n`)
  expect(humanLogin).toMatchObject({ code: 0, stderr: '' })
  expect(JSON.parse(humanLogin.stdout)).toMatchObject({
    data: { authMode: 'human', profile: 'admin', serverUrl: serverOrigin },
    ok: true,
  })
  const humanContext = await runCli(
    ['context', 'show', '--profile', 'admin'],
    humanEnv,
  )
  expect(humanContext).toMatchObject({ code: 0, stderr: '' })
  expect(JSON.parse(humanContext.stdout)).toMatchObject({
    data: {
      actor: { roleCode: 'administrator', workspaceId: 'workspace-demo' },
      worldMode: 'sandbox',
    },
    ok: true,
  })
  return { humanEnv, serverOrigin }
}

describe('clinmesh CLI process over real HTTP', () => {
  it('prepares PCI data idempotently and synchronizes the local data catalog through built CLI processes', async () => {
    const { humanEnv } = await createAdministratorCliProcessFixture()

    const prepareArgs = ['admin', 'pci-case', 'prepare', '--expected-epoch', 'epoch-1', '--profile', 'admin', '--idempotency-key', 'cli-pci-prepare-1']
    const prepared = cliData(await runCli(prepareArgs, humanEnv), 'admin.pci-case.prepare', pciCaseSourceResponseSchema)
    expect(prepared.data.case).toMatchObject({ status: 'brief-ready', activeBriefRevision: 1, revision: 2 })
    expect(cliData(await runCli(prepareArgs, humanEnv), 'admin.pci-case.prepare', pciCaseSourceResponseSchema)).toEqual(prepared)
    const repeated = cliData(await runCli([...prepareArgs.slice(0, -1), 'cli-pci-prepare-2'], humanEnv), 'admin.pci-case.prepare', pciCaseSourceResponseSchema)
    expect(repeated.data).toEqual(prepared.data)
    expect(repeated.effects).toEqual([])

    const dataSyncOutput = await runCli(['data', 'sync', '--profile', 'admin'], humanEnv)
    expect(dataSyncOutput).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(dataSyncOutput.stdout)).toMatchObject({
      data: { registeredCount: expect.any(Number) },
      ok: true,
    })
  }, 30_000)

  it('recovers one response-lost Agent write through its Command receipt without duplicating the Effect', async () => {
    const { humanEnv, serverOrigin } = await createAdministratorCliProcessFixture()
    const clientCreateOutput = await runCli([
      'agent', 'client', 'create',
      '--profile', 'admin',
      '--name', 'CLI process registrar',
      '--idempotency-key', 'cli-e2e-client-create-1',
    ], humanEnv)
    expect(clientCreateOutput).toMatchObject({ code: 0, stderr: '' })
    const client = agentClientSchema.parse(
      (JSON.parse(clientCreateOutput.stdout) as { data: unknown; ok: boolean }).data,
    )
    const grantCreateOutput = await runCli([
      'agent', 'grant', 'create',
      '--profile', 'admin',
      '--agent-client-id', client.agentClientId,
      '--practitioner-role-id', 'practitioner-role-registrar',
      '--purpose', 'evaluation',
      '--operation', 'fhir.metadata.read',
      '--operation', 'patient.create',
      '--operation', 'patient.search',
      '--ttl-seconds', '3600',
      '--idempotency-key', 'cli-e2e-registrar-grant-1',
    ], humanEnv)
    expect(grantCreateOutput).toMatchObject({ code: 0, stderr: '' })
    const grant = agentCapabilityGrantSchema.parse(
      (JSON.parse(grantCreateOutput.stdout) as { data: unknown; ok: boolean }).data,
    )
    const agentEnv = {
      CLINMESH_AGENT_ID: 'cli-process-agent',
      CLINMESH_AGENT_TASK_ID: 'cli-process-task',
      CLINMESH_SERVER_URL: serverOrigin,
      CLINMESH_TOKEN: grant.token,
    }

    const agentContextOutput = await runCli(['context', 'show'], agentEnv)
    expect(agentContextOutput).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(agentContextOutput.stdout)).toMatchObject({
      data: {
        grant: { purpose: 'evaluation' },
        purpose: 'evaluation',
        worldMode: 'sandbox',
      },
      ok: true,
    })

    const metadata = await runCli(['fhir', 'metadata'], agentEnv)
    expect(metadata).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(metadata.stdout)).toMatchObject({
      data: { fhirVersion: '5.0.0', resourceType: 'CapabilityStatement' },
      ok: true,
      operation: { id: 'fhir.metadata.read' },
    })

    const initialQuery = await runCli(
      ['patient', 'search', '--query', 'MZ20260826001'],
      agentEnv,
    )
    expect(initialQuery).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(initialQuery.stdout)).toMatchObject({
      ok: true,
      operation: { id: 'patient.search' },
    })

    const proxy = responseDroppingProxy(serverOrigin)
    proxy.listen(0, '127.0.0.1')
    const proxyOrigin = await listen(proxy)
    cleanups.push(() => closeServer(proxy))
    const patientInput = JSON.stringify({
      birthDate: '1992-05-06',
      gender: 'female',
      identifier: 'CLI-E2E-0001',
      name: '合成 CLI 患者',
    })
    const idempotencyKey = 'cli-e2e-patient-create-0001'
    const ambiguous = await runCli([
      'patient', 'create',
      '--input', '-',
      '--idempotency-key', idempotencyKey,
    ], { ...agentEnv, CLINMESH_SERVER_URL: proxyOrigin }, patientInput)
    expect(ambiguous.code).toBe(7)
    expect(ambiguous.stdout).toBe('')
    expect(JSON.parse(ambiguous.stderr)).toMatchObject({
      error: {
        code: 'ambiguous_outcome',
        idempotencyKey,
        operationId: 'patient.create',
        outcome: 'ambiguous',
      },
      ok: false,
    })

    const receipt = await runCli([
      'command', 'receipt', 'get',
      '--operation-id', 'patient.create',
      '--idempotency-key', idempotencyKey,
    ], agentEnv)
    expect(receipt).toMatchObject({ code: 0, stderr: '' })
    const receiptEnvelope = JSON.parse(receipt.stdout)
    expect(receiptEnvelope).toMatchObject({
      data: {
        idempotencyKey,
        operationId: 'patient.create',
        status: 'completed',
      },
      ok: true,
    })

    const triageGrantOutput = await runCli([
      'agent', 'grant', 'create',
      '--profile', 'admin',
      '--agent-client-id', client.agentClientId,
      '--practitioner-role-id', 'practitioner-role-triage-nurse',
      '--purpose', 'evaluation',
      '--operation', 'triage.record',
      '--ttl-seconds', '3600',
      '--idempotency-key', 'cli-e2e-triage-grant-1',
    ], humanEnv)
    expect(triageGrantOutput).toMatchObject({ code: 0, stderr: '' })
    const triageGrant = agentCapabilityGrantSchema.parse(
      (JSON.parse(triageGrantOutput.stdout) as { data: unknown; ok: boolean }).data,
    )
    const crossGrantReceipt = await runCli([
      'command', 'receipt', 'get',
      '--operation-id', 'patient.create',
      '--idempotency-key', idempotencyKey,
    ], { ...agentEnv, CLINMESH_TOKEN: triageGrant.token })
    expect(crossGrantReceipt).toMatchObject({ code: 3, stdout: '' })
    expect(JSON.parse(crossGrantReceipt.stderr)).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED', type: 'authorization' },
      ok: false,
    })

    const replay = await runCli([
      'patient', 'create',
      '--input', '-',
      '--idempotency-key', idempotencyKey,
    ], agentEnv, patientInput)
    expect(replay).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(replay.stdout).data).toEqual(receiptEnvelope.data.response)

    const finalQuery = await runCli(
      ['patient', 'search', '--query', 'CLI-E2E-0001'],
      agentEnv,
    )
    expect(finalQuery).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(finalQuery.stdout)).toMatchObject({
      data: {
        items: [expect.objectContaining({ identifier: 'CLI-E2E-0001' })],
        total: 1,
      },
      ok: true,
    })
  }, 30_000)

  describe.sequential('completes one generated Synthetic Case across all HIS roles through built CLI processes', () => {
    let close: (() => Promise<void>) | undefined
    let consultation: Awaited<ReturnType<typeof consult>>
    let investigation: Awaited<ReturnType<typeof investigate>>

    afterAll(async () => { await close?.() })

    it('生成病例、挂号分诊并恢复问诊回复', async () => {
      consultation = await consult(cleanup => { close = cleanup })
    }, 60_000)

    it('签署病历、确认诊断并完成检验缴费和报告确认', async () => {
      investigation = await investigate(consultation)
    }, 60_000)

    it('开具处方、完诊、收款并审方发药', async () => {
      await dispensePrescription(consultation, investigation)
    }, 60_000)
  })

  async function consult(onClose: (cleanup: () => Promise<void>) => void) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-cli-cross-role-'))
    const password = 'synthetic-cli-cross-role-password'
    const port = await reservePort()
    const serverOrigin = `http://127.0.0.1:${port}`
    const brief: PatientPersonaContent = {
      chiefComplaint: '发热伴咽痛两天',
      knownHistorySummary: '既往体健，无已知药物过敏。',
      medicationMemory: '自己吃过一次退烧药。',
      openingStatement: '医生您好，我发热两天了，吞咽时咽痛。',
      persona: {
        attitude: '听医生的',
        character: '温和',
        healthLiteracy: '高中文化',
        speechStyle: '普通话',
      },
      symptomExperience: '两天前开始发热，最高 38.8 摄氏度，咽口水疼。',
    }
    const chatProvider = new CliE2eChatProvider(brief)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: serverOrigin,
      authSecret: 'synthetic-cli-cross-role-secret-32-bytes',
      chatCompletionsProvider: chatProvider,
      cursorSecret: 'synthetic-cli-cross-role-cursor-secret',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'synthetic-cli-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'synthetic-cli-brief-model',
      consultationModel: 'synthetic-cli-consultation-model',
      syntheaProvider: new CliE2eSyntheaProvider(),
      trustedOrigins: [serverOrigin],
    })
    useSyntheticLaboratoryCatalog(runtime)
    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', port })
    expect(await listen(server)).toBe(serverOrigin)
    onClose(async () => {
      await closeServer(server)
      await runtime.close()
      await rm(directory, { force: true, recursive: true })
    })

    const signIn = await fetch(`${serverOrigin}/api/auth/sign-in/email`, {
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
      headers: { 'content-type': 'application/json', origin: serverOrigin },
      method: 'POST',
    })
    expect(signIn.status).toBe(200)
    const cookie = signIn.headers.getSetCookie()[0]?.split(';', 1)[0] ?? ''
    const controlHeaders = {
      'content-type': 'application/json',
      cookie,
      origin: serverOrigin,
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    }
    const adminContext = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
    await runtime.scenarioData.enqueueGeneration({
      context: adminContext,
      idempotencyKey: 'cli-cross-role-generation-1',
      request: {
        moduleMode: 'all',
        modules: [],
        name: 'CLI 跨岗位病例',
        population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
        providerId: 'synthea',
        seeds: { clinical: 7331, population: 4242 },
        timeRange: { end: '2026-08-01', start: '2020-01-01' },
        timeZone: 'Asia/Shanghai',
      },
    })
    const generation = await runtime.scenarioData.processNextGenerationJob()
    expect(generation).toMatchObject({ status: 'succeeded' })
    const caseId = generation?.caseIds[0]
    if (caseId === undefined) throw new Error('CLI cross-role generation produced no Synthetic Case')

    await runtime.patientPersona.enqueue({
      caseId,
      context: adminContext,
      idempotencyKey: 'cli-cross-role-brief-1',
    })
    expect(await runtime.patientPersona.processNext()).toMatchObject({ status: 'succeeded' })
    const caseResponse = await fetch(
      `${serverOrigin}/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}`,
      { headers: { cookie } },
    )
    const syntheticCase = syntheticCaseInstanceSchema.parse(await caseResponse.json())
    expect(syntheticCase).toMatchObject({ activeBriefRevision: 1, status: 'brief-ready' })

    const clientResponse = await fetch(`${serverOrigin}/api/agent/v1/clients`, {
      body: JSON.stringify({ name: 'CLI cross-role Agent' }),
      headers: { ...controlHeaders, 'idempotency-key': 'cli-cross-role-client-1' },
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    const mintGrant = async (
      role: string,
      operationIds: string[],
      idempotencyKey: string,
    ) => {
      const response = await fetch(`${serverOrigin}/api/agent/v1/grants`, {
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds,
          practitionerRoleId: `practitioner-role-${role}`,
          purpose: 'evaluation',
          ttlSeconds: 3600,
        }),
        headers: { ...controlHeaders, 'idempotency-key': idempotencyKey },
        method: 'POST',
      })
      expect(response.status).toBe(200)
      return agentCapabilityGrantSchema.parse(await response.json()).token
    }
    const agentEnv = (token: string) => ({
      NODE_COMPILE_CACHE: join(directory, 'compile-cache'),
      CLINMESH_AGENT_ID: 'cli-cross-role-agent',
      CLINMESH_AGENT_TASK_ID: 'cli-cross-role-task',
      CLINMESH_SERVER_URL: serverOrigin,
      CLINMESH_TOKEN: token,
    })
    const execute = (
      token: string,
      args: string[],
      input?: unknown,
    ) => runCli(args, agentEnv(token), input === undefined ? undefined : JSON.stringify(input))

    const registrarToken = await mintGrant('registrar', [
      'catalog.registration.read',
      'registration.synthetic-case.start',
    ], 'cli-cross-role-registrar-grant-1')
    const registrationCatalog = cliData(
      await execute(registrarToken, ['catalog', 'registration', 'get']),
      'catalog.registration.read',
      registrationCatalogSchema,
    )
    const started = cliData(
      await execute(registrarToken, [
        'registration', 'synthetic-case', 'start',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-start-1',
      ], {
        activeBriefRevision: syntheticCase.activeBriefRevision,
        caseId,
        departmentId: registrationCatalog.departments[0]?.id,
        expectedCaseRevision: syntheticCase.revision,
        locationId: registrationCatalog.locations[0]?.id,
        visitDate: registrationCatalog.virtualDate,
        visitTypeId: registrationCatalog.visitTypes[0]?.id,
      }),
      'registration.synthetic-case.start',
      commandResponseSchema(startSyntheticCaseResultSchema),
    ).data
    const administratorToken = await mintGrant('administrator', [
      'registration.synthetic-case.start',
    ], 'cli-cross-role-administrator-grant-1')
    const crossRoleReceipt = await execute(administratorToken, [
      'command', 'receipt', 'get',
      '--operation-id', 'registration.synthetic-case.start',
      '--idempotency-key', 'cli-cross-role-start-1',
    ])
    expect(crossRoleReceipt).toMatchObject({ code: 1, stdout: '' })
    expect(JSON.parse(crossRoleReceipt.stderr)).toMatchObject({
      error: { code: 'COMMAND_RECEIPT_NOT_FOUND' },
      ok: false,
    })

    const triageToken = await mintGrant('triage-nurse', [
      'triage.queue.list',
      'triage.record',
    ], 'cli-cross-role-triage-grant-1')
    const triageQueue = cliData(
      await execute(triageToken, ['triage', 'queue', 'list', '--status', 'pending']),
      'triage.queue.list',
      triageQueueSchema,
    )
    const triageItem = triageQueue.items.find(item => item.encounterId === started.encounterId)
    if (triageItem === undefined) throw new Error('Synthetic Case did not enter the triage queue')
    const triage = cliData(
      await execute(triageToken, [
        'triage', 'record', '--input', '-', '--idempotency-key', 'cli-cross-role-triage-1',
      ], {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
        chiefComplaint: '发热伴咽痛两天',
        encounterId: triageItem.encounterId,
        encounterVersion: triageItem.encounterVersion,
        oxygenSaturationPct: 98,
        pulseBpm: 102,
        respirationBpm: 20,
        taskId: triageItem.taskId,
        taskVersion: triageItem.taskVersion,
        temperatureC: 38.6,
      }),
      'triage.record',
      triageResponseSchema,
    ).data
    expect(triage.status).toBe('awaiting-doctor')

    const doctorToken = await mintGrant('outpatient-doctor', [
      'catalog.clinical.read',
      'doctor.case.get',
      'doctor.case.laboratory-catalog.search',
      'doctor.queue.list',
      'encounter.clinical-document.draft.set',
      'encounter.clinical-document.sign.preview',
      'encounter.clinical-document.sign',
      'encounter.complete',
      'encounter.completion.preview',
      'encounter.consultation.ask',
      'encounter.consultation.reply.retry',
      'encounter.diagnosis.confirm',
      'encounter.diagnosis.draft.set',
      'encounter.laboratory-request.draft.set',
      'encounter.laboratory-request.issue',
      'encounter.prescription.draft.set',
      'encounter.prescription.issue',
    ], 'cli-cross-role-doctor-grant-1')
    const doctorQueue = cliData(
      await execute(doctorToken, ['doctor', 'queue', 'list']),
      'doctor.queue.list',
      doctorQueueSchema,
    )
    const doctorItem = doctorQueue.items.find(item => item.encounterId === started.encounterId)
    if (doctorItem === undefined) throw new Error('Triaged case did not enter the doctor queue')
    const initialCase = cliData(
      await execute(doctorToken, ['doctor', 'case', 'get', '--case-id', doctorItem.caseId]),
      'doctor.case.get',
      doctorCaseDetailSchema,
    )
    if (initialCase.consultation === undefined) {
      throw new Error('Generated case has no consultation record')
    }
    cliData(
      await execute(doctorToken, [
        'encounter', 'consultation', 'ask',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-question-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: doctorItem.encounterVersion,
        expectedConsultationVersion: initialCase.consultation.version,
        message: '您什么时候开始发热的？',
        taskId: doctorItem.taskId,
        taskVersion: doctorItem.taskVersion,
      }),
      'encounter.consultation.ask',
      sendConsultationMessageResponseSchema,
    )
    const activeDoctorItem = cliData(
      await execute(doctorToken, ['doctor', 'queue', 'list']),
      'doctor.queue.list',
      doctorQueueSchema,
    ).items.find(item => item.encounterId === started.encounterId)
    if (activeDoctorItem === undefined) throw new Error('Consultation did not start the first visit')
    const beforeFailure = cliData(await execute(doctorToken, ['doctor', 'case', 'get', '--case-id', doctorItem.caseId]), 'doctor.case.get', doctorCaseDetailSchema)
    const failedQuestion = await execute(doctorToken, [
      'encounter', 'consultation', 'ask', '--input', '-', '--idempotency-key', 'cli-question-with-outage',
    ], {
      encounterId: activeDoctorItem.encounterId, encounterVersion: activeDoctorItem.encounterVersion,
      taskId: activeDoctorItem.taskId, taskVersion: activeDoctorItem.taskVersion,
      expectedConsultationVersion: beforeFailure.consultation!.version, message: '您自己加过药吗？',
    })
    expect(failedQuestion.code).toBe(7)
    const pending = cliData(await execute(doctorToken, ['doctor', 'case', 'get', '--case-id', doctorItem.caseId]), 'doctor.case.get', doctorCaseDetailSchema)
    const retryArgs = ['encounter', 'consultation', 'retry-reply', '--input', '-', '--idempotency-key', 'cli-retry-patient-reply']
    const retryInput = { encounterId: activeDoctorItem.encounterId, expectedConsultationVersion: pending.consultation!.version }
    chatProvider.currentModel = 'synthetic-model-b'
    const recovered = cliData(await execute(doctorToken, retryArgs, retryInput), 'encounter.consultation.reply.retry', retryConsultationReplyResponseSchema)
    expect(recovered.data.patientTurn.messageText).toBe('没有自己加药。')
    expect(chatProvider.requests.filter(request => request.schemaName === 'patient_dialogue_reply').map(request => request.model))
      .toEqual(['synthetic-model-a', 'synthetic-model-a', 'synthetic-model-b'])
    const modelCallCount = chatProvider.requests.length
    chatProvider.currentModel = 'synthetic-model-c'
    expect(cliData(await execute(doctorToken, retryArgs, retryInput), 'encounter.consultation.reply.retry', retryConsultationReplyResponseSchema)).toEqual(recovered)
    expect(chatProvider.requests).toHaveLength(modelCallCount)
    return { execute, doctorToken, doctorItem, mintGrant, runtime, pending, activeDoctorItem, password, serverOrigin }
  }

  async function investigate(consultation: Awaited<ReturnType<typeof consult>>) {
    const { execute, doctorToken, doctorItem, mintGrant, runtime, pending, activeDoctorItem } = consultation
    const laboratoryCatalog = cliData(
      await execute(doctorToken, [
        'doctor', 'case', 'laboratory-catalog', 'search',
        '--case-id', doctorItem.caseId,
        '--query', '血常规',
      ]),
      'doctor.case.laboratory-catalog.search',
      caseLaboratoryCatalogSearchSchema,
    )
    expect(laboratoryCatalog.items).toEqual([])
    const clinicalCatalog = cliData(
      await execute(doctorToken, ['catalog', 'clinical', 'get']),
      'catalog.clinical.read',
      clinicalCatalogSchema,
    )
    const laboratoryConcept = clinicalCatalog.laboratory.find(item => item.id === 'lab-cbc')
    if (laboratoryConcept === undefined) throw new Error('Hospital clinical catalog has no CBC')
    const cashierToken = await mintGrant('cashier', [
      'billing.queue.list',
      'payment.confirm',
      'payment.preview',
    ], 'cli-cross-role-cashier-grant-1')
    const document = {
      allergyHistory: '否认已知药物过敏。',
      assessment: '结合问诊和检验结果，考虑甲型流感。',
      chiefComplaint: '发热伴咽痛两天。',
      disposition: '门诊口服抗病毒药物治疗。',
      familyHistory: '否认特殊家族遗传病史。',
      followUp: '三天后复诊，持续高热或气促时立即就医。',
      historyOfPresentIllness: '两天前出现发热，最高体温 38.8 摄氏度，伴咽痛。',
      menstrualHistory: '患者自述既往月经规律。',
      obstetricHistory: '患者自述既往婚育史无特殊。',
      physicalExamination: '神志清楚，咽部充血，双肺呼吸音清。',
      priorMedicalHistory: '既往体健。',
    }
    const documentDraft = cliData(
      await execute(doctorToken, [
        'encounter', 'clinical-document', 'draft', 'set',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-document-draft-1',
      ], {
        document,
        encounterId: doctorItem.encounterId,
        encounterVersion: activeDoctorItem.encounterVersion,
        expectedDraftVersion: pending.clinicalDocument?.draft?.version ?? 0,
      }),
      'encounter.clinical-document.draft.set',
      clinicalDocumentDraftResponseSchema,
    ).data
    const documentPreview = cliData(
      await execute(doctorToken, [
        'encounter', 'clinical-document', 'sign', 'preview',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-document-preview-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: activeDoctorItem.encounterVersion,
        expectedDraftVersion: documentDraft.draftVersion,
      }),
      'encounter.clinical-document.sign.preview',
      clinicalDocumentSignPreviewResponseSchema,
    ).data
    cliData(
      await execute(doctorToken, [
        'encounter', 'clinical-document', 'sign', 'commit',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-document-sign-1',
      ], {
        commitToken: documentPreview.commitToken,
        encounterId: doctorItem.encounterId,
        encounterVersion: activeDoctorItem.encounterVersion,
        previewId: documentPreview.previewId,
      }),
      'encounter.clinical-document.sign',
      clinicalDocumentSignResponseSchema,
    )
    const diagnosisDraft = cliData(
      await execute(doctorToken, [
        'encounter', 'diagnosis', 'draft', 'set',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-diagnosis-draft-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: activeDoctorItem.encounterVersion,
        entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
        expectedDraftVersion: 0,
      }),
      'encounter.diagnosis.draft.set',
      diagnosisDraftResponseSchema,
    ).data
    const diagnosis = cliData(
      await execute(doctorToken, [
        'encounter', 'diagnosis', 'confirm',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-diagnosis-confirm-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: activeDoctorItem.encounterVersion,
        expectedDraftVersion: diagnosisDraft.draftVersion,
      }),
      'encounter.diagnosis.confirm',
      confirmDiagnosisResponseSchema,
    ).data
    const laboratoryDraft = cliData(
      await execute(doctorToken, [
        'encounter', 'laboratory-request', 'draft', 'set',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-lab-draft-1',
      ], {
        catalogItemId: laboratoryConcept.id,
        encounterId: doctorItem.encounterId,
        encounterVersion: diagnosis.encounterVersion,
        expectedDraftVersion: 0,
        indicationCode: 'fever',
      }),
      'encounter.laboratory-request.draft.set',
      laboratoryRequestDraftResponseSchema,
    ).data
    const laboratoryIssue = cliData(
      await execute(doctorToken, [
        'encounter', 'laboratory-request', 'issue',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-lab-issue-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: diagnosis.encounterVersion,
        expectedDraftVersion: laboratoryDraft.draftVersion,
      }),
      'encounter.laboratory-request.issue',
      issueLaboratoryRequestResponseSchema,
    ).data
    const laboratoryBilling = cliData(
      await execute(cashierToken, [
        'billing', 'queue', 'list', '--category', 'laboratory', '--status', 'pending',
      ]),
      'billing.queue.list',
      billingQueueSchema,
    ).items.find(item => item.chargeItemId === laboratoryIssue.request.billing?.chargeItemId)
    if (laboratoryBilling === undefined) throw new Error('Original laboratory charge did not enter billing')
    const laboratoryPreview = cliData(
      await execute(cashierToken, [
        'payment', 'preview', '--input', '-', '--idempotency-key', 'cli-cross-role-lab-preview-1',
      ], {
        caseId: doctorItem.caseId,
        category: 'laboratory',
        chargeItemId: laboratoryBilling.chargeItemId,
        chargeVersion: laboratoryBilling.chargeVersion,
        simulatorRule: 'success',
      }),
      'payment.preview',
      paymentPreviewResponseSchema,
    ).data
    const laboratoryPayment = cliData(
      await execute(cashierToken, [
        'payment', 'confirm', '--input', '-', '--idempotency-key', 'cli-cross-role-lab-payment-1',
      ], {
        chargeItemId: laboratoryPreview.chargeItemId,
        chargeVersion: laboratoryPreview.chargeVersion,
        commitToken: laboratoryPreview.commitToken,
        previewId: laboratoryPreview.previewId,
      }),
      'payment.confirm',
      paymentResponseSchema,
    ).data
    expect(laboratoryPayment).toMatchObject({ outcome: 'success', remainingFen: 0 })
    await runtime.dispatchPending()
    const reportedCase = cliData(
      await execute(doctorToken, ['doctor', 'case', 'get', '--case-id', doctorItem.caseId]),
      'doctor.case.get',
      doctorCaseDetailSchema,
    )
    const laboratoryRequest = reportedCase.laboratoryRequests?.requests[0]
    if (laboratoryRequest?.report === undefined) throw new Error('LIS did not create a report')
    // CLI 查询不产生医生查看记录，转由责任医生本人在工作台查看。
    expect(reportedCase.sameVisitReportViews).toEqual([])
    const login = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: consultation.serverOrigin },
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: consultation.password }),
    })
    expect(login.status).toBe(200)
    const doctor = login.headers.getSetCookie()[0]!.split(';', 1)[0]!
    await openReport(runtime, doctor, doctorItem.encounterId, laboratoryRequest.report, consultation.serverOrigin)
    await resolveReportDraft(runtime, doctor, doctorItem.caseId, 'discard', consultation.serverOrigin)

    return { cashierToken, diagnosis }
  }

  async function dispensePrescription(
    consultation: Awaited<ReturnType<typeof consult>>,
    investigation: Awaited<ReturnType<typeof investigate>>,
  ) {
    const { execute, doctorToken, doctorItem, mintGrant } = consultation
    const { cashierToken, diagnosis } = investigation
    const prescriptionDraft = cliData(
      await execute(doctorToken, [
        'encounter', 'prescription', 'draft', 'set',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-prescription-draft-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: diagnosis.encounterVersion,
        expectedDraftVersion: 0,
        items: [{
          catalogItemId: 'medication-oseltamivir',
          courseDays: 5,
          doseText: '75 mg',
          frequencyCode: 'BID',
          quantity: 10,
          routeCode: 'PO',
        }],
      }),
      'encounter.prescription.draft.set',
      prescriptionDraftResponseSchema,
    ).data
    const prescription = cliData(
      await execute(doctorToken, [
        'encounter', 'prescription', 'issue',
        '--input', '-',
        '--idempotency-key', 'cli-cross-role-prescription-issue-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: diagnosis.encounterVersion,
        expectedDraftVersion: prescriptionDraft.draftVersion,
      }),
      'encounter.prescription.issue',
      issuePrescriptionResponseSchema,
    ).data.prescriptions[0]!
    const completionPreview = cliData(
      await execute(doctorToken, [
        'encounter', 'completion', 'preview', '--encounter-id', doctorItem.encounterId,
      ]),
      'encounter.completion.preview',
      encounterCompletionPreviewSchema,
    )
    expect(completionPreview.canComplete).toBe(true)
    const completion = cliData(
      await execute(doctorToken, [
        'encounter', 'complete', '--input', '-', '--idempotency-key', 'cli-cross-role-complete-1',
      ], {
        encounterId: doctorItem.encounterId,
        encounterVersion: diagnosis.encounterVersion,
      }),
      'encounter.complete',
      encounterCompletionResponseSchema,
    ).data

    const medicationBilling = cliData(
      await execute(cashierToken, [
        'billing', 'queue', 'list', '--category', 'medication', '--status', 'pending',
      ]),
      'billing.queue.list',
      billingQueueSchema,
    ).items.find(item => item.caseId === doctorItem.caseId)
    if (medicationBilling === undefined) throw new Error('Medication charge did not enter billing')
    const medicationPreview = cliData(
      await execute(cashierToken, [
        'payment', 'preview', '--input', '-', '--idempotency-key', 'cli-cross-role-med-preview-1',
      ], {
        caseId: doctorItem.caseId,
        category: 'medication',
        chargeItemId: medicationBilling.chargeItemId,
        chargeVersion: medicationBilling.chargeVersion,
        simulatorRule: 'success',
      }),
      'payment.preview',
      paymentPreviewResponseSchema,
    ).data
    cliData(
      await execute(cashierToken, [
        'payment', 'confirm', '--input', '-', '--idempotency-key', 'cli-cross-role-med-payment-1',
      ], {
        chargeItemId: medicationPreview.chargeItemId,
        chargeVersion: medicationPreview.chargeVersion,
        commitToken: medicationPreview.commitToken,
        previewId: medicationPreview.previewId,
      }),
      'payment.confirm',
      paymentResponseSchema,
    )

    const pharmacistToken = await mintGrant('pharmacist', [
      'pharmacy.queue.list',
      'prescription.dispense',
      'prescription.review',
    ], 'cli-cross-role-pharmacist-grant-1')
    const pharmacyBeforeReview = cliData(
      await execute(pharmacistToken, ['pharmacy', 'queue', 'list', '--status', 'pending']),
      'pharmacy.queue.list',
      pharmacyQueueSchema,
    ).items.find(item => item.prescriptionId === prescription.id)
    if (pharmacyBeforeReview === undefined) throw new Error('Paid prescription did not enter pharmacy')
    const medicationVersions = pharmacyBeforeReview.medications.map(medication => ({
      medicationRequestId: medication.medicationRequestId,
      medicationRequestVersion: medication.medicationRequestVersion,
    }))
    const review = cliData(
      await execute(pharmacistToken, [
        'prescription', 'review', '--input', '-', '--idempotency-key', 'cli-cross-role-review-1',
      ], {
        encounterId: pharmacyBeforeReview.encounterId,
        encounterVersion: completion.encounterVersion,
        medications: medicationVersions,
        note: '合成处方审核通过。',
        prescriptionId: pharmacyBeforeReview.prescriptionId,
        prescriptionVersion: pharmacyBeforeReview.prescriptionVersion,
      }),
      'prescription.review',
      prescriptionReviewResponseSchema,
    ).data
    const pharmacyBeforeDispense = cliData(
      await execute(pharmacistToken, ['pharmacy', 'queue', 'list', '--status', 'pending']),
      'pharmacy.queue.list',
      pharmacyQueueSchema,
    ).items.find(item => item.prescriptionId === prescription.id)
    if (pharmacyBeforeDispense === undefined) throw new Error('Reviewed prescription left pharmacy')
    const medication = pharmacyBeforeDispense.medications[0]
    const lot = medication?.lots[0]
    if (medication === undefined || lot === undefined) throw new Error('No dispensable inventory lot exists')
    const dispense = cliData(
      await execute(pharmacistToken, [
        'prescription', 'dispense', '--input', '-', '--idempotency-key', 'cli-cross-role-dispense-1',
      ], {
        encounterId: pharmacyBeforeDispense.encounterId,
        encounterVersion: completion.encounterVersion,
        lotSelections: [{
          expectedVersion: lot.version,
          lotId: lot.id,
          quantity: medication.remainingQuantity,
        }],
        medications: medicationVersions,
        prescriptionId: pharmacyBeforeDispense.prescriptionId,
        prescriptionVersion: review.prescriptionVersion,
      }),
      'prescription.dispense',
      dispenseResponseSchema,
    ).data
    expect(dispense).toMatchObject({ scenarioStatus: 'completed', status: 'completed' })
  }

  it('maintains 100% problem-code parity between CLI assertCliOperationPolicy and server assertOperationGatewayPolicy across Steps 1-3', () => {
    const worldModes: readonly WorldMode[] = ['sandbox', 'live']
    const operationWorldSets: ReadonlyArray<readonly WorldMode[]> = [
      ['sandbox'],
      ['live'],
      ['sandbox', 'live'],
    ]
    const operationIdentitySets: ReadonlyArray<readonly HisOperationIdentity[]> = [
      ['human'],
      ['agent'],
      ['system'],
      ['human', 'agent'],
      ['human', 'system'],
      ['agent', 'system'],
      ['human', 'agent', 'system'],
    ]
    const authModes: readonly ('human' | 'agent')[] = ['human', 'agent']
    const grantPurposes: ReadonlyArray<AgentCapabilityGrantPurpose | undefined> = [undefined, 'assist', 'evaluation']
    const allowlistStates: readonly ('missing' | 'denied' | 'allowed')[] = ['missing', 'denied', 'allowed']

    const runCli = (input: Parameters<typeof assertCliOperationPolicy>[0]): string | null => {
      try {
        assertCliOperationPolicy(input)
        return null
      } catch (error) {
        expect(error).toBeInstanceOf(CliProblem)
        return (error as CliProblem).problem.code
      }
    }

    const runServer = (input: Parameters<typeof assertOperationGatewayPolicy>[0]): string | null => {
      try {
        assertOperationGatewayPolicy(input)
        return null
      } catch (error) {
        expect(error).toBeInstanceOf(IdentityError)
        return (error as IdentityError).code
      }
    }

    let checked = 0
    for (const worldMode of worldModes) {
      for (const worlds of operationWorldSets) {
        for (const identities of operationIdentitySets) {
          const operation = {
            id: 'parity.test.operation',
            identities,
            roles: ['outpatient-doctor'] as const,
            worlds,
          }
          for (const authMode of authModes) {
            const purposes = authMode === 'human' ? ([undefined] as const) : grantPurposes
            const allowlistedOptions = authMode === 'human' ? (['allowed'] as const) : allowlistStates
            for (const grantPurpose of purposes) {
              for (const allowlistState of allowlistedOptions) {
                const cliGrantIds = allowlistState === 'missing'
                  ? undefined
                  : allowlistState === 'allowed'
                    ? [operation.id]
                    : []
                const serverIsAllowlisted = allowlistState === 'missing'
                  ? undefined
                  : () => allowlistState === 'allowed'
                const cliCode = runCli({
                  authMode,
                  ...(authMode === 'agent' && cliGrantIds !== undefined ? { grantOperationIds: cliGrantIds } : {}),
                  ...(grantPurpose === undefined ? {} : { grantPurpose }),
                  operation,
                  worldMode,
                })
                const serverCode = runServer({
                  actorKind: authMode,
                  currentWorld: worldMode,
                  ...(grantPurpose === undefined ? {} : { grantPurpose }),
                  ...(authMode === 'agent' && serverIsAllowlisted !== undefined ? { isAllowlisted: serverIsAllowlisted } : {}),
                  operation,
                  roleCode: 'outpatient-doctor',
                })
                expect(
                  cliCode,
                  `mismatch for world=${worldMode} opWorlds=${worlds.join(',')} identities=${identities.join(',')} auth=${authMode} purpose=${String(grantPurpose)} allowlist=${allowlistState}`,
                ).toBe(serverCode)
                checked += 1
              }
            }
          }
        }
      }
    }

    // 2 worldModes * 3 opWorldSets * 7 identitySets * (1 human + 3 purposes * 3 allowlistStates) = 42 * 10 = 420 cases
    expect(checked).toBe(420)
  })
})
