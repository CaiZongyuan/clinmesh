import {
  artifactRemoteConfigSchema,
  assetCategorySchema,
  clinMeshAssetManifestSchema,
  dataClassificationSchema,
  packKindSchema,
  safeSingleSegmentIdSchema,
} from '@clinmesh/contracts/data-foundation'
import { Command } from 'commander'
import { z } from 'zod'

type SuccessWriter = (data: unknown, metadata?: Record<string, unknown>) => void

export interface DataCommandBridge {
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

const catalogAssetRecordSchema = z.object({
  assetId: z.string(),
  version: z.string(),
  manifest: clinMeshAssetManifestSchema,
  registeredAt: z.string(),
}).passthrough()

const catalogAssetListResponseSchema = z.object({
  items: z.array(catalogAssetRecordSchema),
  total: z.number().int().nonnegative(),
}).passthrough()

const catalogAssetInspectResponseSchema = z.object({
  asset: catalogAssetRecordSchema,
  contracts: z.array(z.unknown()),
  upstreamLineage: z.object({
    rootAssetId: z.string(),
    direction: z.literal('upstream'),
    nodes: z.array(z.string()),
    edges: z.array(z.unknown()),
  }).passthrough(),
  downstreamLineage: z.object({
    rootAssetId: z.string(),
    direction: z.literal('downstream'),
    nodes: z.array(z.string()),
    edges: z.array(z.unknown()),
  }).passthrough(),
  validationRuns: z.array(z.unknown()),
  activeScopes: z.array(z.unknown()),
}).passthrough()

const catalogAssetSchemaResponseSchema = z.object({
  assetId: z.string(),
  version: z.string(),
  schemaVersion: z.string(),
  category: assetCategorySchema,
  classification: dataClassificationSchema,
  storageFormat: z.string(),
  contractSchemaId: z.string().optional(),
  columns: z.array(z.unknown()),
  contracts: z.array(z.unknown()),
}).passthrough()

const catalogSyncResponseSchema = z.object({
  registeredCount: z.number().int().nonnegative(),
  assets: z.array(clinMeshAssetManifestSchema),
  missingRuntimeFiles: z.array(z.string()),
}).passthrough()

const packListResponseSchema = z.object({
  installed: z.array(z.unknown()),
  active: z.array(z.unknown()),
  workspaceDeclarative: z.array(z.unknown()),
}).passthrough()

const packVerifyResponseSchema = z.object({
  packId: z.string(),
  version: z.string(),
  valid: z.boolean(),
  verifiedPayloadFiles: z.number().int().nonnegative(),
  verifiedMediaBlobs: z.number().int().nonnegative(),
  errors: z.array(z.string()),
}).passthrough()

const packActivationResponseSchema = z.object({
  activation: z.object({
    scope: z.string(),
    packKind: packKindSchema,
    packId: z.string(),
    version: z.string(),
    status: z.string(),
  }).passthrough(),
  effectiveFor: z.string(),
}).passthrough()

const packSwitchResponseSchema = z.object({
  activated: z.object({
    scope: z.string(),
    packKind: packKindSchema,
    packId: z.string(),
    version: z.string(),
    status: z.string(),
  }).passthrough(),
  supersededPacks: z.array(z.unknown()),
  effectiveFor: z.string(),
}).passthrough()

const remoteListResponseSchema = z.object({
  items: z.array(z.object({
    remote: artifactRemoteConfigSchema,
    hasCredentials: z.boolean(),
    redactedCredentials: z.unknown().optional(),
  }).passthrough()),
  total: z.number().int().nonnegative(),
}).passthrough()

const remoteDiscoverResponseSchema = z.object({
  items: z.array(z.object({
    remoteId: z.string(),
    packId: z.string(),
    version: z.string(),
    packKind: packKindSchema,
    installed: z.boolean(),
  }).passthrough()),
  total: z.number().int().nonnegative(),
}).passthrough()

const remotePushResponseSchema = z.object({
  remoteId: z.string(),
  packId: z.string(),
  version: z.string(),
  packKind: z.string(),
  assetId: z.string(),
}).passthrough()

const remotePullResponseSchema = z.object({
  packId: z.string(),
  version: z.string(),
  packKind: packKindSchema,
  installDir: z.string(),
  registered: z.boolean(),
}).passthrough()

const packExportResponseSchema = z.object({
  packId: z.string(),
  version: z.string(),
  packKind: packKindSchema,
  outputDir: z.string(),
  manifestSha256: z.string(),
  verifiedFileCount: z.number().int().nonnegative(),
}).passthrough()

const packImportResponseSchema = z.object({
  packId: z.string(),
  version: z.string(),
  packKind: packKindSchema,
  installDir: z.string(),
  registered: z.boolean(),
}).passthrough()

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

export function registerDataCommands(program: Command, bridge: DataCommandBridge): void {
  const dataCmd = program
    .command('data')
    .description('Manage the unified ClinMesh data catalog, declarative packs, and artifact remotes')

  dataCmd
    .command('list')
    .description('List registered catalog assets across all asset classes')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .option('--category <category>', 'Filter by asset category')
    .option('--classification <classification>', 'Filter by data classification')
    .option('--pack-kind <kind>', 'Filter by pack kind')
    .option('--query <text>', 'Full-text filter on asset ID, title, or description')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data list')
      const opts = z.object({
        profile: z.string().min(1),
        category: assetCategorySchema.optional(),
        classification: dataClassificationSchema.optional(),
        packKind: packKindSchema.optional(),
        query: z.string().trim().min(1).max(200).optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/data/v1/catalog/assets', {
        category: opts.category,
        classification: opts.classification,
        packKind: opts.packKind,
        query: opts.query,
      })
      const result = await bridge.humanQuery(
        opts.profile,
        'data.catalog.list',
        path,
        catalogAssetListResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  dataCmd
    .command('inspect')
    .description('Inspect one catalog asset with contracts, lineage, validation runs, and active scopes')
    .argument('<asset-id>', 'Catalog asset ID')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .option('--pack-version <version>', 'Specific asset version to inspect')
    .option('--version <version>', 'Specific asset version to inspect')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data inspect')
      const assetId = safeSingleSegmentIdSchema.parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
        packVersion: z.string().trim().min(1).max(128).optional(),
        version: z.string().trim().min(1).max(128).optional(),
      }).parse(invoked.opts())
      const version = opts.version ?? opts.packVersion
      const path = buildQueryPath(
        `/api/data/v1/catalog/assets/${encodeURIComponent(assetId)}`,
        { version },
      )
      const result = await bridge.humanQuery(
        opts.profile,
        'data.catalog.inspect',
        path,
        catalogAssetInspectResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  dataCmd
    .command('schema')
    .description('Read schema, contract, and column metadata for a catalog asset')
    .argument('<asset-id>', 'Catalog asset ID')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .option('--pack-version <version>', 'Specific asset version')
    .option('--version <version>', 'Specific asset version')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data schema')
      const assetId = safeSingleSegmentIdSchema.parse(args[0])
      const opts = z.object({
        profile: z.string().min(1),
        packVersion: z.string().trim().min(1).max(128).optional(),
        version: z.string().trim().min(1).max(128).optional(),
      }).parse(invoked.opts())
      const version = opts.version ?? opts.packVersion
      const path = buildQueryPath(
        `/api/data/v1/catalog/assets/${encodeURIComponent(assetId)}/schema`,
        { version },
      )
      const result = await bridge.humanQuery(
        opts.profile,
        'data.catalog.schema',
        path,
        catalogAssetSchemaResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  dataCmd
    .command('sync')
    .description('Synchronize Zone 1 manifests and workspace assets into DataCatalogStore')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data sync')
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.catalog.sync',
        '/api/data/v1/catalog/sync',
        {},
        catalogSyncResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  // ── clinmesh data pack ──────────────────────────────────────────────────────

  const packCmd = dataCmd.command('pack').description('Manage declarative data packs and workspace activations')

  packCmd
    .command('list')
    .description('List installed, active, and workspace declarative packs')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .option('--scope <scope>', 'Filter active bindings by scope')
    .option('--pack-kind <kind>', 'Filter by pack kind')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack list')
      const opts = z.object({
        profile: z.string().min(1),
        scope: z.string().trim().min(1).optional(),
        packKind: packKindSchema.optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/data/v1/packs', {
        scope: opts.scope,
        packKind: opts.packKind,
      })
      const result = await bridge.humanQuery(
        opts.profile,
        'data.pack.list',
        path,
        packListResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('verify')
    .description('Verify checksums and schema integrity for a pack')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--pack-id <id>', 'Pack ID')
    .requiredOption('--version <version>', 'Pack version')
    .option('--verify-media-blobs', 'Also verify referenced content-addressed media blobs')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack verify')
      const opts = z.object({
        profile: z.string().min(1),
        packId: safeSingleSegmentIdSchema,
        version: safeSingleSegmentIdSchema,
        verifyMediaBlobs: z.boolean().optional(),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.verify',
        '/api/data/v1/packs/verify',
        {
          packId: opts.packId,
          version: opts.version,
          ...(opts.verifyMediaBlobs === true ? { verifyMediaBlobs: true } : {}),
        },
        packVerifyResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('activate')
    .description('Activate a verified pack for the target workspace scope (applies on next Epoch)')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--pack-kind <kind>', 'Pack kind')
    .requiredOption('--pack-id <id>', 'Pack ID')
    .requiredOption('--version <version>', 'Pack version')
    .option('--scope <scope>', 'Activation scope (default: workspace:workspace-demo)')
    .option('--pack-dir <dir>', 'Optional local declarative hospital pack directory')
    .option('--notes <notes>', 'Optional activation audit notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack activate')
      const opts = z.object({
        profile: z.string().min(1),
        packKind: packKindSchema,
        packId: safeSingleSegmentIdSchema,
        version: safeSingleSegmentIdSchema,
        scope: z.string().trim().min(1).optional(),
        packDir: z.string().trim().min(1).optional(),
        notes: z.string().trim().min(1).optional(),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.activate',
        '/api/data/v1/packs/activate',
        {
          packKind: opts.packKind,
          packId: opts.packId,
          version: opts.version,
          ...(opts.scope === undefined ? {} : { scope: opts.scope }),
          ...(opts.packDir === undefined ? {} : { packDir: opts.packDir }),
          ...(opts.notes === undefined ? {} : { notes: opts.notes }),
        },
        packActivationResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('switch')
    .description('Switch the active workspace pack cleanly without mutating existing Epochs')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--pack-kind <kind>', 'Pack kind')
    .requiredOption('--pack-id <id>', 'Pack ID')
    .requiredOption('--version <version>', 'Pack version')
    .option('--scope <scope>', 'Activation scope (default: workspace:workspace-demo)')
    .option('--pack-dir <dir>', 'Optional local declarative hospital pack directory')
    .option('--notes <notes>', 'Optional switch audit notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack switch')
      const opts = z.object({
        profile: z.string().min(1),
        packKind: packKindSchema,
        packId: safeSingleSegmentIdSchema,
        version: safeSingleSegmentIdSchema,
        scope: z.string().trim().min(1).optional(),
        packDir: z.string().trim().min(1).optional(),
        notes: z.string().trim().min(1).optional(),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.switch',
        '/api/data/v1/packs/switch',
        {
          packKind: opts.packKind,
          packId: opts.packId,
          version: opts.version,
          ...(opts.scope === undefined ? {} : { scope: opts.scope }),
          ...(opts.packDir === undefined ? {} : { packDir: opts.packDir }),
          ...(opts.notes === undefined ? {} : { notes: opts.notes }),
        },
        packSwitchResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('rollback')
    .description('Roll back an active workspace pack to its previous version')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--pack-kind <kind>', 'Pack kind')
    .requiredOption('--pack-id <id>', 'Pack ID')
    .option('--scope <scope>', 'Activation scope (default: workspace:workspace-demo)')
    .option('--target-version <version>', 'Explicit rollback target version')
    .option('--notes <notes>', 'Optional rollback audit notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack rollback')
      const opts = z.object({
        profile: z.string().min(1),
        packKind: packKindSchema,
        packId: safeSingleSegmentIdSchema,
        scope: z.string().trim().min(1).optional(),
        targetVersion: safeSingleSegmentIdSchema.optional(),
        notes: z.string().trim().min(1).optional(),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.rollback',
        '/api/data/v1/packs/rollback',
        {
          packKind: opts.packKind,
          packId: opts.packId,
          ...(opts.scope === undefined ? {} : { scope: opts.scope }),
          ...(opts.targetVersion === undefined ? {} : { targetVersion: opts.targetVersion }),
          ...(opts.notes === undefined ? {} : { notes: opts.notes }),
        },
        packActivationResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('push')
    .description('Push a verified local pack bundle to a registered artifact remote')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--remote-id <id>', 'Target remote ID')
    .option('--bundle-dir <dir>', 'Local bundle directory to push')
    .option('--pack-id <id>', 'Installed or workspace pack ID to push')
    .option('--version <version>', 'Pack version to push')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack push')
      const opts = z.object({
        profile: z.string().min(1),
        remoteId: safeSingleSegmentIdSchema,
        bundleDir: z.string().trim().min(1).optional(),
        packId: safeSingleSegmentIdSchema.optional(),
        version: safeSingleSegmentIdSchema.optional(),
      }).refine(
        value => value.bundleDir !== undefined || (value.packId !== undefined && value.version !== undefined),
        { message: 'Provide --bundle-dir or both --pack-id and --version' },
      ).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.push',
        `/api/data/v1/remotes/${encodeURIComponent(opts.remoteId)}/push`,
        {
          ...(opts.bundleDir === undefined ? {} : { bundleDir: opts.bundleDir }),
          ...(opts.packId === undefined ? {} : { packId: opts.packId }),
          ...(opts.version === undefined ? {} : { version: opts.version }),
        },
        remotePushResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('pull')
    .description('Pull and install a pack from a registered artifact remote')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--remote-id <id>', 'Source remote ID')
    .requiredOption('--pack-id <id>', 'Pack ID to pull')
    .requiredOption('--version <version>', 'Pack version to pull')
    .option('--download-media', 'Also download referenced content-addressed media blobs')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack pull')
      const opts = z.object({
        profile: z.string().min(1),
        remoteId: safeSingleSegmentIdSchema,
        packId: safeSingleSegmentIdSchema,
        version: safeSingleSegmentIdSchema,
        downloadMedia: z.boolean().optional(),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.pull',
        `/api/data/v1/remotes/${encodeURIComponent(opts.remoteId)}/pull`,
        {
          packId: opts.packId,
          version: opts.version,
          ...(opts.downloadMedia === true ? { downloadMedia: true } : {}),
        },
        remotePullResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('export')
    .description('Export a verified local pack into a portable clinmesh.pack.v1 bundle directory')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--pack-id <id>', 'Pack ID to export')
    .requiredOption('--version <version>', 'Pack version to export')
    .requiredOption('--output-dir <dir>', 'Target dedicated subdirectory under runtime .data/ (never Zone 1 data/, .data/ root, or protected stores like packs/blobs/lake)')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack export')
      const opts = z.object({
        profile: z.string().min(1),
        packId: safeSingleSegmentIdSchema,
        version: safeSingleSegmentIdSchema,
        outputDir: z.string().trim().min(1),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.export',
        '/api/data/v1/packs/export',
        {
          packId: opts.packId,
          version: opts.version,
          outputDir: opts.outputDir,
        },
        packExportResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  packCmd
    .command('import')
    .description('Verify and atomically install a portable clinmesh.pack.v1 bundle directory into the local catalog')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--bundle-dir <dir>', 'Source local bundle directory (must stay within data/ or .data/)')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data pack import')
      const opts = z.object({
        profile: z.string().min(1),
        bundleDir: z.string().trim().min(1),
      }).parse(invoked.opts())
      const result = await bridge.humanMutation(
        opts.profile,
        'data.pack.import',
        '/api/data/v1/packs/import',
        {
          bundleDir: opts.bundleDir,
        },
        packImportResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  // ── clinmesh data remote ────────────────────────────────────────────────────

  const remoteCmd = dataCmd.command('remote').description('Inspect configured artifact remotes and discover remote packs')

  remoteCmd
    .command('list')
    .description('List registered artifact remotes with redacted credential status')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data remote list')
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await bridge.humanQuery(
        opts.profile,
        'data.remote.list',
        '/api/data/v1/remotes',
        remoteListResponseSchema,
      )
      bridge.writeSuccess(result)
    })

  remoteCmd
    .command('discover')
    .description('Discover available packs on a registered artifact remote')
    .argument('[remote-id]', 'Remote ID (or pass --remote-id)')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .option('--remote-id <id>', 'Remote ID')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'data remote discover')
      const positionalRemoteId = typeof args[0] === 'string' ? args[0] : undefined
      const rawOpts = invoked.opts<{ profile?: string; remoteId?: string }>()
      const opts = z.object({
        profile: z.string().min(1),
        remoteId: safeSingleSegmentIdSchema,
      }).parse({
        profile: rawOpts.profile,
        remoteId: rawOpts.remoteId ?? positionalRemoteId,
      })
      const result = await bridge.humanQuery(
        opts.profile,
        'data.remote.discover',
        `/api/data/v1/remotes/${encodeURIComponent(opts.remoteId)}/packs`,
        remoteDiscoverResponseSchema,
      )
      bridge.writeSuccess(result)
    })
}
