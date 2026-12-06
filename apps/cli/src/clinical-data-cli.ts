import {
  exportTrajectoryRequestSchema,
  trajectoryDetailSchema,
  trajectoryListResponseSchema,
} from '@clinmesh/contracts/clinical-trajectory'
import {
  dataClassificationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
} from '@clinmesh/contracts/data-foundation'
import { dataNatureSchema } from '@clinmesh/contracts/data-policy'
import {
  exportPatientRecordRequestSchema,
  patientRecordListResponseSchema,
  patientRecordSnapshotDetailSchema,
} from '@clinmesh/contracts/patient-record'
import { Command } from 'commander'
import { z } from 'zod'

type SuccessWriter = (data: unknown, metadata?: Record<string, unknown>) => void

export interface ClinicalDataCommandBridge {
  readonly humanQuery: <Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    schema: Schema,
  ) => Promise<z.infer<Schema>>
  readonly humanMutation: <Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    body: unknown,
    schema: Schema,
  ) => Promise<z.infer<Schema>>
  readonly writeSuccess: SuccessWriter
}

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

function buildQueryPath(basePath: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) {
      search.set(key, value)
    }
  }
  const query = search.toString()
  return query.length > 0 ? `${basePath}?${query}` : basePath
}

function ensureSubcommand(parent: Command, name: string, description: string): Command {
  const existing = parent.commands.find(cmd => cmd.name() === name)
  if (existing !== undefined) return existing
  return parent.command(name).description(description)
}

