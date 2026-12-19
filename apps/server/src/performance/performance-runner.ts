import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { planListOutput } from '@clinmesh/contracts/care-plan'
import { workItemListOutput, workItemReadOutput } from '@clinmesh/contracts/care-work-item'
import {
  editClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { PRACTITIONER_ROLE_HEADER, doctorCaseDetailSchema, doctorQueueSchema, patientSearchSchema, serviceCatalogSearchSchema } from '@clinmesh/contracts/his'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import {
  referenceDiagnosisCatalogSearchSchema,
  referenceLaboratoryCatalogSearchSchema,
  referenceMedicationCatalogSearchSchema,
} from '@clinmesh/contracts/reference-data'
import Database from 'better-sqlite3'
import { z } from 'zod'
import {
  CommandExecutor,
  FHIR_ACCESS_PREDICATE_PORT,
  FhirRepository,
  TELEMETRY_ATTRIBUTES,
  type ActorContext,
  type ClinMeshTelemetryOptions,
} from '../kernel/index.ts'
import { AGENT_RUNTIME_PORT } from '../modules/agent-runtime/index.ts'
import { ACCESS_JUDGMENT_PORT } from '../modules/identity/index.ts'
import { OutpatientCaseRepository } from '../modules/outpatient/index.ts'
import type { CustomMockResponder } from '../infrastructure/agents/byok-provider-resolver.ts'
import type {
  ScenarioGenerationProvider,
  SourcePatientCorpus,
} from '../modules/case-simulation/index.ts'
import type { ScenarioProviderCapabilities } from '@clinmesh/contracts/scenario'
import { sourceArtifactHash } from '../modules/case-simulation/index.ts'
import type { JsonChatCompletionInput, JsonChatCompletionsProvider } from '../infrastructure/ai/openai-chat-completions.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../modules/hospital-catalog/index.ts'
import {
  applyReferenceMigrations,
  importReferenceDataRelease,
  openReferenceDatabase,
} from '../infrastructure/sqlite/reference-database.ts'
import { createClinMeshRuntime } from '../runtime.ts'
import {
  performanceResultSchema,
  summarizeDurations,
  type PerformanceWorkloadResult,
} from './performance-contract.ts'
import { readDatabaseAllocatedBytes as databaseBytes } from './sqlite-database-size.ts'
import {
  readActionTraceMetrics,
  SqlitePerformanceProbe,
  type SqlitePerformanceSnapshot,
} from './sqlite-performance-probe.ts'

const performancePassword = 'Synthetic-performance-password-2026!'
const performanceOrigin = 'http://localhost'

function workloadResult(input: {
  actors?: number
  afterBytes: number
  beforeBytes: number
  busyCount?: number
  elapsedMs: number
  errorCount?: number
  iterations: number
  latenciesMs: number[]
  llmCallCount?: number
  name: string
  path: PerformanceWorkloadResult['path']
  probe: SqlitePerformanceSnapshot
  queryPlan?: string[]
  retryCount?: number
  trace?: { bytes: number; rows: number }
}): PerformanceWorkloadResult {
  return {
    actors: input.actors ?? 1,
    busyCount: input.busyCount ?? 0,
    databaseBytes: {
      after: input.afterBytes,
      before: input.beforeBytes,
      growth: input.afterBytes - input.beforeBytes,
    },
    errorCount: input.errorCount ?? 0,
    iterations: input.iterations,
    latencyMs: summarizeDurations(input.latenciesMs),
    ...(input.llmCallCount === undefined ? {} : { llmCallCount: input.llmCallCount }),
    name: input.name,
    path: input.path,
    queryCount: input.probe.queryCount,
    queryPlan: input.queryPlan ?? [],
    retryCount: input.retryCount ?? 0,
    rowsWritten: input.probe.rowsWritten,
    statementCount: input.probe.statementCount,
    throughputPerSecond: input.elapsedMs === 0 ? 0 : input.iterations / (input.elapsedMs / 1_000),
    trace: input.trace ?? { bytes: 0, rows: 0 },
    transactionMs: summarizeDurations(input.probe.transactionDurationsMs),
    writeCount: input.probe.writeCount,
  }
}

class TrajectorySyntheaProvider implements ScenarioGenerationProvider {
  async capabilities(): Promise<ScenarioProviderCapabilities> {
    return {
      available: true,
      maxPopulation: 10,
      modules: [],
      providerId: 'synthea',
      providerName: 'Synthea',
    }
  }

  async generate(): Promise<SourcePatientCorpus> {
    const raw = {
      entry: [{
        fullUrl: 'urn:uuid:patient',
        resource: {
          birthDate: '1970-01-01', gender: 'female', id: 'performance-patient',
          name: [{ text: '性能演练' }], resourceType: 'Patient',
        },
      }, {
        fullUrl: 'urn:uuid:prior-encounter',
        resource: {
          id: 'prior-encounter', period: { end: '2025-01-10T09:30:00+08:00', start: '2025-01-10T09:00:00+08:00' },
          resourceType: 'Encounter', status: 'finished', subject: { reference: 'urn:uuid:patient' },
        },
      }, {
        fullUrl: 'urn:uuid:prior-condition',
        resource: {
          code: { coding: [{ code: '59621000', display: '高血压（疾病）', system: 'http://snomed.info/sct' }] },
          encounter: { reference: 'urn:uuid:prior-encounter' }, id: 'prior-condition',
          recordedDate: '2025-01-10T09:05:00+08:00', resourceType: 'Condition', subject: { reference: 'urn:uuid:patient' },
        },
      }, {
        fullUrl: 'urn:uuid:index-encounter',
        resource: {
          id: 'index-encounter', period: { end: '2026-06-01T10:30:00+08:00', start: '2026-06-01T10:00:00+08:00' },
          reasonCode: [{ text: '血压控制不佳' }], resourceType: 'Encounter', status: 'finished',
          subject: { reference: 'urn:uuid:patient' },
        },
      }, {
        fullUrl: 'urn:uuid:index-condition',
        resource: {
          code: { coding: [{ code: '59621000', display: '高血压（疾病）', system: 'http://snomed.info/sct' }] },
          encounter: { reference: 'urn:uuid:index-encounter' }, id: 'index-condition',
          recordedDate: '2026-06-01T10:20:00+08:00', resourceType: 'Condition', subject: { reference: 'urn:uuid:patient' },
        },
      }, {
        fullUrl: 'urn:uuid:index-wbc',
        resource: {
          code: { coding: [{ code: '6690-2', display: '白细胞计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iwtest',
          interpretation: [{ coding: [{ code: 'H', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 9.5 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 3.5 }, text: '3.5-9.5 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 11.2 },
        },
      }, {
        fullUrl: 'urn:uuid:index-hgb',
        resource: {
          code: { coding: [{ code: '718-7', display: '血红蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'ihtest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 150 }, low: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 115 }, text: '115-150 g/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 135 },
        },
      }, {
        fullUrl: 'urn:uuid:index-plt',
        resource: {
          code: { coding: [{ code: '777-3', display: '血小板计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iptest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 350 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 125 }, text: '125-350 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 210 },
        },
      }, {
        fullUrl: 'urn:uuid:index-crp',
        resource: {
          code: { coding: [{ code: '1988-5', display: 'C 反应蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'irtest',
          interpretation: [{ coding: [{ code: 'H', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 8 }, low: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 0 }, text: '0-8 mg/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 18.6 },
        },
      }],
      resourceType: 'Bundle',
      type: 'collection',
    }
    return {
      kind: 'synthea-r4',
      sources: [{
        format: 'fhir-r4-bundle',
        hash: sourceArtifactHash(raw),
        patientId: 'performance-patient',
        raw,
      }],
    }
  }
}

class TrajectoryPersonaProvider implements JsonChatCompletionsProvider {
  async completeJson(input: JsonChatCompletionInput) {
    if (input.schemaName !== 'patient_persona') return { content: JSON.stringify({ conclusion: '白细胞计数升高。', interpretation: 'high', value: 11.2 }), model: input.model }
    return {
      content: JSON.stringify({
        chiefComplaint: '反复头晕一周',
        knownHistorySummary: '既往有高血压病史，规律服药。',
        medicationMemory: '每天吃一片降压药，名字记不清。',
        openingStatement: '医生您好，我最近一周总是头晕。',
        persona: {
          attitude: '配合但着急',
          character: '直爽',
          healthLiteracy: '初中文化，不懂医学名词',
          speechStyle: '句子短，带口语词',
        },
        symptomExperience: '一周前开始头晕，起身时明显，没自己加过药。',
      }),
      model: 'performance-fake-persona-model',
    }
  }
}

async function createRuntime(
  databasePath: string,
  probe: SqlitePerformanceProbe,
  options: {
    activeReferenceReleaseId?: string
    chatCompletionsProvider?: JsonChatCompletionsProvider
    investigationModel?: string
    mockResponder?: CustomMockResponder
    patientPersonaModel?: string
    referenceDatabasePath?: string
    syntheaProvider?: ScenarioGenerationProvider
    telemetry?: ClinMeshTelemetryOptions
  } = {},
) {
  return createClinMeshRuntime({
    ...options,
    authBaseUrl: performanceOrigin,
    authSecret: 'synthetic-performance-auth-secret-123456789',
    cursorSecret: 'synthetic-performance-cursor-secret-123456',
    databasePath,
    demoPassword: performancePassword,
    migrationMode: 'apply',
    performanceObserver: probe,
    referencePerformanceObserver: probe,
    trustedOrigins: [performanceOrigin],
  })
}

async function signInAdministrator(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  email = 'admin@demo.clinmesh.local',
): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    body: JSON.stringify({
      email,
      password: performancePassword,
    }),
    headers: { 'content-type': 'application/json', origin: performanceOrigin },
    method: 'POST',
  })
  if (!response.ok) throw new Error(`Performance administrator sign-in failed: ${response.status}`)
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
}

function administratorContext(epoch = 'epoch-1', scenarioRunId = 'scenario-run-1'): ActorContext {
  return {
    actorId: 'actor-administrator',
    epoch,
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerRoleId: 'practitioner-role-administrator',
    roleCode: 'administrator',
    scenarioRunId,
    workspaceId: 'workspace-demo',
  }
}



async function runCatalogSearch(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, 'catalog.sqlite')
  const runtime = await createRuntime(databasePath, probe)
  try {
    const cookie = await signInAdministrator(runtime)
    const unbounded = await runtime.app.request(
      '/api/his/v1/catalogs/services?page=1&pageSize=101',
      { headers: { cookie } },
    )
    if (unbounded.status !== 400) throw new Error('Catalog performance workload accepted an unbounded page')
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const latenciesMs: number[] = []
    const iterations = 20
    let errorCount = 0
    const startedAt = performance.now()
    for (let index = 0; index < iterations; index += 1) {
      const sampleStartedAt = performance.now()
      const response = await runtime.app.request(
        `/api/his/v1/catalogs/services?page=${index % 2 + 1}&pageSize=2`,
        { headers: { cookie } },
      )
      latenciesMs.push(performance.now() - sampleStartedAt)
      if (!response.ok) {
        errorCount += 1
        continue
      }
      serviceCatalogSearchSchema.parse(await response.json())
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    const catalogQuerySources = [...new Set(snapshot.statementSources.filter(source => (
      /\bFROM hospital_service_catalog\b/u.test(source)
    )))]
    const searchBindings: unknown[] = ['workspace-demo', 'epoch-1', null, null, null, null]
    const queryPlan = catalogQuerySources.map((source) => {
      const bindings = /\bLIMIT \? OFFSET \?\s*$/u.test(source.trim())
        ? [...searchBindings, 2, 0]
        : searchBindings
      return (runtime.database.driver.prepare(
        `EXPLAIN QUERY PLAN ${source}`,
      ).all(...bindings) as Array<{ detail: string }>).map(row => row.detail).join('\n')
    })
    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      name: 'catalog-search-http',
      path: 'http',
      probe: snapshot,
      queryPlan,
      trace: readActionTraceMetrics(runtime.database, beforeTrace),
    })
  } finally {
    await runtime.close()
  }
}

async function writeReferenceSearchFixture(directory: string): Promise<{
  databasePath: string
  releaseId: string
}> {
  await mkdir(directory, { recursive: true })
  const releaseId = 'performance-reference-search-v1'
  const concepts = ['diagnosis', 'laboratory'].flatMap(domain => (
    Array.from({ length: 200 }, (_, index) => ({
      code: `${domain === 'diagnosis' ? 'DX' : 'LAB'}-${String(index).padStart(4, '0')}`,
      display: `性能${domain === 'diagnosis' ? '诊断' : '检验'} ${String(index).padStart(4, '0')}`,
      domain,
      id: `${domain}:performance-${index}`,
      sourceLocator: `${domain}[${index}]`,
      status: 'active',
      system: `urn:clinmesh:performance:${domain}`,
      version: 'synthetic-performance-v1',
    }))
  ))
  const medicationTemplate = syntheticNhsaMedicationProductSnapshot[0]!
  const medicationProducts = Array.from({ length: 200 }, (_, index) => ({
    ...medicationTemplate,
    approvalNumber: `SYNTHETIC-PERF-${String(index).padStart(4, '0')}`,
    code: `MED-${String(index).padStart(4, '0')}`,
    genericName: `性能药品 ${String(index).padStart(4, '0')}`,
    id: `medication:performance-${index}`,
    sourceLocator: `medications[${index}]`,
  }))
  const artifact = `${JSON.stringify({ concepts, medicationProducts, schemaVersion: '1' })}\n`
  const artifactPath = join(directory, 'reference-search.json')
  const manifestPath = join(directory, 'reference-search-release.json')
  await writeFile(artifactPath, artifact)
  await writeFile(manifestPath, `${JSON.stringify({
    createdAt: '2026-08-30T00:00:00.000Z',
    releaseId,
    schemaVersion: '1',
    sources: [{
      acquisitionMethod: 'generated',
      artifactPath: 'reference-search.json',
      checksum: createHash('sha256').update(artifact).digest('hex'),
      licenseId: 'CC0-1.0',
      retrievedAt: '2026-08-30T00:00:00.000Z',
      sourceId: 'synthetic-reference-search',
      sourceUrl: 'https://example.test/clinmesh/reference-search',
      upstreamVersion: 'synthetic-performance-v1',
    }],
  })}\n`)
  const databasePath = join(directory, 'reference-search.sqlite')
  const database = openReferenceDatabase({ busyTimeoutMs: 5_000, databasePath })
  try {
    applyReferenceMigrations(database)
    importReferenceDataRelease(database, manifestPath)
  } finally {
    database.close()
  }
  return { databasePath, releaseId }
}

async function runReferenceCatalogSearch(directory: string): Promise<PerformanceWorkloadResult> {
  const fixture = await writeReferenceSearchFixture(join(directory, 'reference-search'))
  const probe = new SqlitePerformanceProbe()
  const runtime = await createRuntime(join(directory, 'reference-search-operational.sqlite'), probe, {
    activeReferenceReleaseId: fixture.releaseId,
    referenceDatabasePath: fixture.databasePath,
  })
  try {
    const cookie = await signInAdministrator(runtime, 'doctor@demo.clinmesh.local')
    const unbounded = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=101',
      { headers: { cookie } },
    )
    if (unbounded.status !== 400) {
      throw new Error('Reference search performance workload accepted an unbounded page')
    }
    const searches = [{
      path: 'diagnoses',
      query: '性能诊断',
      schema: referenceDiagnosisCatalogSearchSchema,
    }, {
      path: 'laboratory',
      query: '性能检验',
      schema: referenceLaboratoryCatalogSearchSchema,
    }, {
      path: 'medications',
      query: '性能药品',
      schema: referenceMedicationCatalogSearchSchema,
    }] as const
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const beforeBytes = await databaseBytes(fixture.databasePath)
    const latenciesMs: number[] = []
    let errorCount = 0
    const startedAt = performance.now()
    for (let index = 0; index < 30; index += 1) {
      const search = searches[index % searches.length]!
      const sampleStartedAt = performance.now()
      const response = await runtime.app.request(
        `/api/his/v1/reference-catalogs/${search.path}?page=${index % 2 + 1}&pageSize=20&query=${encodeURIComponent(search.query)}`,
        { headers: { cookie } },
      )
      latenciesMs.push(performance.now() - sampleStartedAt)
      if (!response.ok) {
        errorCount += 1
        continue
      }
      search.schema.parse(await response.json())
    }
    const elapsedMs = performance.now() - startedAt
    const queryDatabase = openReferenceDatabase({
      busyTimeoutMs: 5_000,
      databasePath: fixture.databasePath,
      readonly: true,
    })
    let queryPlan: string[]
    try {
      queryPlan = [{ table: 'reference_concept', fts: 'reference_concept_fts' }, {
        table: 'reference_medication_product',
        fts: 'reference_medication_product_fts',
      }].map(({ table, fts }) => (
        (queryDatabase.driver.prepare(`
          EXPLAIN QUERY PLAN
          SELECT source.rowid FROM ${table} AS source
          JOIN ${fts} ON ${fts}.rowid = source.rowid
          WHERE source.release_id = ? AND ${fts} MATCH ?
          LIMIT 20
        `).all(fixture.releaseId, '"性能"') as Array<{ detail: string }>)
          .map(row => row.detail)
          .join('\n')
      ))
    } finally {
      queryDatabase.close()
    }
    return workloadResult({
      afterBytes: await databaseBytes(fixture.databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations: latenciesMs.length,
      latenciesMs,
      name: 'reference-catalog-search-http',
      path: 'http',
      probe: probe.snapshot(),
      queryPlan,
      trace: readActionTraceMetrics(runtime.database, beforeTrace),
    })
  } finally {
    await runtime.close()
  }
}

async function runCommandWorkload(
  directory: string,
  kind: 'heavy' | 'ordinary',
): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, `command-${kind}.sqlite`)
  const runtime = await createRuntime(databasePath, probe)
  try {
    runtime.database.driver.exec(`
      CREATE TABLE performance_command_fixture (
        command_id TEXT NOT NULL,
        row_index INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (command_id, row_index)
      ) STRICT
    `)
    const commands = new CommandExecutor(runtime.database, runtime.fhir)
    const dataSchema = z.object({ sequence: z.number().int().nonnegative() }).strict()
    const context = administratorContext()
    const iterations = kind === 'heavy' ? 8 : 20
    const rowsPerCommand = kind === 'heavy' ? 25 : 0
    const insert = runtime.database.driver.prepare(`
      INSERT INTO performance_command_fixture (command_id, row_index, value)
      VALUES (?, ?, ?)
    `)
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const latenciesMs: number[] = []
    let errorCount = 0
    const startedAt = performance.now()
    for (let sequence = 0; sequence < iterations; sequence += 1) {
      const sampleStartedAt = performance.now()
      try {
        commands.execute({
          context,
          dataSchema,
          expectedVersions: {},
          idempotencyKey: `performance-${kind}-${sequence}`,
          input: { sequence },
          operation: `performance.${kind}`,
        }, () => {
          const commandId = `${kind}-${sequence}`
          for (let rowIndex = 0; rowIndex < rowsPerCommand; rowIndex += 1) {
            insert.run(commandId, rowIndex, `synthetic-value-${rowIndex}`)
          }
          return {
            data: { sequence },
            effects: Array.from({ length: rowsPerCommand }, (_, rowIndex) => ({
              kind: 'created' as const,
              reference: `PerformanceFixture/${commandId}-${rowIndex}`,
              versionId: '1',
            })),
          }
        })
      } catch {
        errorCount += 1
      }
      latenciesMs.push(performance.now() - sampleStartedAt)
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      name: `command-${kind}-application`,
      path: 'application',
      probe: snapshot,
      trace: readActionTraceMetrics(runtime.database, beforeTrace),
    })
  } finally {
    await runtime.close()
  }
}

async function runTraceControl(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, 'trace-control.sqlite')
  const runtime = await createRuntime(databasePath, probe)
  try {
    runtime.database.driver.exec(`
      CREATE TABLE performance_trace_control (
        command_id TEXT NOT NULL,
        row_index INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (command_id, row_index)
      ) STRICT
    `)
    const insert = runtime.database.driver.prepare(`
      INSERT INTO performance_trace_control (command_id, row_index, value)
      VALUES (?, ?, ?)
    `)
    const iterations = 8
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const latenciesMs: number[] = []
    const startedAt = performance.now()
    for (let sequence = 0; sequence < iterations; sequence += 1) {
      const sampleStartedAt = performance.now()
      runtime.database.driver.exec('BEGIN IMMEDIATE')
      try {
        for (let rowIndex = 0; rowIndex < 25; rowIndex += 1) {
          insert.run(`control-${sequence}`, rowIndex, `synthetic-value-${rowIndex}`)
        }
        runtime.database.driver.exec('COMMIT')
      } catch (error) {
        if (runtime.database.driver.inTransaction) runtime.database.driver.exec('ROLLBACK')
        throw error
      }
      latenciesMs.push(performance.now() - sampleStartedAt)
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      iterations,
      latenciesMs,
      name: 'trace-control-sqlite',
      path: 'sqlite',
      probe: snapshot,
      trace: readActionTraceMetrics(runtime.database, beforeTrace),
    })
  } finally {
    await runtime.close()
  }
}

async function runScenarioLifecycle(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, 'scenario-lifecycle.sqlite')
  const runtime = await createRuntime(databasePath, probe)
  try {
    const beforeBytes = await databaseBytes(databasePath)
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const latenciesMs: number[] = []
    let context = administratorContext()
    let errorCount = 0
    const startedAt = performance.now()
    for (let sequence = 0; sequence < 3; sequence += 1) {
      for (const operation of ['install', 'reset'] as const) {
        const sampleStartedAt = performance.now()
        try {
          const response = operation === 'install'
            ? runtime.scenario.install({
                context,
                idempotencyKey: `performance-install-${sequence}`,
                kind: 'candidate',
              })
            : runtime.scenario.reset({
                context,
                idempotencyKey: `performance-reset-${sequence}`,
                scenarioRunId: context.scenarioRunId,
              })
          context = administratorContext(response.data.epoch, response.data.scenarioRunId)
        } catch {
          errorCount += 1
        }
        latenciesMs.push(performance.now() - sampleStartedAt)
      }
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations: latenciesMs.length,
      latenciesMs,
      name: 'scenario-install-reset-application',
      path: 'application',
      probe: snapshot,
      trace: readActionTraceMetrics(runtime.database, beforeTrace),
    })
  } finally {
    await runtime.close()
  }
}

async function writeSyntheticReferenceFixtures(directory: string, iterations: number): Promise<string[]> {
  await mkdir(directory, { recursive: true })
  const concepts = Array.from({ length: 200 }, (_, index) => ({
    code: `PERF-${String(index).padStart(4, '0')}`,
    display: `合成性能概念 ${index}`,
    domain: 'diagnosis',
    id: `performance-concept-${index}`,
    sourceLocator: `concepts[${index}]`,
    status: 'active',
    system: 'urn:clinmesh:performance:concept',
    version: 'synthetic-performance-v1',
  }))
  const artifactJson = `${JSON.stringify({ concepts, schemaVersion: '1' })}\n`
  await writeFile(join(directory, 'concepts.json'), artifactJson)
  const checksum = createHash('sha256').update(artifactJson).digest('hex')
  const manifests: string[] = []
  for (let index = 0; index < iterations; index += 1) {
    const manifestPath = join(directory, `release-${index}.json`)
    await writeFile(manifestPath, `${JSON.stringify({
      createdAt: `2026-08-28T00:00:0${index}.000Z`,
      releaseId: `performance-release-${index}`,
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'generated',
        artifactPath: 'concepts.json',
        checksum,
        licenseId: 'CC0-1.0',
        retrievedAt: '2026-08-28T00:00:00.000Z',
        sourceId: 'synthetic-performance-concepts',
        sourceUrl: 'https://example.test/clinmesh/performance-concepts',
        upstreamVersion: 'synthetic-performance-v1',
      }],
    })}\n`)
    manifests.push(manifestPath)
  }
  return manifests
}

async function runReferenceImport(directory: string): Promise<PerformanceWorkloadResult> {
  const workloadDirectory = join(directory, 'reference-import')
  const iterations = 3
  const manifests = await writeSyntheticReferenceFixtures(workloadDirectory, iterations)
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(workloadDirectory, 'reference.sqlite')
  const database = openReferenceDatabase({
    busyTimeoutMs: 5_000,
    databasePath,
    performanceObserver: probe,
  })
  try {
    applyReferenceMigrations(database)
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const latenciesMs: number[] = []
    let errorCount = 0
    const startedAt = performance.now()
    for (const manifestPath of manifests) {
      const sampleStartedAt = performance.now()
      try {
        importReferenceDataRelease(database, manifestPath)
      } catch {
        errorCount += 1
      }
      latenciesMs.push(performance.now() - sampleStartedAt)
    }
    const elapsedMs = performance.now() - startedAt
    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      name: 'reference-import-application',
      path: 'application',
      probe: probe.snapshot(),
    })
  } finally {
    database.close()
  }
}

async function runPatientCaseDetailOpenHotPath(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const spanExporter = new InMemorySpanExporter()
  const databasePath = join(directory, 'patient-case-detail-open.sqlite')
  let providerCalls = 0
  let mockResponderCalls = 0

  const countingProvider: JsonChatCompletionsProvider = {
    async completeJson(input: JsonChatCompletionInput) {
      providerCalls += 1
      return { content: '{}', model: input.model }
    },
  }
  const countingMockResponder: CustomMockResponder = () => {
    mockResponderCalls += 1
    throw new Error('Hot-path patient detail open must never invoke LLM mock responder')
  }

  const runtime = await createRuntime(databasePath, probe, {
    chatCompletionsProvider: countingProvider,
    investigationModel: 'performance-zero-llm-guard',
    mockResponder: countingMockResponder,
    patientPersonaModel: 'performance-zero-llm-guard',
    telemetry: {
      spanExporters: [spanExporter],
      useSimpleSpanProcessor: true,
    },
  })
  try {
    const registrarCookie = await signInAdministrator(runtime, 'registrar@demo.clinmesh.local')
    const triageCookie = await signInAdministrator(runtime, 'triage@demo.clinmesh.local')
    const doctorCookie = await signInAdministrator(runtime, 'doctor@demo.clinmesh.local')
    const registrarContext = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: registrarCookie }),
    )).actor
    const triageContext = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: triageCookie }),
    )).actor
    const catalog = runtime.workflow.registrationCatalog(registrarContext)

    const patient = runtime.workflow.createPatient({
      context: registrarContext,
      expectedVersions: {},
      idempotencyKey: 'performance-hotpath-create-patient',
      patient: {
        birthDate: '1972-04-12',
        gender: 'male',
        identifier: 'PERF-HOTPATH-001',
        name: '热路径预算患者',
      },
    }).data.patient
    const department = catalog.departments.find(item => item.id === 'department-general-medicine')
    const location = catalog.locations.find(item => item.id === 'location-outpatient')
    if (department === undefined || location === undefined) {
      throw new Error('Performance hot-path requires department-general-medicine and location-outpatient')
    }
    const registered = runtime.workflow.register({
      context: registrarContext,
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId ?? '1' },
      idempotencyKey: 'performance-hotpath-register',
      registration: {
        departmentId: department.id,
        locationId: location.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
      },
    }).data
    const triaged = runtime.workflow.recordTriage({
      context: triageContext,
      encounterId: registered.encounterId,
      expectedVersions: {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      },
      idempotencyKey: 'performance-hotpath-triage',
      triage: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 86, systolicMmHg: 142 },
        chiefComplaint: '反复头晕伴心悸三天',
        oxygenSaturationPct: 98,
        pulseBpm: 80,
        respirationBpm: 18,
        temperatureC: 36.6,
      },
    }).data
    const doctorContext = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: doctorCookie }),
    )).actor
    runtime.outpatient.startFirstVisit({
      context: doctorContext,
      encounterId: registered.encounterId,
      expectedVersions: {
        [`Encounter/${registered.encounterId}`]: triaged.encounterVersion,
        [`Task/${triaged.doctorTaskId}`]: '1',
      },
      idempotencyKey: 'performance-hotpath-start-visit',
    })

    const countModelUsageAttempts = (): number => {
      const row = runtime.database.driver.prepare(
        'SELECT COUNT(*) AS count FROM model_usage_attempt',
      ).get() as { count: number }
      return row.count
    }

    const doctorQueueResponse = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20&view=active', {
      headers: { cookie: doctorCookie },
    })
    if (!doctorQueueResponse.ok) {
      throw new Error(`Performance hot-path doctor queue fetch failed: ${doctorQueueResponse.status}`)
    }
    const doctorQueue = doctorQueueSchema.parse(await doctorQueueResponse.json())
    const matchedCase = doctorQueue.items.find(item => item.encounterId === registered.encounterId)
    if (matchedCase === undefined) {
      throw new Error('Performance hot-path triaged outpatient case not found in doctor queue')
    }
    const encodedCaseId = encodeURIComponent(matchedCase.caseId)
    const encodedPatientId = encodeURIComponent(patient.id)
    const doctorCommandHeaders = {
      cookie: doctorCookie,
      origin: performanceOrigin,
      'content-type': 'application/json',
      ...(doctorContext.practitionerRoleId ? { [PRACTITIONER_ROLE_HEADER]: doctorContext.practitionerRoleId } : {}),
    }
    const candidatePlansResponse = await runtime.app.request(
      `/api/his/v1/longitudinal/care-plans?patientId=${encodedPatientId}&subjectKind=outpatient&subjectId=${encodedCaseId}`,
      { headers: { cookie: doctorCookie } },
    )
    if (!candidatePlansResponse.ok) {
      throw new Error(`Performance hot-path care-plan candidates fetch failed: ${candidatePlansResponse.status}`)
    }
    const candidatePlans = planListOutput.parse(await candidatePlansResponse.json())
    const candidate = candidatePlans.candidates?.[0]
    if (!candidate) {
      throw new Error('Performance hot-path requires at least one follow-up plan candidate')
    }
    const adoptResponse = await runtime.app.request(
      `/api/his/v1/patients/${encodedPatientId}/disease-pack-bindings/adopt`,
      {
        method: 'POST',
        headers: { ...doctorCommandHeaders, 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: matchedCase.caseId,
            packId: candidate.packId,
            packVersion: candidate.packVersion,
            expectedRevision: candidate.bindingRevision,
            reason: '性能热路径随访工作项预置',
          },
        }),
      },
    )
    if (!adoptResponse.ok) {
      throw new Error(`Performance hot-path disease-pack adopt failed: ${adoptResponse.status} ${await adoptResponse.text()}`)
    }
    const planDraftValue = {
      patientId: patient.id,
      actions: [{
        kind: 'activate' as const,
        packId: candidate.packId,
        packVersion: candidate.packVersion,
        bindingRevision: candidate.bindingRevision + 1,
        decisionId: candidate.decisionId ?? `followup.${candidate.packId}.${candidate.protocol.id}`,
        protocol: candidate.protocol,
        goals: ['性能热路径随访目标'],
        reason: '性能热路径随访工作项预置',
      }],
    }
    const editPlanResponse = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: { ...doctorCommandHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: matchedCase.caseId,
          expectedRev: 0,
          edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: planDraftValue }] }],
        },
      }),
    })
    if (!editPlanResponse.ok) {
      throw new Error(`Performance hot-path care-plan edit failed: ${editPlanResponse.status} ${await editPlanResponse.text()}`)
    }
    const editedPlan = editClinicalChangesetResponseSchema.parse(await editPlanResponse.json()).data.changeset
    const planGroupId = editedPlan.groups.find(group => group.groupKind === 'longitudinal-action' && group.status === 'draft')?.groupId
    if (!planGroupId) {
      throw new Error('Performance hot-path care-plan draft group missing')
    }
    const previewPlanResponse = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: { ...doctorCommandHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: matchedCase.caseId,
          expectedRev: editedPlan.rev,
          selectedGroupIds: [planGroupId],
        },
      }),
    })
    if (!previewPlanResponse.ok) {
      throw new Error(`Performance hot-path care-plan preview failed: ${previewPlanResponse.status} ${await previewPlanResponse.text()}`)
    }
    const previewPlan = previewClinicalChangesetSignResponseSchema.parse(await previewPlanResponse.json())
    const signPlanResponse = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: { ...doctorCommandHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: matchedCase.caseId,
          expectedRev: editedPlan.rev,
          selectedGroupIds: [planGroupId],
          previewDigest: previewPlan.payloadDigest,
          expectedVersions: previewPlan.expectedVersions,
        },
      }),
    })
    if (!signPlanResponse.ok) {
      throw new Error(`Performance hot-path care-plan sign failed: ${signPlanResponse.status} ${await signPlanResponse.text()}`)
    }
    signClinicalChangesetResponseSchema.parse(await signPlanResponse.json())
    const clockCtx = {
      workspaceId: doctorContext.workspaceId,
      epoch: doctorContext.epoch,
      scenarioRunId: doctorContext.scenarioRunId,
    }
    const minOffsetDays = Math.min(...candidate.protocol.candidateTimepoints.map(tp => tp.offsetDays))
    const advanceToIso = new Date(
      Date.parse(runtime.workflow.businessClock.now(clockCtx)) + (minOffsetDays + 1) * 86_400_000,
    ).toISOString()
    runtime.workflow.businessClock.advanceTo(clockCtx, advanceToIso)
    await runtime.workflow.businessClock.waitForDueWork(clockCtx)
    const seededWorkItemsResponse = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${encodedPatientId}`,
      { headers: { cookie: doctorCookie } },
    )
    if (!seededWorkItemsResponse.ok) {
      throw new Error(`Performance hot-path seeded work-items fetch failed: ${seededWorkItemsResponse.status}`)
    }
    const seededWorkItems = workItemListOutput.parse(await seededWorkItemsResponse.json()).workItems
    const seededWorkItemId = seededWorkItems[0]?.workItemId
    if (!seededWorkItemId) {
      throw new Error('Performance hot-path requires at least one generated follow-up work item')
    }
    const encodedWorkItemId = encodeURIComponent(seededWorkItemId)

    const hotPathEndpoints = [
      `/api/his/v1/doctor/cases/${encodedCaseId}`,
      `/api/his/v1/outpatient/cases/${encodedCaseId}/clinical-fact-ledger`,
      `/api/his/v1/doctor/cases/${encodedCaseId}/clinical-scores`,
      `/api/his/v1/doctor/cases/${encodedCaseId}/clinical-prompts`,
      `/api/his/v1/doctor/cases/${encodedCaseId}/guideline-topics`,
      `/api/his/v1/outpatient/cases/${encodedCaseId}/disease-packs`,
      `/api/his/v1/doctor/cases/${encodedCaseId}/history?source=local-completed`,
      `/api/his/v1/longitudinal/work-items?patientId=${encodedPatientId}`,
      `/api/his/v1/longitudinal/work-items/${encodedWorkItemId}`,
    ] as const

    const ambientTrigger = runtime.moduleHost.ports.tryResolve(AGENT_RUNTIME_PORT)?.ambientTrigger
    await ambientTrigger?.waitForIdle(doctorContext, matchedCase.caseId)

    const beforeTrace = readActionTraceMetrics(runtime.database)
    const beforeModelUsageAttempts = countModelUsageAttempts()
    const beforeBytes = await databaseBytes(databasePath)
    probe.reset()
    spanExporter.reset()
    providerCalls = 0
    mockResponderCalls = 0
    const latenciesMs: number[] = []
    const iterations = 5
    let errorCount = 0
    const startedAt = performance.now()
    for (let index = 0; index < iterations; index += 1) {
      const sampleStartedAt = performance.now()
      for (let endpointIndex = 0; endpointIndex < hotPathEndpoints.length; endpointIndex += 1) {
        const response = await runtime.app.request(hotPathEndpoints[endpointIndex]!, {
          headers: { cookie: doctorCookie },
        })
        if (!response.ok) {
          errorCount += 1
          continue
        }
        const payload: unknown = await response.json()
        if (endpointIndex === 0) {
          doctorCaseDetailSchema.parse(payload)
        } else if (endpointIndex === 7) {
          const list = workItemListOutput.parse(payload)
          if (list.workItems.length === 0) errorCount += 1
        } else if (endpointIndex === 8) {
          workItemReadOutput.parse(payload)
        }
      }
      latenciesMs.push(performance.now() - sampleStartedAt)
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    const afterModelUsageAttempts = countModelUsageAttempts()
    const afterTrace = readActionTraceMetrics(runtime.database)
    await runtime.telemetry.forceFlush()
    const genAiSpanCount = spanExporter.getFinishedSpans().filter(span => (
      span.attributes[TELEMETRY_ATTRIBUTES.genAiOperationName] !== undefined
    )).length
    const llmCallCount = providerCalls
      + mockResponderCalls
      + Math.max(0, afterModelUsageAttempts - beforeModelUsageAttempts)
      + genAiSpanCount

    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      llmCallCount,
      name: 'patient-case-detail-open-http',
      path: 'http',
      probe: snapshot,
      trace: {
        bytes: Math.max(0, afterTrace.bytes - beforeTrace.bytes),
        rows: Math.max(0, afterTrace.rows - beforeTrace.rows),
      },
    })
  } finally {
    await runtime.close()
  }
}

async function seedOutpatientAccessCases(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
): Promise<{
  readonly departmentId: string
  readonly doctorContext: ActorContext
  readonly doctorCookie: string
  readonly searchQuery: string
}> {
  const registrarCookie = await signInAdministrator(runtime, 'registrar@demo.clinmesh.local')
  const triageCookie = await signInAdministrator(runtime, 'triage@demo.clinmesh.local')
  const doctorCookie = await signInAdministrator(runtime, 'doctor@demo.clinmesh.local')
  const registrarContext = (await runtime.identity.resolveSessionContext(
    new Headers({ cookie: registrarCookie }),
  )).actor
  const triageContext = (await runtime.identity.resolveSessionContext(
    new Headers({ cookie: triageCookie }),
  )).actor
  const doctorContext = (await runtime.identity.resolveSessionContext(
    new Headers({ cookie: doctorCookie }),
  )).actor
  const catalog = runtime.workflow.registrationCatalog(registrarContext)
  const department = catalog.departments.find(item => item.id === 'department-general-medicine')
  const location = catalog.locations.find(item => item.id === 'location-outpatient')
  if (department === undefined || location === undefined) {
    throw new Error('Performance access seed requires department-general-medicine and location-outpatient')
  }
  const departmentId = department.id
  const locationId = location.id
  const visitTypeId = catalog.visitTypes[0]!.id
  const searchQuery = '性能访问检索患者'
  const startedEncounterIds: string[] = []

  for (let index = 0; index < 8; index += 1) {
    const patient = runtime.workflow.createPatient({
      context: registrarContext,
      expectedVersions: {},
      idempotencyKey: `perf-access-create-patient-${index}`,
      patient: {
        birthDate: '1986-04-12',
        gender: index % 2 === 0 ? 'male' : 'female',
        identifier: `PERF-ACCESS-${String(index + 1).padStart(3, '0')}`,
        name: `${searchQuery}${String(index + 1).padStart(2, '0')}`,
      },
    }).data.patient
    const registered = runtime.workflow.register({
      context: registrarContext,
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId ?? '1' },
      idempotencyKey: `perf-access-register-${index}`,
      registration: {
        departmentId,
        locationId,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId,
      },
    }).data
    const triaged = runtime.workflow.recordTriage({
      context: triageContext,
      encounterId: registered.encounterId,
      expectedVersions: {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      },
      idempotencyKey: `perf-access-triage-${index}`,
      triage: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 80, systolicMmHg: 124 },
        chiefComplaint: '规律随访评估',
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.5,
      },
    }).data
    if (index < 4) {
      runtime.outpatient.startFirstVisit({
        context: doctorContext,
        encounterId: registered.encounterId,
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: triaged.encounterVersion,
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        idempotencyKey: `perf-access-start-${index}`,
      })
      startedEncounterIds.push(registered.encounterId)
    }
  }
  const ambientTrigger = runtime.moduleHost.ports.tryResolve(AGENT_RUNTIME_PORT)?.ambientTrigger
  if (ambientTrigger !== undefined && startedEncounterIds.length > 0) {
    const queueResponse = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20&view=active', {
      headers: { cookie: doctorCookie },
    })
    if (queueResponse.ok) {
      const queue = doctorQueueSchema.parse(await queueResponse.json())
      for (const item of queue.items) {
        if (startedEncounterIds.includes(item.encounterId)) {
          await ambientTrigger.waitForIdle(doctorContext, item.caseId)
        }
      }
    }
  }
  return { departmentId, doctorContext, doctorCookie, searchQuery }
}

async function runOutpatientQueueAccessWorkload(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, 'outpatient-queue-access.sqlite')
  const runtime = await createRuntime(databasePath, probe)
  try {
    const { departmentId, doctorContext, doctorCookie } = await seedOutpatientAccessCases(runtime)
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    const caseRepo = new OutpatientCaseRepository(runtime.database)
    const queuePredicate = accessJudgment.buildOutpatientQueueAccessPredicate(
      doctorContext,
      {
        workspaceIdExpr: 'outpatient_case.workspace_id',
        epochExpr: 'outpatient_case.epoch',
        caseIdExpr: 'outpatient_case.case_id',
        patientIdExpr: 'outpatient_case.patient_id',
        statusExpr: 'outpatient_case.status',
      },
    )
    const departmentDoctorContext = {
      ...doctorContext,
      organizationId: departmentId,
    }
    const departmentQueuePredicate = accessJudgment.buildOutpatientQueueAccessPredicate(
      departmentDoctorContext,
      {
        workspaceIdExpr: 'outpatient_case.workspace_id',
        epochExpr: 'outpatient_case.epoch',
        caseIdExpr: 'outpatient_case.case_id',
        patientIdExpr: 'outpatient_case.patient_id',
        statusExpr: 'outpatient_case.status',
      },
    )

    const beforeBytes = await databaseBytes(databasePath)
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const latenciesMs: number[] = []
    const iterations = 12
    let errorCount = 0
    const startedAt = performance.now()
    for (let index = 0; index < iterations; index += 1) {
      const view = index % 2 === 0 ? 'active' : 'waiting'
      const sampleStartedAt = performance.now()
      const response = await runtime.app.request(`/api/his/v1/doctor/queue?page=1&pageSize=20&view=${view}`, {
        headers: { cookie: doctorCookie },
      })
      latenciesMs.push(performance.now() - sampleStartedAt)
      if (!response.ok) {
        errorCount += 1
        continue
      }
      doctorQueueSchema.parse(await response.json())
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    const afterTrace = readActionTraceMetrics(runtime.database)

    const queryPlan = [
      caseRepo.explainDoctorQueuePagePlan(doctorContext, {
        statuses: ['first-visit', 'awaiting-lab-payment', 'awaiting-lis', 'awaiting-revisit', 'revisit-draft', 'awaiting-medication-payment', 'awaiting-dispense'],
        accessPredicate: queuePredicate,
        page: 1,
        pageSize: 20,
      }).join('\n'),
      caseRepo.explainDoctorQueuePagePlan(doctorContext, {
        statuses: ['awaiting-doctor'],
        accessPredicate: queuePredicate,
        page: 1,
        pageSize: 20,
      }).join('\n'),
      caseRepo.explainDoctorQueuePagePlan(departmentDoctorContext, {
        statuses: ['awaiting-doctor'],
        accessPredicate: departmentQueuePredicate,
        page: 1,
        pageSize: 20,
      }).join('\n'),
    ]

    return workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      name: 'outpatient-queue-access-http',
      path: 'http',
      probe: snapshot,
      queryPlan,
      trace: {
        bytes: Math.max(0, afterTrace.bytes - beforeTrace.bytes),
        rows: Math.max(0, afterTrace.rows - beforeTrace.rows),
      },
    })
  } finally {
    await runtime.close()
  }
}

async function runPatientSearchAccessWorkload(directory: string): Promise<PerformanceWorkloadResult> {
  const probe = new SqlitePerformanceProbe()
  const databasePath = join(directory, 'patient-search-access.sqlite')
  const runtime = await createRuntime(databasePath, probe)
  try {
    const { departmentId, doctorContext, doctorCookie, searchQuery } = await seedOutpatientAccessCases(runtime)
    const fhirAccess = runtime.moduleHost.ports.resolve(FHIR_ACCESS_PREDICATE_PORT)
    const fhirRepo = new FhirRepository(runtime.database)

    const beforeBytes = await databaseBytes(databasePath)
    const beforeTrace = readActionTraceMetrics(runtime.database)
    probe.reset()
    const latenciesMs: number[] = []
    const iterations = 12
    let errorCount = 0
    const startedAt = performance.now()
    for (let index = 0; index < iterations; index += 1) {
      const sampleStartedAt = performance.now()
      const response = await runtime.app.request(
        `/api/his/v1/patients?query=${encodeURIComponent(searchQuery)}&page=1&pageSize=20`,
        { headers: { cookie: doctorCookie } },
      )
      latenciesMs.push(performance.now() - sampleStartedAt)
      if (!response.ok) {
        errorCount += 1
        continue
      }
      patientSearchSchema.parse(await response.json())
    }
    const elapsedMs = performance.now() - startedAt
    const snapshot = probe.snapshot()
    const afterBytes = databaseBytes(databasePath)
    const afterTrace = readActionTraceMetrics(runtime.database)

    const departmentDoctorContext: ActorContext = {
      ...doctorContext,
      organizationId: departmentId,
    }
    const inpatientDoctorCookie = await signInAdministrator(runtime, 'inpatient-doctor@demo.clinmesh.local')
    const inpatientDoctorContext = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: inpatientDoctorCookie }),
    )).actor

    const queryPlan = [
      fhirRepo.explainSearchPatientsMatchingPlan(doctorContext, {
        normalizedPrefix: searchQuery.trim().toLowerCase(),
        extraPatientIds: [],
        page: 1,
        pageSize: 20,
        accessFilter: {
          actor: doctorContext,
          predicatePort: fhirAccess,
        },
      }).join('\n'),
      fhirRepo.explainSearchPatientsMatchingPlan(departmentDoctorContext, {
        normalizedPrefix: searchQuery.trim().toLowerCase(),
        extraPatientIds: [],
        page: 1,
        pageSize: 20,
        accessFilter: {
          actor: departmentDoctorContext,
          predicatePort: fhirAccess,
        },
      }).join('\n'),
      fhirRepo.explainSearchPatientsMatchingPlan(inpatientDoctorContext, {
        normalizedPrefix: searchQuery.trim().toLowerCase(),
        extraPatientIds: [],
        page: 1,
        pageSize: 20,
        accessFilter: {
          actor: inpatientDoctorContext,
          predicatePort: fhirAccess,
        },
      }).join('\n'),
    ]

    return workloadResult({
      afterBytes,
      beforeBytes,
      elapsedMs,
      errorCount,
      iterations,
      latenciesMs,
      name: 'patient-search-access-http',
      path: 'http',
      probe: snapshot,
      queryPlan,
      trace: {
        bytes: Math.max(0, afterTrace.bytes - beforeTrace.bytes),
        rows: Math.max(0, afterTrace.rows - beforeTrace.rows),
      },
    })
  } finally {
    await runtime.close()
  }
}

export async function runCiPerformanceProfile() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-performance-ci-'))
  const startedAt = new Date()
  try {
    const workloads = []
    workloads.push(await runReferenceImport(directory))
    workloads.push(await runCatalogSearch(directory))
    workloads.push(await runReferenceCatalogSearch(directory))
    workloads.push(await runOutpatientQueueAccessWorkload(directory))
    workloads.push(await runPatientSearchAccessWorkload(directory))
    workloads.push(await runPatientCaseDetailOpenHotPath(directory))
    workloads.push(await runCommandWorkload(directory, 'ordinary'))
    workloads.push(await runTraceControl(directory))
    workloads.push(await runCommandWorkload(directory, 'heavy'))
    workloads.push(await runScenarioLifecycle(directory))
    return performanceResultSchema.parse({
      environment: { node: process.version, platform: process.platform, sqlite: sqliteVersion() },
      finishedAt: new Date().toISOString(),
      profile: 'ci',
      schemaVersion: '2',
      startedAt: startedAt.toISOString(),
      workloads,
    })
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
}

function useSyntheticLaboratoryCatalog(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>): void {
  const update = runtime.database.driver.prepare(`
    UPDATE outpatient_catalog SET config_json = ?
    WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
      AND kind = 'laboratory' AND item_id = ?
  `)
  update.run(JSON.stringify({
    allowedIndicationCodes: ['fever', 'clinical-evaluation'],
    contraindicatedAllergyCodes: [],
    insuranceCoverage: { included: true, priorSelfPayBps: 1000 },
    referenceConcept: {
      code: '6690-2',
      display: '白细胞计数',
      id: 'laboratory:synthetic-wbc',
      laboratory: {
        category: 'hematology',
        referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5 x10^9/L' },
        resultType: 'quantity',
        specimen: 'blood',
        unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
      },
      sourceLocator: 'synthetic:test:wbc',
      system: 'http://loinc.org',
      version: '2.83',
    },
  }), 'lab-cbc')
  update.run(JSON.stringify({
    allowedIndicationCodes: ['fever', 'clinical-evaluation'],
    contraindicatedAllergyCodes: [],
    insuranceCoverage: { included: true, priorSelfPayBps: 1000 },
    referenceConcept: {
      code: '1988-5',
      display: 'C 反应蛋白',
      id: 'laboratory:synthetic-crp',
      laboratory: {
        category: 'chemistry',
        referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
        resultType: 'quantity',
        specimen: 'blood',
        unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' },
      },
      sourceLocator: 'synthetic:test:crp',
      system: 'http://loinc.org',
      version: '2.83',
    },
  }), 'lab-crp')
}


export async function runTrajectoryPerformanceProfile() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-performance-trajectory-'))
  const databasePath = join(directory, 'trajectory.sqlite')
  const probe = new SqlitePerformanceProbe()
  const startedAt = new Date()
  const runtime = await createRuntime(databasePath, probe, {
    chatCompletionsProvider: new TrajectoryPersonaProvider(),
    patientPersonaModel: 'performance-persona-model',
    investigationModel: 'performance-investigation-model',
    syntheaProvider: new TrajectorySyntheaProvider(),
  })
  useSyntheticLaboratoryCatalog(runtime)
  try {
    const doctorCookie = await signInAdministrator(runtime, 'doctor@demo.clinmesh.local')
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const latenciesMs: number[] = []
    const measure = async <Result>(callback: () => Result | Promise<Result>): Promise<Result> => {
      const sampleStartedAt = performance.now()
      const result = await callback()
      latenciesMs.push(performance.now() - sampleStartedAt)
      return result
    }
    const workloadStartedAt = performance.now()
    const administratorCookie = await signInAdministrator(runtime)
    const administratorContext = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: administratorCookie }),
    )).actor
    await runtime.scenarioData.enqueueGeneration({
      context: administratorContext,
      idempotencyKey: 'performance-trajectory-generation',
      request: {
        moduleMode: 'all',
        modules: [],
        name: '性能演练患者',
        population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
        providerId: 'synthea',
        seeds: { clinical: 7331, population: 4242 },
        timeRange: { end: '2026-08-01', start: '2020-01-01' },
        timeZone: 'Asia/Shanghai',
      },
    })
    const generated = await runtime.scenarioData.processNextGenerationJob()
    const caseId = generated?.caseIds[0]
    if (caseId === undefined) throw new Error('Performance trajectory has no Synthetic Case')
    await runtime.patientPersona.enqueue({
      caseId,
      context: administratorContext,
      idempotencyKey: 'performance-trajectory-persona',
    })
    const personaGenerated = await runtime.patientPersona.processNext()
    if (personaGenerated?.status !== 'succeeded') throw new Error('Performance trajectory persona failed')
    const caseResponse = await runtime.app.request(
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}`,
      { headers: { cookie: administratorCookie } },
    )
    if (caseResponse.status !== 200) throw new Error('Performance trajectory case fetch failed')
    const syntheticCase = await caseResponse.json() as { activeBriefRevision: number; revision: number }
    const registrarCookie = await signInAdministrator(runtime, 'registrar@demo.clinmesh.local')
    const registrarContext = await runtime.identity.resolveSessionContext(
      new Headers({ cookie: registrarCookie }),
    ).then(resolved => resolved.actor)
    const catalog = runtime.workflow.registrationCatalog(registrarContext)
    const triageCookie = await signInAdministrator(runtime, 'triage@demo.clinmesh.local')
    const triageContext = await runtime.identity.resolveSessionContext(
      new Headers({ cookie: triageCookie }),
    ).then(resolved => resolved.actor)
    const doctorContext = (await measure(() => runtime.identity.resolveSessionContext(
      new Headers({ cookie: doctorCookie }),
    ))).actor
    const startResponse = await runtime.app.request(
      `/api/his/v1/synthetic-cases/${encodeURIComponent(caseId)}/actions/start-outpatient-visit`,
      {
        body: JSON.stringify({
          activeBriefRevision: syntheticCase.activeBriefRevision,
          departmentId: catalog.departments[0]!.id,
          expectedCaseRevision: syntheticCase.revision,
          locationId: catalog.locations[0]!.id,
          visitDate: catalog.virtualDate,
          visitTypeId: catalog.visitTypes[0]!.id,
        }),
        headers: {
          'content-type': 'application/json',
          cookie: registrarCookie,
          'idempotency-key': 'performance-trajectory-start',
          origin: performanceOrigin,
          ...(registrarContext.practitionerRoleId === undefined
            ? {}
            : { [PRACTITIONER_ROLE_HEADER]: registrarContext.practitionerRoleId }),
        },
        method: 'POST',
      },
    )
    if (startResponse.status !== 200) throw new Error('Performance trajectory start failed')
    const started = (await startResponse.json() as { data: {
      encounterId: string
      outpatientCaseId: string
      queueTaskId: string
    } }).data
    const encounterReference = `Encounter/${started.encounterId}`
    const triaged = (await measure(() => runtime.workflow.recordTriage({
      context: triageContext,
      encounterId: started.encounterId,
      expectedVersions: { [encounterReference]: '1', [`Task/${started.queueTaskId}`]: '1' },
      idempotencyKey: 'performance-trajectory-triage',
      triage: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 96, systolicMmHg: 162 },
        chiefComplaint: '反复头晕一周',
        oxygenSaturationPct: 98,
        pulseBpm: 82,
        respirationBpm: 18,
        temperatureC: 36.5,
      },
    }))).data
    await measure(() => runtime.workflow.appendDoctorConsultationTurn({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedConsultationVersion: 2,
      expectedVersions: {
        [encounterReference]: triaged.encounterVersion,
        [`Task/${triaged.doctorTaskId}`]: '1',
      },
      idempotencyKey: 'performance-trajectory-question',
      message: '您哪里不舒服？',
    }))
    const consultationEncounterVersion = runtime.workflow.doctorCaseDetail(doctorContext, started.outpatientCaseId).encounter.versionId!
    const initialDocument = {
      assessment: '多次血压升高，初步考虑高血压。',
      auxiliaryExamination: '拟开立血常规进一步排查。',
      chiefComplaint: '发现血压升高，偶有头晕。',
      disposition: '待完善血常规后制定门诊降压方案。',
      followUp: '两至四周复查血压和外周水肿。',
      historyOfPresentIllness: '近期多次血压偏高，无胸痛或气促。',
      menstrualHistory: '合成患者自述已绝经。',
      obstetricHistory: '合成患者自述孕2产2。',
      physicalExamination: '血压 162/96 mmHg，双下肢无水肿。',
      priorMedicalHistory: '两年前曾被告知高血压。',
    }
    const documentDraft = (await measure(() => runtime.workflow.saveClinicalDocumentDraft({
      context: doctorContext,
      document: initialDocument,
      encounterId: started.encounterId,
      expectedDraftVersion: 0,
      expectedVersions: { [encounterReference]: consultationEncounterVersion },
      idempotencyKey: 'performance-trajectory-document-draft',
    }))).data
    const preview = (await measure(() => runtime.workflow.previewStructuredClinicalDocumentSign({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: documentDraft.draftVersion,
      expectedVersions: { [encounterReference]: consultationEncounterVersion },
      idempotencyKey: 'performance-trajectory-document-preview',
    }))).data
    const initialSigned = (await measure(() => runtime.workflow.signStructuredClinicalDocument({
      commitToken: preview.commitToken,
      context: doctorContext,
      encounterId: started.encounterId,
      expectedVersions: { [encounterReference]: consultationEncounterVersion },
      idempotencyKey: 'performance-trajectory-document-sign',
      previewId: preview.previewId,
    }))).data
    const diagnosisDraft = (await measure(() => runtime.workflow.saveDiagnosisDraft({
      context: doctorContext,
      encounterId: started.encounterId,
      entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary' }],
      expectedDraftVersion: 0,
      expectedVersions: { [encounterReference]: consultationEncounterVersion },
      idempotencyKey: 'performance-trajectory-diagnosis-draft',
    }))).data
    const diagnosis = (await measure(() => runtime.workflow.confirmDiagnosis({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: diagnosisDraft.draftVersion,
      expectedVersions: { [encounterReference]: consultationEncounterVersion },
      idempotencyKey: 'performance-trajectory-diagnosis-confirm',
    }))).data
    const laboratoryDraft = (await measure(() => runtime.workflow.saveLaboratoryRequestDraft({
      catalogItemId: 'lab-cbc',
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: 0,
      expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
      idempotencyKey: 'performance-trajectory-lab-draft',
      indicationCode: 'fever',
    }))).data
    const laboratory = (await measure(() => runtime.workflow.issueLaboratoryRequest({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: laboratoryDraft.draftVersion,
      expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
      idempotencyKey: 'performance-trajectory-lab-issue',
    }))).data.request
    if (laboratory.billing === undefined) throw new Error('Performance trajectory original laboratory charge is missing')
    const cashierCookie = await signInAdministrator(runtime, 'cashier@demo.clinmesh.local')
    const cashierContext = (await runtime.identity.resolveSessionContext(new Headers({ cookie: cashierCookie }))).actor
    const expectedChargeVersions = { [`ChargeItem/${laboratory.billing.chargeItemId}`]: '1' }
    const paymentPreview = (await measure(() => runtime.workflow.previewPayment({
      caseId: started.outpatientCaseId, category: 'laboratory', chargeItemId: laboratory.billing!.chargeItemId,
      context: cashierContext, expectedVersions: expectedChargeVersions,
      idempotencyKey: 'performance-trajectory-lab-payment-preview', simulatorRule: 'success',
    }))).data
    await measure(() => runtime.workflow.confirmPayment({
      context: cashierContext, expectedVersions: expectedChargeVersions,
      idempotencyKey: 'performance-trajectory-lab-payment', previewId: paymentPreview.previewId, commitToken: paymentPreview.commitToken,
    }))
    const laboratoryKinds = ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']
    for (let step = 0; step < 3; step += 1) {
      await measure(() => runtime.dispatcher.dispatchOnce({ kinds: laboratoryKinds }))
    }
    const reportedCase = await measure(() => runtime.workflow.doctorCaseDetail(
      doctorContext,
      started.outpatientCaseId,
    ))
    const reported = reportedCase.laboratoryRequests?.requests.find(request => (
      request.id === laboratory.id
    ))
    if (reported?.report === undefined) throw new Error('Performance trajectory report is missing')
    const report = reported.report
    await measure(() => runtime.workflow.viewReport(doctorContext, started.encounterId,
      { reportId: report.diagnosticReportId, version: report.diagnosticReportVersion }, 'performance-trajectory-lab-view'))
    const prescriptionDraft = (await measure(() => runtime.workflow.savePrescriptionDraft({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: 0,
      expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
      idempotencyKey: 'performance-trajectory-prescription-draft',
      items: [{
        catalogItemId: 'medication-amlodipine',
        courseDays: 30,
        doseText: '5 mg',
        frequencyCode: 'QD',
        quantity: 30,
        routeCode: 'PO',
      }],
    }))).data
    await measure(() => runtime.workflow.issuePrescription({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedDraftVersion: prescriptionDraft.draftVersion,
      expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
      idempotencyKey: 'performance-trajectory-prescription-issue',
    }))
    // 轨迹中由医生手写修订，先放弃同一病历的自动整理草稿。
    const changesetPath = '/api/his/v1/clinical-changesets'
    const subjectId = started.outpatientCaseId
    const draft = await runtime.app.request(`${changesetPath}?subjectKind=outpatient&subjectId=${subjectId}`, {
      headers: { cookie: doctorCookie },
    })
    const { changeset } = readClinicalChangesetResponseSchema.parse(await draft.json())
    const note = changeset?.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft' && group.reportSummary)
    if (changeset && note) {
      const discarded = await runtime.app.request(`${changesetPath}/actions/edit`, {
        method: 'POST',
        headers: { cookie: doctorCookie, 'content-type': 'application/json', origin: performanceOrigin,
          ...(doctorContext.practitionerRoleId ? { [PRACTITIONER_ROLE_HEADER]: doctorContext.practitionerRoleId } : {}),
          'idempotency-key': 'performance-trajectory-discard-summary' },
        body: JSON.stringify({ input: {
          subjectKind: 'outpatient', subjectId, expectedRev: changeset.rev,
          edits: [{ groupKind: note.groupKind, groupId: note.groupId, action: 'discard-group' }],
        } }),
      })
      editClinicalChangesetResponseSchema.parse(await discarded.json())
    }
    await measure(() => runtime.workflow.reviseClinicalDocument({
      compositionId: initialSigned.compositionId,
      context: doctorContext,
      expectedVersions: {
        [`Composition/${initialSigned.compositionId}`]: initialSigned.compositionVersion,
        [encounterReference]: diagnosis.encounterVersion,
      },
      idempotencyKey: 'performance-trajectory-document-revise',
      reason: '补充血常规报告确认与氨氯地平门诊处方处置。',
      revision: {
        document: {
          ...initialDocument,
          assessment: '多次血压升高，诊断为高血压。',
          auxiliaryExamination: '血常规已报告并确认。',
          disposition: '门诊启动氨氯地平治疗。',
          followUp: '两周后携家庭血压记录复诊，复查血压和外周水肿。',
        },
      },
    }))
    await measure(() => runtime.workflow.completeEncounter({
      context: doctorContext,
      encounterId: started.encounterId,
      expectedVersions: { [encounterReference]: diagnosis.encounterVersion },
      idempotencyKey: 'performance-trajectory-complete',
    }))
    const completed = await measure(() => runtime.workflow.doctorCompletedCaseDetail(
      doctorContext,
      started.outpatientCaseId,
    ))
    if (completed.encounter.status !== 'completed') {
      throw new Error('Performance trajectory did not complete its Encounter')
    }
    const elapsedMs = performance.now() - workloadStartedAt
    const snapshot = probe.snapshot()
    const workload = workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      iterations: latenciesMs.length,
      latenciesMs,
      name: 'outpatient-trajectory-application',
      path: 'application',
      probe: snapshot,
      trace: readActionTraceMetrics(runtime.database),
    })
    return performanceResultSchema.parse({
      environment: { node: process.version, platform: process.platform, sqlite: sqliteVersion() },
      finishedAt: new Date().toISOString(),
      profile: 'trajectory',
      schemaVersion: '2',
      startedAt: startedAt.toISOString(),
      workloads: [workload],
    })
  } finally {
    await runtime.close()
    await rm(directory, { force: true, recursive: true })
  }
}

