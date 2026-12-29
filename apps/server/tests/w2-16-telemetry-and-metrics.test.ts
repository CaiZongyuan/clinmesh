import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import {
  LLM_RUNTIME_HEADERS,
  agentSessionDetailSchema,
} from '@clinmesh/contracts/agent-sessions'
import { doctorQueueSchema } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  NARROW_PORT_CATALOG,
  buildDeterministicIdempotencyKey,
} from '@clinmesh/contracts/narrow-ports'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createReferenceNarrowPortAdapterSuite } from '../src/adapters/index.ts'
import { createApp } from '../src/app.ts'
import {
  ALLOWLISTED_LOG_FIELDS,
  ALLOWLISTED_SPAN_ATTRIBUTE_KEYS,
  CAPABILITY_PORT_TOKENS,
  CHARGE_CAPTURE_PORT,
  CRITICAL_ALERT_STATUS_PORT,
  DIAGNOSTIC_REPORT_FEED_PORT,
  EXTERNAL_CLINICAL_WRITE_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  MEDICATION_LIST_PORT,
  OutboxDispatcher,
  PATIENT_CHANNEL_PORT,
  PATIENT_ENCOUNTER_FEED_PORT,
  PAYMENT_GATE_POLICY_PORT,
  SERVICE_REQUEST_FEED_PORT,
  STAFF_IDENTITY_PORT,
  SqliteUnitOfWork,
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_SPAN_NAMES,
  createClinMeshTelemetry,
  filterAllowlistedLogFields,
  filterAllowlistedSpanAttributes,
  instrumentCapabilityPort,
  safeTelemetryErrorCode,
  safeTelemetryErrorType,
  withInboundPipelineTelemetry,
  withInboundPipelineTelemetryAsync,
  withNarrowPortTelemetry,
  withNarrowPortTelemetryAsync,
} from '../src/kernel/index.ts'
import type { IdentityService } from '../src/modules/identity/index.ts'
import {
  createInternalExternalClinicalWriteProvider,
  createInternalPatientChannelProvider,
} from '../src/modules/outpatient/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { PROMETHEUS_CONTENT_TYPE, startMetricsServer, startServer } from '../src/server.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const SENTINEL_CHIEF_COMPLAINT = 'SENTINEL_CHIEF_COMPLAINT_CHEST_PAIN_9182'
const SENTINEL_CLINICAL_NOTE = 'SENTINEL_CLINICAL_NOTE_BODY_SENSITIVE_7741'
const SENTINEL_USER_PROMPT = 'SENTINEL_DOCTOR_PROMPT_PRIVATE_QUESTION_5520'
const SENTINEL_MODEL_OUTPUT = 'SENTINEL_MODEL_OUTPUT_CLINICAL_ADVICE_6639'
const SENTINEL_DEAD_LETTER_PAYLOAD = 'SENTINEL_RAW_HL7_DEAD_LETTER_BODY_3314'
const SENTINEL_TX_ERROR = 'SENTINEL_SQLITE_TX_ERROR_SECRET_2247'
const SENTINEL_API_SECRET = 'sk-sentinel-secret-key-998877665544'
const SENTINEL_HTTP_ERROR = 'SENTINEL_HTTP_INTERNAL_ERROR_SECRET_1102'
const SENTINEL_OUTBOX_PAYLOAD = 'SENTINEL_OUTBOX_EVENT_BODY_PRIVATE_8831'

const ALL_SENTINELS = [
  SENTINEL_CHIEF_COMPLAINT,
  SENTINEL_CLINICAL_NOTE,
  SENTINEL_USER_PROMPT,
  SENTINEL_MODEL_OUTPUT,
  SENTINEL_DEAD_LETTER_PAYLOAD,
  SENTINEL_TX_ERROR,
  SENTINEL_API_SECRET,
  SENTINEL_HTTP_ERROR,
  SENTINEL_OUTBOX_PAYLOAD,
] as const

interface CapturedLogSink {
  readonly lines: string[]
  readonly records: Array<Record<string, unknown>>
  readonly destination: { write(chunk: string): void }
}