export function registerClinicalDataCommands(
  program: Command,
  deps: ClinicalDataCommandBridge,
): void {
  const clinicalCmd = ensureSubcommand(
    program,
    'clinical',
    'Export and inspect immutable Patient Record Snapshots and Collaboration Trajectories',
  )

  // ── clinmesh clinical records ──────────────────────────────────────────────

  const recordsCmd = ensureSubcommand(
    clinicalCmd,
    'records',
    'List, export, and inspect immutable Patient Record Snapshot v1 packages',
  )

  recordsCmd
    .command('list')
    .description('List cross-Epoch published Patient Record Snapshots for the workspace')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .option('--patient-id <id>', 'Filter by patient ID')
    .option('--encounter-id <id>', 'Filter by encounter ID')
    .option('--source-epoch <epoch>', 'Filter by source Epoch')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical records list')
      const opts = z.object({
        profile: z.string().min(1),
        patientId: z.string().trim().min(1).max(256).optional(),
        encounterId: z.string().trim().min(1).max(256).optional(),
        sourceEpoch: z.string().trim().min(1).max(128).optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/clinical-data/v1/records', {
        patientId: opts.patientId,
        encounterId: opts.encounterId,
        sourceEpoch: opts.sourceEpoch,
      })
      const result = await deps.humanQuery(
        opts.profile,
        'clinical-data.records.list',
        path,
        patientRecordListResponseSchema,
      )
      deps.writeSuccess(result)
    })

  recordsCmd
    .command('export')
    .description('Project and export an immutable clinmesh.patient-record.v1 snapshot')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .requiredOption('--patient-id <id>', 'Target patient logical ID')
    .option('--encounter-id <id>', 'Optional encounter logical ID filter')
    .option('--epoch <epoch>', 'Optional source Epoch override')
    .option('--nature <nature>', 'Data nature (observed | simulated | mixed | reference)')
    .option('--classification <classification>', 'Data classification')
    .option('--version <version>', 'Explicit snapshot asset version')
    .option('--deid-method <method>', 'De-identification attestation method (required for de-identified exports)')
    .option('--deid-attested-by <actor>', 'De-identification attester identifier')
    .option('--deid-no-direct-ids', 'Attest that no direct identifiers remain in exported payload')
    .option('--deid-notes <notes>', 'Optional de-identification notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical records export')
      const opts = z.object({
        profile: z.string().min(1),
        patientId: z.string().trim().min(1).max(256),
        encounterId: z.string().trim().min(1).max(256).optional(),
        epoch: z.string().trim().min(1).max(128).optional(),
        nature: dataNatureSchema.optional(),
        classification: dataClassificationSchema.optional(),
        version: safeSingleSegmentVersionSchema.optional(),
        deidMethod: z.string().trim().min(1).max(256).optional(),
        deidAttestedBy: z.string().trim().min(1).max(256).optional(),
        deidNoDirectIds: z.boolean().optional(),
        deidNotes: z.string().trim().max(2_000).optional(),
      }).parse(invoked.opts())
      const deidentification = opts.deidMethod !== undefined
        ? {
            method: opts.deidMethod,
            ...(opts.deidAttestedBy !== undefined ? { attestedBy: opts.deidAttestedBy } : {}),
            noDirectIdentifiers: opts.deidNoDirectIds === true,
            ...(opts.deidNotes !== undefined ? { notes: opts.deidNotes } : {}),
          }
        : undefined
      const body = exportPatientRecordRequestSchema.parse({
        patientId: opts.patientId,
        ...(opts.encounterId !== undefined ? { encounterId: opts.encounterId } : {}),
        ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
        ...(opts.nature !== undefined ? { nature: opts.nature } : {}),
        ...(opts.classification !== undefined ? { classification: opts.classification } : {}),
        ...(opts.version !== undefined ? { version: opts.version } : {}),
        ...(deidentification !== undefined ? { deidentification } : {}),
      })
      const result = await deps.humanMutation(
        opts.profile,
        'clinical-data.records.export',
        '/api/clinical-data/v1/records/export',
        body,
        patientRecordSnapshotDetailSchema,
      )
      deps.writeSuccess(result)
    })

  recordsCmd
    .command('inspect')
    .description('Inspect manifest, timeline, and counts of a published Patient Record Snapshot')
    .argument('<exportId>', 'Export snapshot ID')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical records inspect')
      const exportId = safeSingleSegmentIdSchema.parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'clinical-data.records.inspect',
        `/api/clinical-data/v1/records/${encodeURIComponent(exportId)}`,
        patientRecordSnapshotDetailSchema,
      )
      deps.writeSuccess(result)
    })

  // ── clinmesh clinical traces ───────────────────────────────────────────────

  const tracesCmd = ensureSubcommand(
    clinicalCmd,
    'traces',
    'List, export, and inspect immutable Collaboration Trajectory v1 projections',
  )

  tracesCmd
    .command('list')
    .description('List cross-Epoch published Collaboration Trajectories for the workspace')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .option('--run-id <id>', 'Filter by scenario run ID')
    .option('--patient-id <id>', 'Filter by patient ID')
    .option('--encounter-id <id>', 'Filter by encounter ID')
    .option('--source-epoch <epoch>', 'Filter by source Epoch')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical traces list')
      const opts = z.object({
        profile: z.string().min(1),
        runId: z.string().trim().min(1).max(256).optional(),
        patientId: z.string().trim().min(1).max(256).optional(),
        encounterId: z.string().trim().min(1).max(256).optional(),
        sourceEpoch: z.string().trim().min(1).max(128).optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/clinical-data/v1/trajectories', {
        runId: opts.runId,
        patientId: opts.patientId,
        encounterId: opts.encounterId,
        sourceEpoch: opts.sourceEpoch,
      })
      const result = await deps.humanQuery(
        opts.profile,
        'clinical-data.traces.list',
        path,
        trajectoryListResponseSchema,
      )
      deps.writeSuccess(result)
    })

  tracesCmd
    .command('export')
    .description('Project and export an immutable clinmesh.trajectory.v1 collaboration trace')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .option('--run-id <id>', 'Scenario run ID')
    .option('--encounter-id <id>', 'Encounter logical ID')
    .option('--patient-id <id>', 'Patient logical ID')
    .option('--session-id <id>', 'Agent session ID')
    .option('--epoch <epoch>', 'Optional source Epoch override')
    .option('--link-record <exportId>', 'Link exported trajectory to a published Patient Record Snapshot export ID')
    .option('--nature <nature>', 'Data nature (observed | simulated | mixed | reference)')
    .option('--classification <classification>', 'Data classification')
    .option('--version <version>', 'Explicit trajectory asset version')
    .option('--deid-method <method>', 'De-identification attestation method (required for de-identified exports)')
    .option('--deid-attested-by <actor>', 'De-identification attester identifier')
    .option('--deid-no-direct-ids', 'Attest that no direct identifiers remain in exported payload')
    .option('--deid-notes <notes>', 'Optional de-identification notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical traces export')
      const opts = z.object({
        profile: z.string().min(1),
        runId: z.string().trim().min(1).max(256).optional(),
        encounterId: z.string().trim().min(1).max(256).optional(),
        patientId: z.string().trim().min(1).max(256).optional(),
        sessionId: z.string().trim().min(1).max(256).optional(),
        epoch: z.string().trim().min(1).max(128).optional(),
        linkRecord: z.string().trim().min(1).max(256).optional(),
        nature: dataNatureSchema.optional(),
        classification: dataClassificationSchema.optional(),
        version: safeSingleSegmentVersionSchema.optional(),
        deidMethod: z.string().trim().min(1).max(256).optional(),
        deidAttestedBy: z.string().trim().min(1).max(256).optional(),
        deidNoDirectIds: z.boolean().optional(),
        deidNotes: z.string().trim().max(2_000).optional(),
      }).parse(invoked.opts())
      const deidentification = opts.deidMethod !== undefined
        ? {
            method: opts.deidMethod,
            ...(opts.deidAttestedBy !== undefined ? { attestedBy: opts.deidAttestedBy } : {}),
            noDirectIdentifiers: opts.deidNoDirectIds === true,
            ...(opts.deidNotes !== undefined ? { notes: opts.deidNotes } : {}),
          }
        : undefined
      const body = exportTrajectoryRequestSchema.parse({
        ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
        ...(opts.encounterId !== undefined ? { encounterId: opts.encounterId } : {}),
        ...(opts.patientId !== undefined ? { patientId: opts.patientId } : {}),
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
        ...(opts.linkRecord !== undefined ? { patientRecordExportId: opts.linkRecord } : {}),
        ...(opts.nature !== undefined ? { nature: opts.nature } : {}),
        ...(opts.classification !== undefined ? { classification: opts.classification } : {}),
        ...(opts.version !== undefined ? { version: opts.version } : {}),
        ...(deidentification !== undefined ? { deidentification } : {}),
      })
      const result = await deps.humanMutation(
        opts.profile,
        'clinical-data.traces.export',
        '/api/clinical-data/v1/trajectories/export',
        body,
        trajectoryDetailSchema,
      )
      deps.writeSuccess(result)
    })

  tracesCmd
    .command('inspect')
    .description('Inspect manifest and redacted events of a published Collaboration Trajectory')
    .argument('<exportId>', 'Trajectory export ID')
    .requiredOption('--profile <name>', 'Human clinician or administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'clinical traces inspect')
      const exportId = safeSingleSegmentIdSchema.parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'clinical-data.traces.inspect',
        `/api/clinical-data/v1/trajectories/${encodeURIComponent(exportId)}`,
        trajectoryDetailSchema,
      )
      deps.writeSuccess(result)
    })
}