const saturationWorkerResultSchema = z.object({
  busyCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  latenciesMs: z.array(z.number().nonnegative()),
  retryCount: z.number().int().nonnegative(),
  rowsWritten: z.number().int().nonnegative(),
  statementCount: z.number().int().nonnegative(),
  transactionDurationsMs: z.array(z.number().nonnegative()),
  writeCount: z.number().int().nonnegative(),
}).strict()

const saturationWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({
    result: saturationWorkerResultSchema,
    type: z.literal('result'),
  }).strict(),
])

type SaturationWorkerResult = z.infer<typeof saturationWorkerResultSchema>

const saturationWorkerSource = `
  const { parentPort, workerData } = require('node:worker_threads');
  const Database = require('better-sqlite3');
  const database = new Database(workerData.databasePath);
  database.pragma('journal_mode = WAL');
  database.pragma('busy_timeout = 1');
  const insert = database.prepare(
    'INSERT INTO performance_concurrency (actor_id, sequence, value) VALUES (?, ?, ?)'
  );
  const barrier = new Int32Array(workerData.barrier);
  const sleeper = new Int32Array(workerData.sleeper);
  Atomics.add(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  parentPort.postMessage({ type: 'ready' });
  Atomics.wait(barrier, 1, 0);
  let busyCount = 0;
  let errorCount = 0;
  let retryCount = 0;
  let rowsWritten = 0;
  let statementCount = 0;
  let writeCount = 0;
  const latenciesMs = [];
  const transactionDurationsMs = [];
  for (let sequence = 0; sequence < workerData.iterations; sequence += 1) {
    const sampleStartedAt = performance.now();
    let complete = false;
    for (let attempt = 0; attempt < 1000 && !complete; attempt += 1) {
      const transactionStartedAt = performance.now();
      try {
        statementCount += 1;
        database.exec('BEGIN IMMEDIATE');
        statementCount += 1;
        writeCount += 1;
        const result = insert.run(
          workerData.actorId,
          sequence,
          'synthetic-concurrency-' + workerData.actorId + '-' + sequence
        );
        Atomics.wait(sleeper, 0, 0, 1);
        statementCount += 1;
        database.exec('COMMIT');
        rowsWritten += result.changes;
        transactionDurationsMs.push(performance.now() - transactionStartedAt);
        complete = true;
      } catch (error) {
        if (database.inTransaction) {
          statementCount += 1;
          database.exec('ROLLBACK');
        }
        if (error && error.code === 'SQLITE_BUSY') {
          busyCount += 1;
          retryCount += 1;
          Atomics.wait(sleeper, 0, 0, 1);
        } else {
          errorCount += 1;
          complete = true;
        }
      }
    }
    if (!complete) errorCount += 1;
    latenciesMs.push(performance.now() - sampleStartedAt);
  }
  database.close();
  parentPort.postMessage({
    result: {
      busyCount,
      errorCount,
      latenciesMs,
      retryCount,
      rowsWritten,
      statementCount,
      transactionDurationsMs,
      writeCount,
    },
    type: 'result',
  });
`

