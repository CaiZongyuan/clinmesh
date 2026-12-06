import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  cancelComputeJobResponseSchema,
  computeJobKindSchema,
  computeJobLogBatchSchema,
  computeJobSpecSchema,
  computeJobStatusSchema,
  computeLogStreamSchema,
  computeProviderKindSchema,
  computeProvidersResponseSchema,
  getComputeJobResponseSchema,
  listComputeJobsResponseSchema,
  publishComputeJobResponseSchema,
  submitComputeJobResponseSchema,
} from '@clinmesh/contracts/compute-job'
import { Command } from 'commander'
import { z } from 'zod'

type SuccessWriter = (data: unknown, metadata?: Record<string, unknown>) => void

export interface ComputeCommandBridge {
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
  readonly readStructuredInput?: (source: string) => Promise<unknown>
  readonly readStdin?: () => Promise<string>
  readonly writeSuccess: SuccessWriter
  readonly cwd?: string
}

const MAX_SPEC_INPUT_BYTES = 1_048_576

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) throw new Error(`Missing ${name} command context`)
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

async function defaultReadStdin(): Promise<string> {
  let content = ''
  let bytes = 0
  for await (const chunk of process.stdin) {
    const text = String(chunk)
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_SPEC_INPUT_BYTES) {
      throw new Error('--input exceeds the 1 MiB limit')
    }
    content += text
  }
  return content
}

async function readComputeSpecInput(source: string, bridge: ComputeCommandBridge): Promise<unknown> {
  if (bridge.readStructuredInput !== undefined) {
    return bridge.readStructuredInput(source)
  }

  let content: string
  if (source === '-') {
    content = await (bridge.readStdin ?? defaultReadStdin)()
  } else {
    if (!source.startsWith('@')) {
      throw new Error('--input must be @<workspace-path> or -')
    }
    const cwd = bridge.cwd ?? process.cwd()
    const targetPath = resolve(cwd, source.slice(1))
    const rel = relative(cwd, targetPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('--input path must resolve to a file inside the current workspace')
    }
    const [realCwd, realTarget] = await Promise.all([realpath(cwd), realpath(targetPath)])
    const realRel = relative(realCwd, realTarget)
    if (realRel === '' || realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('--input path must resolve to a file inside the current workspace')
    }
    const info = await stat(realTarget)
    if (!info.isFile()) {
      throw new Error('--input must resolve to a regular file')
    }
    if (info.size > MAX_SPEC_INPUT_BYTES) {
      throw new Error('--input exceeds the 1 MiB limit')
    }
    content = await readFile(realTarget, 'utf8')
  }

  if (Buffer.byteLength(content, 'utf8') > MAX_SPEC_INPUT_BYTES) {
    throw new Error('--input exceeds the 1 MiB limit')
  }
  const parsed: unknown = JSON.parse(content)
  return parsed
}

/**
 * Registers the `clinmesh compute` subcommand group on the root Commander program:
 * - `clinmesh compute providers`
 * - `clinmesh compute submit --input @<file>`
 * - `clinmesh compute list`
 * - `clinmesh compute status <jobId>`
 * - `clinmesh compute logs <jobId> [--cursor <n>]`
 * - `clinmesh compute cancel <jobId>`
 * - `clinmesh compute publish <jobId>`
 */
export function registerComputeCommands(program: Command, deps: ComputeCommandBridge): void {
  const computeCmd = program
    .command('compute')
    .description('Manage ClinMesh Compute Jobs, providers, logs, cancellation, and verified catalog publication')

  computeCmd
    .command('providers')
    .description('List available compute providers and workspace trust profile')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute providers')
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'compute.providers.list',
        '/api/compute/v1/providers',
        computeProvidersResponseSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('submit')
    .description('Submit a clinmesh.job.v1 Compute Job from a JSON file (@<file>) or stdin (-)')
    .requiredOption('--input <source>', 'Job spec JSON source (@<file> or -)')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--wait', 'Wait for job completion before returning')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute submit')
      const opts = z.object({
        profile: z.string().min(1),
        input: z.string().min(1),
        wait: z.boolean().optional(),
      }).parse(invoked.opts())
      const rawInput = await readComputeSpecInput(opts.input, deps)
      const spec = computeJobSpecSchema.parse(rawInput)
      const path = buildQueryPath('/api/compute/v1/jobs', {
        wait: opts.wait === true ? 'true' : undefined,
      })
      const result = await deps.humanMutation(
        opts.profile,
        'compute.job.submit',
        path,
        spec,
        submitComputeJobResponseSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('list')
    .description('List workspace Compute Jobs')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--status <status>', 'Filter by job status')
    .option('--kind <kind>', 'Filter by job kind')
    .option('--provider-kind <provider>', 'Filter by compute provider kind')
    .option('--limit <n>', 'Maximum number of jobs to return')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute list')
      const opts = z.object({
        profile: z.string().min(1),
        status: computeJobStatusSchema.optional(),
        kind: computeJobKindSchema.optional(),
        providerKind: computeProviderKindSchema.optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/compute/v1/jobs', {
        status: opts.status,
        kind: opts.kind,
        providerKind: opts.providerKind,
        limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      })
      const result = await deps.humanQuery(
        opts.profile,
        'compute.job.list',
        path,
        listComputeJobsResponseSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('status')
    .description('Inspect Compute Job status, verification report, and execution attempts')
    .argument('<jobId>', 'Compute Job ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute status')
      const jobId = z.string().trim().min(1).max(128).parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'compute.job.status',
        `/api/compute/v1/jobs/${encodeURIComponent(jobId)}`,
        getComputeJobResponseSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('logs')
    .description('Stream paginated logs for a Compute Job')
    .argument('<jobId>', 'Compute Job ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--cursor <n>', 'Starting log line offset', '0')
    .option('--limit <n>', 'Maximum number of lines per batch', '200')
    .option('--stream <stream>', 'Log stream (combined|stdout|stderr)', 'combined')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute logs')
      const jobId = z.string().trim().min(1).max(128).parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
        cursor: z.coerce.number().int().nonnegative(),
        limit: z.coerce.number().int().min(1).max(1_000),
        stream: computeLogStreamSchema,
      }).parse(invoked.opts())
      const path = buildQueryPath(
        `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/logs`,
        {
          cursor: String(opts.cursor),
          limit: String(opts.limit),
          stream: opts.stream,
        },
      )
      const result = await deps.humanQuery(
        opts.profile,
        'compute.job.logs',
        path,
        computeJobLogBatchSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('cancel')
    .description('Cancel a queued or running Compute Job')
    .argument('<jobId>', 'Compute Job ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute cancel')
      const jobId = z.string().trim().min(1).max(128).parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanMutation(
        opts.profile,
        'compute.job.cancel',
        `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
        {},
        cancelComputeJobResponseSchema,
      )
      deps.writeSuccess(result)
    })

  computeCmd
    .command('publish')
    .description('Publish verified Compute Job outputs into BlobStore and Data Catalog with Data Lineage')
    .argument('<jobId>', 'Compute Job ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--overwrite', 'Allow administrator to overwrite an existing asset version in Data Catalog')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'compute publish')
      const jobId = z.string().trim().min(1).max(128).parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
        overwrite: z.boolean().optional(),
      }).parse(invoked.opts())
      const result = await deps.humanMutation(
        opts.profile,
        'compute.job.publish',
        `/api/compute/v1/jobs/${encodeURIComponent(jobId)}/publish`,
        opts.overwrite === true ? { overwriteExisting: true } : {},
        publishComputeJobResponseSchema,
      )
      deps.writeSuccess(result)
    })
}