function createLogCapture(): CapturedLogSink {
  const lines: string[] = []
  const records: Array<Record<string, unknown>> = []
  return {
    lines,
    records,
    destination: {
      write(chunk: string) {
        for (const rawLine of chunk.split('\n')) {
          const trimmed = rawLine.trim()
          if (trimmed.length === 0) continue
          lines.push(trimmed)
          records.push(JSON.parse(trimmed) as Record<string, unknown>)
        }
      },
    },
  }
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running') return detail
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for agent session ${sessionId} to become idle`)
}

describe('Preview W2-16: OpenTelemetry instrumentation, allowlist telemetry compliance, and standalone /metrics', () => {
  const directories: string[] = []
  const closeCallbacks: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      await closeCallbacks.pop()!().catch(() => undefined)
    }
    while (directories.length > 0) {
      await rm(directories.pop()!, { force: true, recursive: true })
    }
  })

  it('defaults OTLP export to disabled and strictly filters span attributes and structured log fields against centralized allowlists', async () => {
    const defaultTelemetry = createClinMeshTelemetry()
    closeCallbacks.push(() => defaultTelemetry.close())
    expect(defaultTelemetry.otlpEnabled).toBe(false)
    expect(defaultTelemetry.otlpEndpoint).toBeUndefined()

    const optInTelemetry = createClinMeshTelemetry({
      otlp: {
        enabled: true,
        endpoint: 'http://127.0.0.1:4318/v1/traces',
      },
    })
    closeCallbacks.push(() => optInTelemetry.close())
    expect(optInTelemetry.otlpEnabled).toBe(true)
    expect(optInTelemetry.otlpEndpoint).toBe('http://127.0.0.1:4318/v1/traces')

    // All allowlisted span attributes come strictly from TELEMETRY_ATTRIBUTES.
    expect([...ALLOWLISTED_SPAN_ATTRIBUTE_KEYS].toSorted()).toEqual(
      Object.values(TELEMETRY_ATTRIBUTES).toSorted(),
    )

    const SENTINEL_AGENT_TOKEN = 'cma_0123456789abcdef0123456789abcdef01234567'
    const SENTINEL_ACTIVATION_CODE = 'cmact_0123456789abcdef0123456789abcdef0123456789abcdef'

    // Non-allowlisted clinical/prompt/output/secret keys are dropped unconditionally.
    const filteredSpan = filterAllowlistedSpanAttributes({
      [TELEMETRY_ATTRIBUTES.commandOperation]: 'outpatient.document.save',
      [TELEMETRY_ATTRIBUTES.commandEffectCount]: 2,
      [TELEMETRY_ATTRIBUTES.correlationId]: `Bearer ${SENTINEL_API_SECRET}`,
      [TELEMETRY_ATTRIBUTES.commandRequestId]: SENTINEL_AGENT_TOKEN,
      [TELEMETRY_ATTRIBUTES.commandAuditId]: SENTINEL_ACTIVATION_CODE,
      'gen_ai.input.messages': SENTINEL_USER_PROMPT,
      'gen_ai.output.messages': SENTINEL_MODEL_OUTPUT,
      'gen_ai.system_instructions': 'system prompt',
      'clinmesh.clinical_note': SENTINEL_CLINICAL_NOTE,
      'clinmesh.raw_payload': SENTINEL_DEAD_LETTER_PAYLOAD,
      'exception.message': SENTINEL_TX_ERROR,
      apiKey: SENTINEL_API_SECRET,
      activationCode: SENTINEL_ACTIVATION_CODE,
    })
    expect(Object.keys(filteredSpan).every(key => ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(key))).toBe(true)
    expect(filteredSpan[TELEMETRY_ATTRIBUTES.commandOperation]).toBe('outpatient.document.save')
    expect(filteredSpan[TELEMETRY_ATTRIBUTES.commandEffectCount]).toBe(2)
    expect(filteredSpan[TELEMETRY_ATTRIBUTES.correlationId]).toBe('[REDACTED]')
    expect(filteredSpan[TELEMETRY_ATTRIBUTES.commandRequestId]).toBe('[REDACTED]')
    expect(filteredSpan[TELEMETRY_ATTRIBUTES.commandAuditId]).toBe('[REDACTED]')
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_USER_PROMPT)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_MODEL_OUTPUT)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_CLINICAL_NOTE)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_DEAD_LETTER_PAYLOAD)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_API_SECRET)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_AGENT_TOKEN)
    expect(JSON.stringify(filteredSpan)).not.toContain(SENTINEL_ACTIVATION_CODE)

    // Structured log field allowlist drops arbitrary/nested/sensitive keys & redacts ClinMesh token prefixes.
    const filteredLog = filterAllowlistedLogFields({
      event: 'command.executed',
      operation: 'outpatient.document.save',
      requestId: SENTINEL_AGENT_TOKEN,
      auditId: SENTINEL_ACTIVATION_CODE,
      activationCode: SENTINEL_ACTIVATION_CODE,
      prompt: SENTINEL_USER_PROMPT,
      modelOutput: SENTINEL_MODEL_OUTPUT,
      clinicalNote: SENTINEL_CLINICAL_NOTE,
      rawPayload: { body: SENTINEL_DEAD_LETTER_PAYLOAD },
      authorization: `Bearer ${SENTINEL_API_SECRET}`,
    })
    expect(filteredLog).toEqual({
      event: 'command.executed',
      operation: 'outpatient.document.save',
      requestId: '[REDACTED]',
      auditId: '[REDACTED]',
    })

    // Safe error extractors never leak raw error messages or hostile getters.
    const hostileError = new Error(SENTINEL_TX_ERROR)
    Object.defineProperty(hostileError, 'name', {
      get() {
        throw new Error(SENTINEL_API_SECRET)
      },
    })
    expect(safeTelemetryErrorType(hostileError)).toBe('UnknownError')
    const miniZodError = Object.assign(new Error(SENTINEL_TX_ERROR), { name: '$ZodError' })
    expect(safeTelemetryErrorType(miniZodError)).toBe('$ZodError')
    const codedError = Object.assign(new Error(SENTINEL_TX_ERROR), { code: 'SQLITE_BUSY' })
    expect(safeTelemetryErrorType(codedError)).toBe('Error')
    expect(safeTelemetryErrorCode(codedError)).toBe('SQLITE_BUSY')
    const unsafeCodeError = Object.assign(new Error(SENTINEL_TX_ERROR), { code: `bad ${SENTINEL_API_SECRET}` })
    expect(safeTelemetryErrorCode(unsafeCodeError)).toBeUndefined()

    // 独立埋点 helper 在 telemetry 缺省时零开销透传调用。
    expect(withNarrowPortTelemetry(undefined, {
      portKey: 'medication-list',
      provider: 'unconnected',
      operation: 'queryMedications',
    }, (recordMeta) => {
      recordMeta({ status: 'unconnected' })
      return 'noop-sync'
    })).toBe('noop-sync')
    await expect(withNarrowPortTelemetryAsync(undefined, {
      portKey: 'medication-list',
      provider: 'external-adapter',
      operation: 'queryMedications',
    }, async (recordMeta) => {
      recordMeta({ status: 'ready', resultCount: 0 })
      return 'noop-async'
    })).resolves.toBe('noop-async')
    expect(withInboundPipelineTelemetry(undefined, {
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-hospital-a',
      stage: 'heartbeat',
    }, (recordMeta) => {
      recordMeta({ outcome: 'ok' })
      return 'inbound-noop-sync'
    })).toBe('inbound-noop-sync')
    await expect(withInboundPipelineTelemetryAsync(undefined, {
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-hospital-a',
      stage: 'backfill',
    }, async (recordMeta) => {
      recordMeta({ outcome: 'ok', itemCount: 3 })
      return 'inbound-noop-async'
    })).resolves.toBe('inbound-noop-async')
  })

  it('emits 100% allowlisted span attributes and Pino log fields with zero sensitive leakage across HTTP, CommandExecutor, SqliteUnitOfWork, narrow port, inbound pipeline, and agent-runtime', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w2-16-telemetry-'))
    directories.push(directory)
    const spanExporter = new InMemorySpanExporter()
    const logCapture = createLogCapture()
    const telemetry = createClinMeshTelemetry({
      serviceName: 'clinmesh-telemetry-audit',
      worldMode: 'sandbox',
      logLevel: 'debug',
      logDestination: logCapture.destination,
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    })
    closeCallbacks.push(() => telemetry.close())

    let mockTurnCount = 0
    const password = `Synthetic-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      telemetry,
      mockResponder: (ctx) => {
        mockTurnCount += 1
        const hasToolResult = ctx.messages.some(message => message.role === 'toolResult')
        if (!hasToolResult && mockTurnCount === 1) {
          return fauxAssistantMessage([
            fauxToolCall('macro_clinical_briefing', {}),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([
          fauxText(`临床助手建议：${SENTINEL_MODEL_OUTPUT}`),
        ])
      },
    })
    closeCallbacks.push(() => runtime.close())

    const signIn = async (email: string): Promise<string> => {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    }

    const registrarCookie = await signIn('registrar@demo.clinmesh.local')
    const triageCookie = await signIn('triage@demo.clinmesh.local')
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')

    const registrarCtx = (await runtime.identity.resolveSessionContext(new Headers({ cookie: registrarCookie }))).actor
    const triageCtx = (await runtime.identity.resolveSessionContext(new Headers({ cookie: triageCookie }))).actor
    const doctorCtx = (await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const catalog = runtime.workflow.registrationCatalog(registrarCtx)

    // 1. Real HTTP + CommandExecutor path with sentinel clinical text
    const patient = runtime.workflow.createPatient({
      context: registrarCtx,
      expectedVersions: {},
      idempotencyKey: 'w2-16-create-patient',
      patient: {
        birthDate: '1975-03-10',
        gender: 'female',
        identifier: 'TELEMETRY-PAT-001',
        name: '遥测合规患者',
      },
    }).data.patient

    const registered = runtime.workflow.register({
      context: registrarCtx,
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId ?? '1' },
      idempotencyKey: 'w2-16-register',
      registration: {
        departmentId: catalog.departments[0]!.id,
        locationId: catalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
      },
    }).data

    const triaged = runtime.workflow.recordTriage({
      context: triageCtx,
      encounterId: registered.encounterId,
      expectedVersions: {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      },
      idempotencyKey: 'w2-16-triage',
      triage: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 88, systolicMmHg: 146 },
        chiefComplaint: SENTINEL_CHIEF_COMPLAINT,
        oxygenSaturationPct: 98,
        pulseBpm: 84,
        respirationBpm: 18,
        temperatureC: 36.8,
      },
    }).data

    const firstVisit = runtime.outpatient.startFirstVisit({
      context: doctorCtx,
      encounterId: registered.encounterId,
      expectedVersions: {
        [`Encounter/${registered.encounterId}`]: triaged.encounterVersion,
        [`Task/${triaged.doctorTaskId}`]: '1',
      },
      idempotencyKey: 'w2-16-start-visit',
    }).data

    const queueRes = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20&view=active', {
      headers: { cookie: doctorCookie },
    })
    expect(queueRes.status).toBe(200)
    const caseId = doctorQueueSchema.parse(await queueRes.json()).items
      .find(item => item.encounterId === registered.encounterId)?.caseId
    expect(caseId).toBeDefined()

    // Save clinical document draft via real HTTP containing sentinel clinical note text
    const draftRes = await runtime.app.request(
      `/api/his/v1/encounters/${encodeURIComponent(registered.encounterId)}/clinical-document/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': 'w2-16-doc-draft-http',
          origin: ORIGIN,
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${registered.encounterId}`]: firstVisit.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            document: {
              chiefComplaint: SENTINEL_CHIEF_COMPLAINT,
              historyOfPresentIllness: SENTINEL_CLINICAL_NOTE,
              physicalExamination: '双肺呼吸音清。',
              assessment: '待查。',
              disposition: '门诊随访。',
              followUp: '两周后门诊复诊。',
            },
          },
        }),
      },
    )
    expect(draftRes.status).toBe(200)

    // 2. Real SqliteUnitOfWork outer + nested savepoint + rolled-back error transaction
    const uow = new SqliteUnitOfWork({
      database: runtime.database,
      telemetry,
    })
    uow.runInTransaction(() => {
      uow.runInTransaction(() => 42)
      return 'ok'
    })
    expect(() => uow.runInTransaction(() => {
      const busyError = Object.assign(new Error(SENTINEL_TX_ERROR), { code: 'SQLITE_BUSY' })
      throw busyError
    })).toThrow(SENTINEL_TX_ERROR)

    // 2b. Real OutboxDispatcher span with sensitive payload in event JSON
    runtime.commands.execute(
      {
        context: doctorCtx,
        dataSchema: z.object({ queued: z.boolean() }),
        expectedVersions: {},
        idempotencyKey: 'w2-16-outbox-enqueue-check',
        input: { kind: 'w2-16-telemetry-outbox-check' },
        operation: 'telemetry.test.outbox-enqueue',
      },
      (tx) => {
        tx.enqueue({
          dedupKey: 'w2-16-outbox-dedup-001',
          kind: 'w2-16-telemetry-outbox-check',
          payload: { note: SENTINEL_OUTBOX_PAYLOAD },
        })
        return { data: { queued: true }, effects: [] }
      },
    )
    const outboxDispatcher = new OutboxDispatcher(runtime.database, {
      handlers: {
        'w2-16-telemetry-outbox-check': async () => ({ status: 'completed' }),
      },
      leaseDurationMs: 30_000,
      leaseOwner: 'w2-16-telemetry-worker',
      telemetry,
    })
    const dispatchedOutbox = await outboxDispatcher.dispatchOnce({
      kinds: ['w2-16-telemetry-outbox-check'],
    })
    expect(dispatchedOutbox?.status).toBe('completed')

    // 3. Real narrow port (`external-evidence-source`) via clinical fact ledger HTTP route
    const ledgerRes = await runtime.app.request(
      `/api/his/v1/outpatient/cases/${encodeURIComponent(caseId!)}/clinical-fact-ledger`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerRes.status).toBe(200)

    // 3b. 通过独立异步窄端口 helper 验证可复用异步埋点链路
    await withNarrowPortTelemetryAsync(
      telemetry,
      {
        portKey: 'medication-list',
        provider: 'external-adapter',
        accessLevel: 'L1-readonly',
        operation: 'queryPatientMedications',
      },
      async (recordMeta) => {
        recordMeta({ status: 'unconnected', resultCount: 0 })
        return { status: 'unconnected' as const }
      },
    )

    // 4. Kernel inbound reliability pipeline instrumentation (dead-letter enqueue with hash only + error path)
    withInboundPipelineTelemetry(
      telemetry,
      {
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-hospital-a',
        stage: 'dead_letter_enqueue',
        messageId: 'msg-ref-001',
        sequence: 12,
        deadLetterId: 'dlq-ref-001',
        payloadSha256: 'a'.repeat(64),
        failureKind: 'schema-invalid',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
      },
      (recordMeta) => {
        recordMeta({ outcome: 'dead-lettered', itemCount: 1 })
      },
    )
    await withInboundPipelineTelemetryAsync(
      telemetry,
      {
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-hospital-a',
        stage: 'backfill',
        sequence: 13,
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
      },
      async (recordMeta) => {
        recordMeta({ outcome: 'ok', itemCount: 2 })
      },
    )
    expect(() => telemetry.runInboundPipelineSpan(
      {
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-hospital-a',
        stage: 'ingest',
        messageId: 'msg-ref-002',
        payloadSha256: 'b'.repeat(64),
      },
      () => {
        throw new Error(`parse failed: ${SENTINEL_DEAD_LETTER_PAYLOAD}`)
      },
    )).toThrow(SENTINEL_DEAD_LETTER_PAYLOAD)

    // 5. Real agent-runtime execution (Clinician Assistant session + HIS tool call + metered inference)
    const createSessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        caseId,
        encounterId: registered.encounterId,
        title: '遥测合规验证会话',
      }),
    })
    expect(createSessionRes.status).toBe(201)
    const createdSession = agentSessionDetailSchema.parse(await createSessionRes.json())

    const sendMsgRes = await runtime.app.request(
      `/api/agents/sessions/${encodeURIComponent(createdSession.session.sessionId)}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: ORIGIN,
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.apiKey]: SENTINEL_API_SECRET,
        },
        body: JSON.stringify({
          content: `请核查病例并回答：${SENTINEL_USER_PROMPT}`,
        }),
      },
    )
    expect(sendMsgRes.status).toBe(202)
    const finalSession = await waitForSessionIdle(runtime, doctorCookie, createdSession.session.sessionId)
    expect(finalSession.messages.some(msg => (
      msg.role === 'assistant'
      && msg.blocks.some(block => block.type === 'text' && block.text.includes(SENTINEL_MODEL_OUTPUT))
    ))).toBe(true)

    // 6. Unexpected HTTP 500 error boundary with sentinel error text
    const failingApp = createApp({
      telemetry,
      identity: {
        resolveSessionContext() {
          throw new Error(SENTINEL_HTTP_ERROR)
        },
      } as unknown as IdentityService,
    })
    const errRes = await failingApp.request('/api/auth/context')
    expect(errRes.status).toBe(500)

    await telemetry.forceFlush()

    const spans = spanExporter.getFinishedSpans()
    const spanNames = new Set(spans.map(span => span.name))

    // Assert every required boundary emitted real OTel spans
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.httpRequest)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.commandExecute)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.sqliteTransaction)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.outboxDispatch)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.narrowPortCall)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.inboundPipeline)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.agentInvoke)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.agentInference)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.agentTool)).toBe(true)

    // Verify specific semantic attributes on narrow port, inbound pipeline, and GenAI spans
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.narrowPortCall
      && span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'external-evidence-source'
      && span.attributes[TELEMETRY_ATTRIBUTES.portStatus] === 'ready'
    ))).toBe(true)
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.narrowPortCall
      && span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'medication-list'
      && span.attributes[TELEMETRY_ATTRIBUTES.portStatus] === 'unconnected'
    ))).toBe(true)
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.inboundPipeline
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'dead_letter_enqueue'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundDeadLetterId] === 'dlq-ref-001'
    ))).toBe(true)
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.inboundPipeline
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'backfill'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundItemCount] === 2
    ))).toBe(true)
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.httpRequest
      && span.attributes[TELEMETRY_ATTRIBUTES.httpRoute] === '/api/auth/context'
      && span.attributes[TELEMETRY_ATTRIBUTES.httpStatusCode] === 500
      && span.attributes[TELEMETRY_ATTRIBUTES.errorType] === 'Error'
    ))).toBe(true)
    // HTTP 路由属性必须为模板化低基数路径，不得包含具体实体编号。
    const httpSpans = spans.filter(span => span.name === TELEMETRY_SPAN_NAMES.httpRequest)
    for (const httpSpan of httpSpans) {
      const route = String(httpSpan.attributes[TELEMETRY_ATTRIBUTES.httpRoute] ?? '')
      expect(route).not.toContain(registered.encounterId)
      expect(route).not.toContain(caseId!)
      expect(route).not.toContain(createdSession.session.sessionId)
    }
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.agentInference
      && span.attributes[TELEMETRY_ATTRIBUTES.genAiOperationName] === 'chat'
      && typeof span.attributes[TELEMETRY_ATTRIBUTES.agentModelUsageAttemptId] === 'string'
    ))).toBe(true)
    expect(spans.some(span => (
      span.name === TELEMETRY_SPAN_NAMES.agentTool
      && span.attributes[TELEMETRY_ATTRIBUTES.genAiOperationName] === 'execute_tool'
      && span.attributes[TELEMETRY_ATTRIBUTES.agentHisOperationId] === 'doctor.case.get'
    ))).toBe(true)

    // 100% allowlist assertion on ALL spans: zero non-allowlisted keys, zero exception events, zero sensitive strings!
    for (const span of spans) {
      const attributeKeys = Object.keys(span.attributes)
      for (const key of attributeKeys) {
        expect(
          ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(key),
          `Span "${span.name}" emitted non-allowlisted attribute "${key}"`,
        ).toBe(true)
      }
      expect(span.events, `Span "${span.name}" must not attach raw exception events`).toEqual([])
      expect(span.status.message, `Span "${span.name}" must not attach raw status message`).toBeUndefined()
      const serialized = JSON.stringify({
        name: span.name,
        attributes: span.attributes,
        status: span.status,
      })
      for (const sentinel of ALL_SENTINELS) {
        expect(serialized, `Span "${span.name}" leaked sensitive content "${sentinel}"`).not.toContain(sentinel)
      }
    }

    // 100% allowlist assertion on ALL Pino structured logs + trace correlation!
    expect(logCapture.records.length).toBeGreaterThan(0)
    expect(logCapture.records.some(rec => typeof rec.trace_id === 'string' && typeof rec.span_id === 'string')).toBe(true)
    for (let index = 0; index < logCapture.records.length; index += 1) {
      const record = logCapture.records[index]!
      for (const key of Object.keys(record)) {
        expect(
          ALLOWLISTED_LOG_FIELDS.has(key),
          `Pino log record #${index} emitted non-allowlisted field "${key}"`,
        ).toBe(true)
      }
      const rawLine = logCapture.lines[index]!
      for (const sentinel of ALL_SENTINELS) {
        expect(rawLine, `Pino log record #${index} leaked sensitive content "${sentinel}"`).not.toContain(sentinel)
      }
    }

    // Verify Prometheus metrics output also contains zero sensitive content and records observed boundaries
    const promText = telemetry.metrics.renderPrometheus()
    expect(promText).toContain('clinmesh_http_requests_total')
    expect(promText).toContain('clinmesh_command_executions_total')
    expect(promText).toContain('clinmesh_sqlite_transactions_total')
    expect(promText).toContain('clinmesh_sqlite_busy_total 1')
    expect(promText).toContain('clinmesh_narrow_port_calls_total')
    expect(promText).toContain('clinmesh_inbound_events_total')
    expect(promText).toContain('clinmesh_agent_invocations_total')
    expect(promText).toContain('clinmesh_agent_tool_calls_total')
    for (const sentinel of ALL_SENTINELS) {
      expect(promText).not.toContain(sentinel)
    }
  }, 30_000)

  it('returns deterministic 404 for /metrics on the main business HTTP port (even with webRoot SPA fallback) and serves 200 Prometheus text ONLY on the standalone metrics listener', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w2-16-metrics-listener-'))
    directories.push(directory)
    const webRoot = join(directory, 'web')
    await mkdir(webRoot, { recursive: true })
    await writeFile(join(webRoot, 'index.html'), '<main>ClinMesh Web SPA</main>', 'utf8')

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://127.0.0.1',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: `Synthetic-${randomUUID()}-Aa1!`,
      migrationMode: 'apply',
      trustedOrigins: ['http://127.0.0.1'],
      webRoot,
    })
    closeCallbacks.push(() => runtime.close())

    const mainServer = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })
    // Omit `hostname` intentionally to verify loopback `127.0.0.1` default binding.
    const metricsServer = startMetricsServer({
      port: 0,
      telemetry: runtime.telemetry,
    })

    closeCallbacks.push(() => new Promise<void>((resolve, reject) => {
      metricsServer.close(err => (err === undefined ? resolve() : reject(err)))
    }))
    closeCallbacks.push(() => new Promise<void>((resolve, reject) => {
      mainServer.close(err => (err === undefined ? resolve() : reject(err)))
    }))

    await Promise.all([
      once(mainServer, 'listening'),
      once(metricsServer, 'listening'),
    ])

    const mainAddress = mainServer.address() as AddressInfo
    const metricsAddress = metricsServer.address() as AddressInfo
    expect(metricsAddress.address).toBe('127.0.0.1')
    expect(metricsAddress.port).not.toBe(mainAddress.port)

    // 1. Main business HTTP server: /api/health -> 200, SPA route -> 200, /metrics & /metrics/* -> deterministic 404!
    const healthRes = await fetch(`http://127.0.0.1:${mainAddress.port}/api/health`)
    expect(healthRes.status).toBe(200)

    const spaRes = await fetch(`http://127.0.0.1:${mainAddress.port}/registration`)
    expect(spaRes.status).toBe(200)
    expect(await spaRes.text()).toContain('ClinMesh Web SPA')

    const mainMetricsRes = await fetch(`http://127.0.0.1:${mainAddress.port}/metrics`)
    expect(mainMetricsRes.status).toBe(404)

    const mainMetricsSubRes = await fetch(`http://127.0.0.1:${mainAddress.port}/metrics/prometheus`)
    expect(mainMetricsSubRes.status).toBe(404)

    // 2. Standalone metrics listener: GET /metrics -> 200 Prometheus text, POST /metrics -> 405, /api/health -> 404!
    const metricsRes = await fetch(`http://127.0.0.1:${metricsAddress.port}/metrics`)
    expect(metricsRes.status).toBe(200)
    expect(metricsRes.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE)
    expect(metricsRes.headers.get('cache-control')).toBe('no-store')
    const metricsBody = await metricsRes.text()
    expect(metricsBody).toContain('# HELP clinmesh_http_requests_total')
    expect(metricsBody).toContain('# TYPE clinmesh_http_requests_total counter')
    expect(metricsBody).toContain('clinmesh_http_requests_total{method="GET",route="/api/health",status_class="2xx"} 1')
    expect(metricsBody).toContain('# TYPE clinmesh_sqlite_wal_bytes gauge')
    expect(metricsBody).toContain('# TYPE clinmesh_outbox_backlog_count gauge')
    expect(metricsBody).toContain('# TYPE clinmesh_process_uptime_seconds gauge')

    const metricsPostRes = await fetch(`http://127.0.0.1:${metricsAddress.port}/metrics`, {
      method: 'POST',
    })
    expect(metricsPostRes.status).toBe(405)
    expect(metricsPostRes.headers.get('allow')).toBe('GET')

    const metricsOtherRes = await fetch(`http://127.0.0.1:${metricsAddress.port}/api/health`)
    expect(metricsOtherRes.status).toBe(404)
  }, 20_000)

  it('instruments all 11 narrow capability ports uniformly across built-in internal providers and W2-10 reference external adapters with strict allowlist and zero sensitive leakage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w2-16-11-narrow-ports-'))
    directories.push(directory)

    const SENTINEL_PORT_PATIENT_NAME = 'SENTINEL_NARROW_PORT_PATIENT_NAME_4410'
    const SENTINEL_PORT_CLINICAL_BODY = 'SENTINEL_NARROW_PORT_CLINICAL_BODY_8821'
    const SENTINEL_PORT_CALLBACK_SECRET = 'SENTINEL_NARROW_PORT_CALLBACK_SECRET_7732'
    const PORT_SENTINELS = [
      ...ALL_SENTINELS,
      SENTINEL_PORT_PATIENT_NAME,
      SENTINEL_PORT_CLINICAL_BODY,
      SENTINEL_PORT_CALLBACK_SECRET,
    ] as const

    const spanExporter = new InMemorySpanExporter()
    const logCapture = createLogCapture()
    const telemetry = createClinMeshTelemetry({
      serviceName: 'clinmesh-narrow-ports-telemetry',
      worldMode: 'sandbox',
      logLevel: 'debug',
      logDestination: logCapture.destination,
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    })
    closeCallbacks.push(() => telemetry.close())

    const password = `Synthetic-${randomUUID()}-Aa1!`

    // 1. 全量内置提供方（通过 ModuleHost.boot 统一在 PortRegistry 注册边界自动包裹 11 类窄端口）
    const internalRuntime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'internal.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      telemetry,
    })
    closeCallbacks.push(() => internalRuntime.close())

    spanExporter.reset()
    await internalRuntime.moduleHost.ports.resolve(STAFF_IDENTITY_PORT).resolveStaffIdentity({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      email: 'doctor@demo.clinmesh.local',
    })
    await internalRuntime.moduleHost.ports.resolve(PATIENT_ENCOUNTER_FEED_PORT).handshake({
      sourceSystem: 'clinmesh-internal',
    })
    await internalRuntime.moduleHost.ports.resolve(SERVICE_REQUEST_FEED_PORT).handshake({
      sourceSystem: 'clinmesh-internal',
    })
    await internalRuntime.moduleHost.ports.resolve(DIAGNOSTIC_REPORT_FEED_PORT).handshake({
      sourceSystem: 'clinmesh-internal',
    })
    await internalRuntime.moduleHost.ports.resolve(CRITICAL_ALERT_STATUS_PORT).queryCurrentStatus({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    })
    await internalRuntime.moduleHost.ports.resolve(MEDICATION_LIST_PORT).queryActiveMedications({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-telemetry-internal',
    })
    await internalRuntime.moduleHost.ports.resolve(PAYMENT_GATE_POLICY_PORT).evaluatePaymentGate({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-telemetry-internal',
    })
    await internalRuntime.moduleHost.ports.resolve(CHARGE_CAPTURE_PORT).submitCharge({
      idempotencyKey: buildDeterministicIdempotencyKey(['w2-16-internal', 'charge', '1']),
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-telemetry-internal',
      encounterId: 'enc-internal-1',
      action: 'charge',
      items: [
        {
          sourceItemId: 'item-1',
          itemCode: 'CBC',
          itemName: SENTINEL_PORT_CLINICAL_BODY,
          quantity: 1,
          unitPriceFen: 1500,
          amountFen: 1500,
        },
      ],
      occurredAt: '2026-12-08T10:00:00Z',
    })
    await internalRuntime.moduleHost.ports.resolve(EXTERNAL_CLINICAL_WRITE_PORT).getCapabilities()
    const evidenceBeforeCount = spanExporter.getFinishedSpans().filter(span => (
      span.name === TELEMETRY_SPAN_NAMES.narrowPortCall
      && span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'external-evidence-source'
    )).length
    internalRuntime.moduleHost.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).queryPatientEvidence({
      context: { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-internal-1', patientId: 'patient-telemetry-internal' },
    })
    await internalRuntime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).sendNotification({
      notificationId: 'notif-internal-1',
      idempotencyKey: buildDeterministicIdempotencyKey(['w2-16-internal', 'notif', '1']),
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-telemetry-internal',
      channel: 'internal-inbox',
      templateCode: 'followup-reminder',
      title: SENTINEL_PORT_PATIENT_NAME,
      bodySummary: SENTINEL_PORT_CLINICAL_BODY,
    })

    // 显式验证默认 fail-closed 出站端口（external-clinical-write / patient-channel）的内置提供方实现同样可被统一包裹
    const internalWriteWrapped = instrumentCapabilityPort(
      'external-clinical-write',
      createInternalExternalClinicalWriteProvider(),
      telemetry,
    )
    await internalWriteWrapped.getCapabilities()
    const internalChannelWrapped = instrumentCapabilityPort(
      'patient-channel',
      createInternalPatientChannelProvider(),
      telemetry,
    )
    await internalChannelWrapped.sendNotification({
      notificationId: 'notif-internal-2',
      idempotencyKey: buildDeterministicIdempotencyKey(['w2-16-internal', 'notif', '2']),
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'patient-telemetry-internal',
      channel: 'internal-inbox',
      templateCode: 'followup-reminder',
      title: SENTINEL_PORT_PATIENT_NAME,
      bodySummary: SENTINEL_PORT_CLINICAL_BODY,
    })

    await telemetry.forceFlush()
    const internalNarrowSpans = spanExporter.getFinishedSpans().filter(span => (
      span.name === TELEMETRY_SPAN_NAMES.narrowPortCall
    ))
    // external-evidence-source 仅产生 1 条 span（杜绝模块层与内核层重复包裹）。
    const internalEvidenceSpans = internalNarrowSpans.filter(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'external-evidence-source'
    ))
    expect(internalEvidenceSpans.length - evidenceBeforeCount).toBe(1)

    for (const portKey of CAPABILITY_PORT_KEYS) {
      const matching = internalNarrowSpans.filter(span => (
        span.attributes[TELEMETRY_ATTRIBUTES.portKey] === portKey
      ))
      expect(matching.length, `Internal/default provider for narrow port "${portKey}" must emit at least one span`).toBeGreaterThanOrEqual(1)
      expect(
        matching.some(span => span.attributes[TELEMETRY_ATTRIBUTES.portProvider] === 'internal'),
        `Narrow port "${portKey}" must have an instrumented internal provider span`,
      ).toBe(true)
      if (portKey === 'external-clinical-write' || portKey === 'patient-channel') {
        expect(
          matching.some(span => span.attributes[TELEMETRY_ATTRIBUTES.portProvider] === 'unconnected'),
          `Default fail-closed outbound narrow port "${portKey}" must also emit an unconnected span`,
        ).toBe(true)
      }
      expect(matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portReliability]).toBe(NARROW_PORT_CATALOG[portKey].reliabilityCategory)
      expect(typeof matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portDurationMs]).toBe('number')
      // 11/11 窄端口经 PortRegistry 统一包裹后均必须透传 clinmesh.port.access_level（含 external-evidence-source）。
      expect(
        typeof matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel],
        `Narrow port "${portKey}" must carry clinmesh.port.access_level from PortRegistry capabilityBindings`,
      ).toBe('string')
      expect(String(matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel]).length).toBeGreaterThan(0)
    }

    // 2. W2-10 全部 11 类外部参考适配器（通过 slice assembly externalAdapters 注入）
    const suite = createReferenceNarrowPortAdapterSuite({
      now: () => new Date('2026-12-08T10:00:00Z'),
    })
    suite.staffIdentity.upsertStaff({
      actorId: 'actor-ext-1',
      practitionerId: 'prac-ext-1',
      displayName: SENTINEL_PORT_PATIENT_NAME,
      active: true,
      externalStaffId: 'EMP-9001',
      sourceSystem: 'hospital-iam',
      roles: [],
    })
    suite.patientEncounterFeed.emitEvent({
      sourceId: 'ENC-EXT-1',
      payload: {
        eventType: 'encounter-admitted',
        sourceSystem: 'empi-his',
        externalPatientId: 'EXT-PAT-1',
        externalEncounterId: 'ENC-EXT-1',
        encounterClass: 'outpatient',
        encounterStatus: 'in-progress',
        patientName: SENTINEL_PORT_PATIENT_NAME,
      },
    })
    suite.serviceRequestFeed.emitEvent({
      sourceId: 'ORD-EXT-1',
      payload: {
        sourceSystem: 'his-orders',
        placerOrderNo: 'ORD-EXT-1',
        externalPatientId: 'EXT-PAT-1',
        category: 'laboratory',
        status: 'active',
        serviceCode: 'CBC',
        serviceDisplay: SENTINEL_PORT_CLINICAL_BODY,
        authoredOn: '2026-12-08T10:00:00Z',
      },
    })
    suite.diagnosticReportFeed.emitReportRevision({
      action: 'create',
      sourceRevision: 'rev-1',
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'RPT-EXT-1',
        externalPatientId: 'EXT-PAT-1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:00:00Z',
        conclusionText: SENTINEL_PORT_CLINICAL_BODY,
        observations: [],
      },
    })
    suite.criticalAlertStatus.emitStatusUpdate({
      sourceSystem: 'lis-alerts',
      alertId: 'ALERT-EXT-1',
      patientId: 'EXT-PAT-1',
      diagnosticReportId: 'RPT-EXT-1',
      diagnosticReportVersion: 1,
      state: 'raised',
      stateSequence: 1,
      severity: 'critical',
      summaryZh: SENTINEL_PORT_CLINICAL_BODY,
      readOnly: true,
    })
    suite.medicationList.setPatientMedications('EXT-PAT-1', [
      {
        medicationOrderId: 'rx-ext-1',
        sourceSystem: 'his-rx',
        sourceOrigin: 'external-his',
        medicationCode: 'ASP-100',
        medicationDisplay: SENTINEL_PORT_CLINICAL_BODY,
        status: 'active',
      },
    ])
    suite.paymentGatePolicy.setRequestDecision('req-ext-1', {
      policy: 'required',
      gateDecision: 'pass',
      paymentStatus: 'paid',
      requiresLocalPayment: true,
      reasonZh: SENTINEL_PORT_CLINICAL_BODY,
    })
    suite.chargeCapture.setEmissionEnabled(true)

    const externalRuntime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'external.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      telemetry,
      dataGovernance: { syncOnBoot: false },
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence'],
        externalAdapters: suite.bindings,
        capabilityBindings: {
          'medication-list': {
            provider: 'external-adapter',
            accessLevel: 'L1-readonly',
            sourceLabelZh: '医院药房接口',
          },
          'external-evidence-source': {
            provider: 'external-adapter',
            accessLevel: 'L1-readonly',
            sourceLabelZh: '医院外部辅检源',
          },
          'external-clinical-write': {
            provider: 'external-adapter',
            accessLevel: 'L3-controlled-write',
            sourceLabelZh: '医院签批回写通道',
          },
        },
      },
    })
    closeCallbacks.push(() => externalRuntime.close())

    spanExporter.reset()
    await externalRuntime.resolvePort(STAFF_IDENTITY_PORT).resolveStaffIdentity({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      externalStaffId: 'EMP-9001',
    })
    await externalRuntime.resolvePort(PATIENT_ENCOUNTER_FEED_PORT).pullEvents({
      sourceSystem: 'empi-his',
    })
    await externalRuntime.resolvePort(SERVICE_REQUEST_FEED_PORT).fetchById({
      sourceSystem: 'his-orders',
      sourceId: 'ORD-EXT-1',
    })
    await externalRuntime.resolvePort(DIAGNOSTIC_REPORT_FEED_PORT).fetchById({
      sourceSystem: 'lis-main',
      sourceId: 'RPT-EXT-1',
    })
    await externalRuntime.resolvePort(CRITICAL_ALERT_STATUS_PORT).pollStatusUpdates({
      sourceSystem: 'lis-alerts',
    })
    await externalRuntime.resolvePort(MEDICATION_LIST_PORT).queryActiveMedications({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'EXT-PAT-1',
    })
    await externalRuntime.resolvePort(PAYMENT_GATE_POLICY_PORT).evaluatePaymentGate({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'EXT-PAT-1',
      requestId: 'req-ext-1',
    })
    const chargeKey = buildDeterministicIdempotencyKey(['w2-16-ext', 'charge', '1'])
    await externalRuntime.resolvePort(CHARGE_CAPTURE_PORT).submitCharge({
      idempotencyKey: chargeKey,
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      patientId: 'EXT-PAT-1',
      encounterId: 'ENC-EXT-1',
      action: 'charge',
      items: [
        {
          sourceItemId: 'item-ext-1',
          itemCode: 'CBC',
          itemName: SENTINEL_PORT_CLINICAL_BODY,
          quantity: 1,
          unitPriceFen: 2500,
          amountFen: 2500,
        },
      ],
      occurredAt: '2026-12-08T10:00:00Z',
    })
    await externalRuntime.resolvePort(CHARGE_CAPTURE_PORT).lookupReceipt({ idempotencyKey: chargeKey })
    await externalRuntime.resolvePort(EXTERNAL_CLINICAL_WRITE_PORT).getCapabilities()
    externalRuntime.resolvePort(EXTERNAL_EVIDENCE_SOURCE_PORT).queryPatientEvidence({
      context: { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-ext-1', patientId: 'EXT-PAT-1' },
    })
    const verifyRes = await externalRuntime.resolvePort(PATIENT_CHANNEL_PORT).verifyInboundCallbackSignature({
      sourceSystem: 'hospital-wechat',
      rawBody: JSON.stringify({ secret: SENTINEL_PORT_CALLBACK_SECRET }),
      signatureHeader: SENTINEL_PORT_CALLBACK_SECRET,
      timestampHeader: '2026-12-08T10:00:00Z',
      keyId: 'key-1',
    })
    externalRuntime.resolvePort(PATIENT_CHANNEL_PORT).parseVerifiedCallback({
      sourceSystem: 'hospital-wechat',
      rawBody: JSON.stringify({ secret: SENTINEL_PORT_CALLBACK_SECRET }),
      verification: verifyRes,
    })

    await telemetry.forceFlush()
    const externalNarrowSpans = spanExporter.getFinishedSpans().filter(span => (
      span.name === TELEMETRY_SPAN_NAMES.narrowPortCall
    ))

    for (const portKey of CAPABILITY_PORT_KEYS) {
      const matching = externalNarrowSpans.filter(span => (
        span.attributes[TELEMETRY_ATTRIBUTES.portKey] === portKey
      ))
      expect(matching.length, `External reference adapter for narrow port "${portKey}" must emit at least one span`).toBeGreaterThanOrEqual(1)
      expect(matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portProvider]).toBe('external-adapter')
      expect(matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portReliability]).toBe(NARROW_PORT_CATALOG[portKey].reliabilityCategory)
      expect(typeof matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portStatus]).toBe('string')
      expect(typeof matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portDurationMs]).toBe('number')
      expect(
        typeof matching[0]!.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel],
        `External narrow port "${portKey}" must carry clinmesh.port.access_level`,
      ).toBe('string')
    }
    // 校验 capabilityBindings 中的 accessLevel 自动透传到 span 属性（含 external-evidence-source）。
    expect(externalNarrowSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'medication-list'
      && span.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel] === 'L1-readonly'
      && span.attributes[TELEMETRY_ATTRIBUTES.portResultCount] === 1
    ))).toBe(true)
    expect(externalNarrowSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'external-evidence-source'
      && span.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel] === 'L1-readonly'
    ))).toBe(true)
    expect(externalNarrowSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.portKey] === 'external-clinical-write'
      && span.attributes[TELEMETRY_ATTRIBUTES.portAccessLevel] === 'L3-controlled-write'
    ))).toBe(true)

    // 校验全部 span 100% 白名单、零异常事件、零敏感正文泄漏。
    const allCapturedSpans = [...internalNarrowSpans, ...externalNarrowSpans]
    for (const span of allCapturedSpans) {
      for (const key of Object.keys(span.attributes)) {
        expect(
          ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(key),
          `Narrow port span "${span.name}" emitted non-allowlisted attribute "${key}"`,
        ).toBe(true)
      }
      expect(span.events).toEqual([])
      expect(span.status.message).toBeUndefined()
      const serialized = JSON.stringify({ name: span.name, attributes: span.attributes, status: span.status })
      for (const sentinel of PORT_SENTINELS) {
        expect(serialized).not.toContain(sentinel)
      }
    }

    // 校验全部 Pino 日志 100% 白名单且零敏感正文泄漏。
    for (let index = 0; index < logCapture.records.length; index += 1) {
      const record = logCapture.records[index]!
      for (const key of Object.keys(record)) {
        expect(
          ALLOWLISTED_LOG_FIELDS.has(key),
          `Pino log record #${index} emitted non-allowlisted field "${key}"`,
        ).toBe(true)
      }
      const rawLine = logCapture.lines[index]!
      for (const sentinel of PORT_SENTINELS) {
        expect(rawLine).not.toContain(sentinel)
      }
    }

    // 校验 Prometheus 指标覆盖全部 11 类窄端口且零敏感正文泄漏。
    const promText = telemetry.metrics.renderPrometheus()
    for (const portKey of CAPABILITY_PORT_KEYS) {
      expect(promText).toContain(`port_key="${portKey}"`)
    }
    for (const sentinel of PORT_SENTINELS) {
      expect(promText).not.toContain(sentinel)
    }

    // 确认 CAPABILITY_PORT_TOKENS 与 CAPABILITY_PORT_KEYS 1:1 完整覆盖。
    expect(Object.keys(CAPABILITY_PORT_TOKENS).toSorted()).toEqual([...CAPABILITY_PORT_KEYS].toSorted())
  }, 30_000)

  it('wires W2-11 InboundReliabilityService events into W2-16 ClinMeshTelemetry spans, metrics, and logs with zero raw payload leakage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w2-16-w2-11-inbound-otel-'))
    directories.push(directory)

    const SENTINEL_INBOUND_PHI = 'SENTINEL_INBOUND_RAW_PATIENT_DIAGNOSIS_9928'
    const INBOUND_SENTINELS = [...ALL_SENTINELS, SENTINEL_INBOUND_PHI] as const

    const spanExporter = new InMemorySpanExporter()
    const logCapture = createLogCapture()
    const telemetry = createClinMeshTelemetry({
      serviceName: 'clinmesh-inbound-otel-test',
      worldMode: 'sandbox',
      logLevel: 'debug',
      logDestination: logCapture.destination,
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    })
    closeCallbacks.push(() => telemetry.close())

    let currentNow = new Date('2026-12-08T10:00:00.000Z')
    const password = `Synthetic-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      now: () => currentNow,
      telemetry,
      trustedOrigins: [ORIGIN],
      inboundReliability: {
        defaultHeartbeatIntervalMs: 30_000,
        heartbeatGraceMultiplier: 2,
      },
    })
    closeCallbacks.push(() => runtime.close())

    let shouldFailHandler = false
    runtime.inboundReliability.registerMessageHandler('diagnostic-report-feed', () => {
      if (shouldFailHandler) {
        throw new Error(`下游解析失败：${SENTINEL_INBOUND_PHI}`)
      }
      return { outcome: 'accepted' as const }
    })

    spanExporter.reset()
    // 1. 正常入站消息处理 -> 产出 stage=ingest, outcome=accepted span 与指标
    const accepted = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-otel',
      sourceMessageId: 'msg-otel-ok-1',
      sourceSequence: 1,
      rawPayload: JSON.stringify({
        sourceSystem: 'lis-otel',
        fillerReportNo: 'RPT-OTEL-1',
        externalPatientId: 'EXT-OTEL-P1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:00:00.000Z',
        conclusionText: SENTINEL_INBOUND_PHI,
        observations: [],
      }),
    })
    expect(accepted.outcome).toBe('accepted')

    // 2. 处理失败入死信 -> 产出 stage=dead_letter_enqueue, outcome=enqueued span 与指标
    shouldFailHandler = true
    const failedForRetry = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-otel',
      sourceMessageId: 'msg-otel-dlq-retry',
      sourceSequence: 2,
      rawPayload: JSON.stringify({
        sourceSystem: 'lis-otel',
        fillerReportNo: 'RPT-OTEL-2',
        externalPatientId: 'EXT-OTEL-P1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:00:00.000Z',
        conclusionText: `${SENTINEL_INBOUND_PHI}-retry`,
        observations: [],
      }),
    })
    expect(failedForRetry.outcome).toBe('dead-lettered')
    const retryDlId = failedForRetry.deadLetter!.deadLetterId

    // 3. 第二条失败入死信供丢弃
    const failedForDiscard = await runtime.inboundReliability.ingestRawMessage({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-otel',
      sourceMessageId: 'msg-otel-dlq-discard',
      sourceSequence: 3,
      rawPayload: JSON.stringify({
        sourceSystem: 'lis-otel',
        fillerReportNo: 'RPT-OTEL-3',
        externalPatientId: 'EXT-OTEL-P1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-12-08T10:00:00.000Z',
        conclusionText: `${SENTINEL_INBOUND_PHI}-discard`,
        observations: [],
      }),
    })
    expect(failedForDiscard.outcome).toBe('dead-lettered')
    const discardDlId = failedForDiscard.deadLetter!.deadLetterId

    // 4. 重试第一条死信成功 -> 产出 stage=dead_letter_retry, outcome=resolved span 与指标
    shouldFailHandler = false
    const adminCookie = await (async () => {
      const signInRes = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
      })
      expect(signInRes.status).toBe(200)
      return signInRes.headers.get('set-cookie')!.split(';', 1)[0]!
    })()
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    const retried = await runtime.inboundReliability.retryDeadLetter({
      context: adminSession.actor,
      deadLetterId: retryDlId,
      idempotencyKey: randomUUID(),
    })
    expect(retried.data.outcome).toBe('resolved')

    // 5. 人类管理员丢弃第二条死信 -> 产出 stage=dead_letter_discard, outcome=discarded span 与指标
    const discarded = runtime.inboundReliability.discardDeadLetter({
      context: adminSession.actor,
      deadLetterId: discardDlId,
      idempotencyKey: randomUUID(),
      resolutionNote: '已由院内 LIS 确认作废',
    })
    expect(discarded.data.deadLetter.status).toBe('discarded')

    // 6. 心跳超时 -> 产出 stage=heartbeat, outcome=interrupted span 与指标
    await runtime.inboundReliability.recordHeartbeat({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-otel',
      heartbeatAt: currentNow.toISOString(),
    })
    currentNow = new Date(currentNow.getTime() + 120_000)
    await runtime.inboundReliability.checkHeartbeatsAndBackfill({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    })

    // 7. 保留期清扫 -> 产出 stage=dead_letter_sweep span 与指标
    await runtime.inboundReliability.sweepExpiredDeadLetterPayloads()

    await telemetry.forceFlush()
    const inboundSpans = spanExporter.getFinishedSpans().filter(
      span => span.name === TELEMETRY_SPAN_NAMES.inboundPipeline,
    )
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundPortKey] === 'diagnostic-report-feed'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'ingest'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundOutcome] === 'accepted'
    ))).toBe(true)
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'dead_letter_enqueue'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundDeadLetterId] === retryDlId
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundOutcome] === 'enqueued'
    ))).toBe(true)
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'dead_letter_retry'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundDeadLetterId] === retryDlId
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundOutcome] === 'resolved'
    ))).toBe(true)
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'dead_letter_discard'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundDeadLetterId] === discardDlId
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundOutcome] === 'discarded'
    ))).toBe(true)
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'heartbeat'
      && span.attributes[TELEMETRY_ATTRIBUTES.inboundOutcome] === 'interrupted'
    ))).toBe(true)
    expect(inboundSpans.some(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.inboundStage] === 'dead_letter_sweep'
    ))).toBe(true)

    // 校验 100% 白名单与零原文泄漏（spans + logs + Prometheus 指标）
    for (const span of inboundSpans) {
      for (const key of Object.keys(span.attributes)) {
        expect(ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(key), `Non-allowlisted inbound span key: ${key}`).toBe(true)
      }
      expect(span.events).toEqual([])
      const serialized = JSON.stringify({ name: span.name, attributes: span.attributes, status: span.status })
      for (const sentinel of INBOUND_SENTINELS) {
        expect(serialized).not.toContain(sentinel)
      }
    }
    for (let index = 0; index < logCapture.records.length; index += 1) {
      for (const key of Object.keys(logCapture.records[index]!)) {
        expect(ALLOWLISTED_LOG_FIELDS.has(key), `Non-allowlisted inbound log key: ${key}`).toBe(true)
      }
      for (const sentinel of INBOUND_SENTINELS) {
        expect(logCapture.lines[index]!).not.toContain(sentinel)
      }
    }

    const promText = telemetry.metrics.renderPrometheus()
    // 1 条直入成功 + 1 条死信重试成功 = 2 条 ingest accepted
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="diagnostic-report-feed",stage="ingest",outcome="accepted"} 2')
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="diagnostic-report-feed",stage="dead_letter_enqueue",outcome="enqueued"} 2')
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="diagnostic-report-feed",stage="dead_letter_retry",outcome="resolved"} 1')
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="diagnostic-report-feed",stage="dead_letter_discard",outcome="discarded"} 1')
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="diagnostic-report-feed",stage="heartbeat",outcome="interrupted"} 1')
    expect(promText).toContain('clinmesh_inbound_events_total{port_key="all",stage="dead_letter_sweep",outcome="completed"} 1')
    for (const sentinel of INBOUND_SENTINELS) {
      expect(promText).not.toContain(sentinel)
    }
  }, 30_000)

  it('pseudonymizes raw external hospital order numbers and patient-identifiable message IDs before OTel span attributes, Pino logs, and allowlist sanitizers', async () => {
    const rawOrderNumber = 'ORD-CARDIO-20261209-884210'
    const rawPatientMsgId = 'LIS-PATIENT-110101198506150031-RPT-550912'

    const spanExporter = new InMemorySpanExporter()
    const logCapture = createLogCapture()
    const telemetry = createClinMeshTelemetry({
      serviceName: 'clinmesh-pseudonym-guard',
      worldMode: 'live',
      logLevel: 'debug',
      logDestination: logCapture.destination,
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    })
    closeCallbacks.push(() => telemetry.close())

    // 1. 直接传入原始院方单号／患者可识别外部消息标识到 runInboundPipelineSpan 与 telemetry.log
    telemetry.runInboundPipelineSpan(
      {
        portKey: 'service-request-feed',
        sourceSystem: 'his-orders-live',
        stage: 'ingest',
        messageId: rawOrderNumber,
        sequence: 7,
        payloadSha256: 'c'.repeat(64),
        workspaceId: 'ws-live',
        epoch: 'epoch-live',
      },
      (recordMeta) => {
        recordMeta({ outcome: 'accepted' })
      },
    )
    telemetry.runInboundPipelineSpan(
      {
        portKey: 'diagnostic-report-feed',
        sourceSystem: 'lis-live',
        stage: 'dead_letter_enqueue',
        messageId: rawPatientMsgId,
        sequence: 8,
        deadLetterId: 'dl-live-001',
        payloadSha256: 'd'.repeat(64),
        failureKind: 'patient-unmatched',
      },
      (recordMeta) => {
        recordMeta({ outcome: 'enqueued', deadLetterId: 'dl-live-001', failureKind: 'patient-unmatched' })
      },
    )
    // 相同外部消息标识在同一实例下产生确定性假名指纹，便于跨 span 与日志关联
    telemetry.runInboundPipelineSpan(
      {
        portKey: 'service-request-feed',
        sourceSystem: 'his-orders-live',
        stage: 'ingest',
        messageId: rawOrderNumber,
        sequence: 7,
        payloadSha256: 'c'.repeat(64),
      },
      (recordMeta) => {
        recordMeta({ outcome: 'duplicate' })
      },
    )
    telemetry.log('info', 'inbound.stage.completed', {
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-live',
      inboundStage: 'ingest',
      outcome: 'accepted',
      messageId: rawPatientMsgId,
    })

    await telemetry.forceFlush()
    const spans = spanExporter.getFinishedSpans()
    expect(spans).toHaveLength(3)

    const orderFp1 = spans[0]!.attributes[TELEMETRY_ATTRIBUTES.inboundMessageId]
    const patientFp = spans[1]!.attributes[TELEMETRY_ATTRIBUTES.inboundMessageId]
    const orderFp2 = spans[2]!.attributes[TELEMETRY_ATTRIBUTES.inboundMessageId]
    expect(String(orderFp1)).toMatch(/^msgfp:[0-9a-f]{16}$/)
    expect(String(patientFp)).toMatch(/^msgfp:[0-9a-f]{16}$/)
    expect(orderFp1).toBe(orderFp2)
    expect(orderFp1).not.toBe(patientFp)

    for (const span of spans) {
      const serialized = JSON.stringify({ name: span.name, attributes: span.attributes, status: span.status })
      expect(serialized).not.toContain(rawOrderNumber)
      expect(serialized).not.toContain(rawPatientMsgId)
    }

    expect(logCapture.lines.length).toBeGreaterThanOrEqual(4)
    for (let i = 0; i < logCapture.lines.length; i += 1) {
      expect(logCapture.lines[i]!).not.toContain(rawOrderNumber)
      expect(logCapture.lines[i]!).not.toContain(rawPatientMsgId)
      const rec = logCapture.records[i]!
      if (typeof rec.messageId === 'string') {
        expect(rec.messageId).toMatch(/^msgfp:[0-9a-f]{16}$/)
      }
    }

    // 2. 底层白名单过滤器本身也不放行原始外部 messageId，强制假名化为 msgfp:<16-hex>
    const filteredSpan = filterAllowlistedSpanAttributes({
      [TELEMETRY_ATTRIBUTES.inboundMessageId]: rawOrderNumber,
    })
    expect(String(filteredSpan[TELEMETRY_ATTRIBUTES.inboundMessageId])).toMatch(/^msgfp:[0-9a-f]{16}$/)
    expect(JSON.stringify(filteredSpan)).not.toContain(rawOrderNumber)

    const filteredLog = filterAllowlistedLogFields({
      messageId: rawPatientMsgId,
    })
    expect(String(filteredLog.messageId)).toMatch(/^msgfp:[0-9a-f]{16}$/)
    expect(JSON.stringify(filteredLog)).not.toContain(rawPatientMsgId)
  })
})