interface SaturationWorkerHandle {
  ready: Promise<void>
  result: Promise<SaturationWorkerResult>
  worker: Worker
}

function createDeferred<Result>() {
  let reject!: (reason?: unknown) => void
  let resolve!: (value: Result | PromiseLike<Result>) => void
  const promise = new Promise<Result>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

function startSaturationWorker(workerData: {
  actorId: number
  barrier: SharedArrayBuffer
  databasePath: string
  iterations: number
  sleeper: SharedArrayBuffer
}): SaturationWorkerHandle {
  let resultReceived = false
  const ready = createDeferred<void>()
  const result = createDeferred<SaturationWorkerResult>()
  // Worker failures can arrive before the aggregate waits are attached.
  void ready.promise.catch(() => undefined)
  void result.promise.catch(() => undefined)
  const worker = new Worker(saturationWorkerSource, { eval: true, workerData })
  worker.on('message', (value: unknown) => {
    const parsed = saturationWorkerMessageSchema.safeParse(value)
    if (!parsed.success) {
      ready.reject(parsed.error)
      result.reject(parsed.error)
      return
    }
    const message = parsed.data
    if (message.type === 'ready') {
      ready.resolve()
      return
    }
    resultReceived = true
    result.resolve(message.result)
  })
  worker.once('error', (error) => {
    const workerError = error instanceof Error ? error : new Error(String(error))
    ready.reject(workerError)
    result.reject(workerError)
  })
  worker.once('exit', (code) => {
    if (code !== 0) {
      const error = new Error(`Saturation worker exited with code ${code}`)
      ready.reject(error)
      result.reject(error)
    } else if (!resultReceived) {
      result.reject(new Error('Saturation worker exited without a result'))
    }
  })
  return { ready: ready.promise, result: result.promise, worker }
}

async function terminateSaturationWorkers(
  workers: readonly SaturationWorkerHandle[],
): Promise<void> {
  await Promise.all(workers.map(worker => worker.worker.terminate()))
}

async function runSaturationLevel(
  directory: string,
  actors: number,
): Promise<PerformanceWorkloadResult> {
  const databasePath = join(directory, `saturation-${actors}.sqlite`)
  const setup = new Database(databasePath)
  setup.pragma('journal_mode = WAL')
  setup.exec(`
    CREATE TABLE performance_concurrency (
      actor_id INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (actor_id, sequence)
    ) STRICT
  `)
  setup.close()
  const beforeBytes = await databaseBytes(databasePath)
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)
  const sleeper = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const barrierView = new Int32Array(barrier)
  const iterationsPerActor = 20
  const workers: SaturationWorkerHandle[] = []
  try {
    for (let actorId = 0; actorId < actors; actorId += 1) {
      workers.push(startSaturationWorker({
        actorId,
        barrier,
        databasePath,
        iterations: iterationsPerActor,
        sleeper,
      }))
    }
  } catch (error) {
    await terminateSaturationWorkers(workers)
    throw error
  }
  try {
    await Promise.all(workers.map(worker => worker.ready))
  } catch (error) {
    await terminateSaturationWorkers(workers)
    throw error
  }
  const startedAt = performance.now()
  Atomics.store(barrierView, 1, 1)
  Atomics.notify(barrierView, 1, actors)
  let workerResults: SaturationWorkerResult[]
  try {
    workerResults = await Promise.all(workers.map(worker => worker.result))
  } catch (error) {
    await terminateSaturationWorkers(workers)
    throw error
  }
  const elapsedMs = performance.now() - startedAt
  const latenciesMs = workerResults.flatMap(result => result.latenciesMs)
  const probe: SqlitePerformanceSnapshot = {
    queryCount: 0,
    rowsWritten: workerResults.reduce((sum, result) => sum + result.rowsWritten, 0),
    statementCount: workerResults.reduce((sum, result) => sum + result.statementCount, 0),
    statementDurationsMs: [],
    statementSources: [],
    transactionDurationsMs: workerResults.flatMap(result => result.transactionDurationsMs),
    writeCount: workerResults.reduce((sum, result) => sum + result.writeCount, 0),
  }
  return workloadResult({
    actors,
    afterBytes: await databaseBytes(databasePath),
    beforeBytes,
    busyCount: workerResults.reduce((sum, result) => sum + result.busyCount, 0),
    elapsedMs,
    errorCount: workerResults.reduce((sum, result) => sum + result.errorCount, 0),
    iterations: actors * iterationsPerActor,
    latenciesMs,
    name: `sqlite-saturation-${actors}-actors`,
    path: 'sqlite',
    probe,
    retryCount: workerResults.reduce((sum, result) => sum + result.retryCount, 0),
  })
}

