import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TrajectoryEvent } from '@clinmesh/contracts/clinical-trajectory'
import type { ClinicalTimelineEvent } from '@clinmesh/contracts/patient-record'
import { withDuckDbConnection } from '@clinmesh/data-foundation/lakehouse'
import { canonicalJsonStringify } from '../domain/redaction.ts'

interface ParquetColumnSpec {
  readonly name: string
  readonly sqlType: 'VARCHAR' | 'BIGINT'
}

const TIMELINE_PARQUET_COLUMNS: readonly ParquetColumnSpec[] = [
  { name: 'id', sqlType: 'VARCHAR' },
  { name: 'subject_id', sqlType: 'VARCHAR' },
  { name: 'episode_id', sqlType: 'VARCHAR' },
  { name: 'encounter_id', sqlType: 'VARCHAR' },
  { name: 'stage', sqlType: 'VARCHAR' },
  { name: 'category', sqlType: 'VARCHAR' },
  { name: 'occurred_at', sqlType: 'VARCHAR' },
  { name: 'recorded_at', sqlType: 'VARCHAR' },
  { name: 'available_at', sqlType: 'VARCHAR' },
  { name: 'resource_ref', sqlType: 'VARCHAR' },
  { name: 'nature', sqlType: 'VARCHAR' },
  { name: 'derivation', sqlType: 'VARCHAR' },
  { name: 'certainty', sqlType: 'VARCHAR' },
  { name: 'summary', sqlType: 'VARCHAR' },
  { name: 'payload_json', sqlType: 'VARCHAR' },
] as const

const TRAJECTORY_EVENTS_PARQUET_COLUMNS: readonly ParquetColumnSpec[] = [
  { name: 'event_id', sqlType: 'VARCHAR' },
  { name: 'sequence', sqlType: 'BIGINT' },
  { name: 'run_id', sqlType: 'VARCHAR' },
  { name: 'workspace_id', sqlType: 'VARCHAR' },
  { name: 'epoch', sqlType: 'VARCHAR' },
  { name: 'patient_id', sqlType: 'VARCHAR' },
  { name: 'episode_id', sqlType: 'VARCHAR' },
  { name: 'encounter_id', sqlType: 'VARCHAR' },
  { name: 'kind', sqlType: 'VARCHAR' },
  { name: 'occurred_at', sqlType: 'VARCHAR' },
  { name: 'recorded_at', sqlType: 'VARCHAR' },
  { name: 'actor_type', sqlType: 'VARCHAR' },
  { name: 'actor_id', sqlType: 'VARCHAR' },
  { name: 'actor_role_code', sqlType: 'VARCHAR' },
  { name: 'actor_label', sqlType: 'VARCHAR' },
  { name: 'initiator_ref', sqlType: 'VARCHAR' },
  { name: 'executor_ref', sqlType: 'VARCHAR' },
  { name: 'approver_ref', sqlType: 'VARCHAR' },
  { name: 'input_refs_json', sqlType: 'VARCHAR' },
  { name: 'output_refs_json', sqlType: 'VARCHAR' },
  { name: 'parent_event_id', sqlType: 'VARCHAR' },
  { name: 'correlation_id', sqlType: 'VARCHAR' },
  { name: 'summary', sqlType: 'VARCHAR' },
  { name: 'payload_json', sqlType: 'VARCHAR' },
  { name: 'runtime_json', sqlType: 'VARCHAR' },
] as const