function sqliteVersion(): string {
  const database = new Database(':memory:')
  const version = (database.prepare('SELECT sqlite_version() AS version').get() as {
    version: string
  }).version
  database.close()
  return version
}

export async function runSaturationPerformanceProfile() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-performance-saturation-'))
  const startedAt = new Date()
  try {
    const workloads: PerformanceWorkloadResult[] = []
    for (const actors of [1, 5, 10, 25]) {
      workloads.push(await runSaturationLevel(directory, actors))
    }
    return performanceResultSchema.parse({
      environment: { node: process.version, platform: process.platform, sqlite: sqliteVersion() },
      finishedAt: new Date().toISOString(),
      profile: 'saturation',
      schemaVersion: '2',
      startedAt: startedAt.toISOString(),
      workloads,
    })
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
}

export async function runFullImportPerformanceProfile(manifestPath: string) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-performance-full-import-'))
  const databasePath = join(directory, 'reference.sqlite')
  const probe = new SqlitePerformanceProbe()
  const startedAt = new Date()
  const database = openReferenceDatabase({
    busyTimeoutMs: 5_000,
    databasePath,
    performanceObserver: probe,
  })
  try {
    applyReferenceMigrations(database)
    probe.reset()
    const beforeBytes = await databaseBytes(databasePath)
    const sampleStartedAt = performance.now()
    importReferenceDataRelease(database, manifestPath)
    const elapsedMs = performance.now() - sampleStartedAt
    const workload = workloadResult({
      afterBytes: await databaseBytes(databasePath),
      beforeBytes,
      elapsedMs,
      iterations: 1,
      latenciesMs: [elapsedMs],
      name: 'reference-full-import-application',
      path: 'application',
      probe: probe.snapshot(),
    })
    return performanceResultSchema.parse({
      environment: { node: process.version, platform: process.platform, sqlite: sqliteVersion() },
      finishedAt: new Date().toISOString(),
      profile: 'full-import',
      schemaVersion: '2',
      startedAt: startedAt.toISOString(),
      workloads: [workload],
    })
  } finally {
    database.close()
    await rm(directory, { force: true, recursive: true })
  }
}