function toDuckDbPath(fsPath: string): string {
  return fsPath.replaceAll('\\', '/')
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function verifyParquetMagic(bytes: Uint8Array): void {
  const len = bytes.byteLength
  const isPar1 = (offset: number): boolean =>
    bytes[offset] === 0x50
    && bytes[offset + 1] === 0x41
    && bytes[offset + 2] === 0x52
    && bytes[offset + 3] === 0x31

  if (len < 8 || !isPar1(0) || !isPar1(len - 4)) {
    throw new Error('PARQUET_EXPORT_INVALID: generated file does not have valid PAR1 magic bytes')
  }
}

async function writeRowsToParquetBytes(
  columns: readonly ParquetColumnSpec[],
  rows: readonly Readonly<Record<string, string | number | null>>[],
  fileName: string,
): Promise<Uint8Array> {
  const tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-parquet-'))
  const ndjsonPath = join(tempDir, 'rows.ndjson')
  const parquetPath = join(tempDir, fileName)

  try {
    await withDuckDbConnection(async (conn) => {
      if (rows.length === 0) {
        const colDefs = columns.map(col => `"${col.name}" ${col.sqlType}`).join(', ')
        await conn.run(`CREATE TEMP TABLE clinical_parquet_staging (${colDefs})`)
      } else {
        const ndjsonBody = `${rows.map(row => JSON.stringify(row)).join('\n')}\n`
        await writeFile(ndjsonPath, ndjsonBody, 'utf8')
        const columnsMapSql = columns
          .map(col => `${escapeSqlLiteral(col.name)}: ${escapeSqlLiteral(col.sqlType)}`)
          .join(', ')
        await conn.run(
          `CREATE TEMP TABLE clinical_parquet_staging AS SELECT * FROM read_json(${escapeSqlLiteral(toDuckDbPath(ndjsonPath))}, format='newline_delimited', columns={${columnsMapSql}})`,
        )
      }

      await conn.run(
        `COPY clinical_parquet_staging TO ${escapeSqlLiteral(toDuckDbPath(parquetPath))} (FORMAT PARQUET, COMPRESSION ZSTD)`,
      )
    }, { path: ':memory:' })

    const buffer = await readFile(parquetPath)
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    verifyParquetMagic(bytes)
    return bytes
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

export async function writeTimelineParquetBytes(
  events: readonly ClinicalTimelineEvent[],
): Promise<Uint8Array> {
  const rows = events.map(event => ({
    id: event.id,
    subject_id: event.subjectId,
    episode_id: event.episodeId ?? null,
    encounter_id: event.encounterId ?? null,
    stage: event.stage,
    category: event.category,
    occurred_at: event.occurredAt ?? null,
    recorded_at: event.recordedAt,
    available_at: event.availableAt ?? null,
    resource_ref: event.resourceRef,
    nature: event.nature,
    derivation: event.derivation,
    certainty: event.certainty,
    summary: event.summary,
    payload_json: event.payload !== undefined ? canonicalJsonStringify(event.payload) : null,
  }))
  return writeRowsToParquetBytes(TIMELINE_PARQUET_COLUMNS, rows, 'timeline.parquet')
}

export async function writeTrajectoryEventsParquetBytes(
  events: readonly TrajectoryEvent[],
): Promise<Uint8Array> {
  const rows = events.map(event => ({
    event_id: event.eventId,
    sequence: event.sequence,
    run_id: event.runId,
    workspace_id: event.workspaceId,
    epoch: event.epoch,
    patient_id: event.patientId ?? null,
    episode_id: event.episodeId ?? null,
    encounter_id: event.encounterId ?? null,
    kind: event.kind,
    occurred_at: event.occurredAt,
    recorded_at: event.recordedAt,
    actor_type: event.actor.type,
    actor_id: event.actor.id,
    actor_role_code: event.actor.roleCode ?? null,
    actor_label: event.actor.label ?? null,
    initiator_ref: event.initiatorRef ?? null,
    executor_ref: event.executorRef ?? null,
    approver_ref: event.approverRef ?? null,
    input_refs_json: canonicalJsonStringify(event.inputRefs),
    output_refs_json: canonicalJsonStringify(event.outputRefs),
    parent_event_id: event.parentEventId ?? null,
    correlation_id: event.correlationId ?? null,
    summary: event.summary ?? null,
    payload_json: event.payload !== undefined ? canonicalJsonStringify(event.payload) : null,
    runtime_json: event.runtime !== undefined ? canonicalJsonStringify(event.runtime) : null,
  }))
  return writeRowsToParquetBytes(TRAJECTORY_EVENTS_PARQUET_COLUMNS, rows, 'events.parquet')
}
