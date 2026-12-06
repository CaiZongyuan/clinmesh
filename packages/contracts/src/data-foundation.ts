import { z } from 'zod'
import {
  dataNatureSchema,
  dataUsagePolicySchema,
  fieldDerivationSchema,
  type DataNature,
  type DataUsagePolicy,
  type FieldDerivation,
} from './data-policy.ts'

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-character SHA-256 hex digest')

const RESERVED_SINGLE_SEGMENTS = new Set(['.', '..', '.staging', '.backup'])

export function isSafeSingleSegmentId(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false
  if (RESERVED_SINGLE_SEGMENTS.has(value)) return false
  if (
    value.includes('/')
    || value.includes('\\')
    || value.includes('\0')
    || value.includes('..')
  ) {
    return false
  }
  if (/^[A-Za-z]:/.test(value)) return false
  return true
}

export const safeSingleSegmentIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(isSafeSingleSegmentId, {
    message: 'Identifier must be a single path-safe segment (no "/", "\\", "..", null bytes, or reserved names ".", "..", ".staging", ".backup")',
  })

export const safeSingleSegmentVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(isSafeSingleSegmentId, {
    message: 'Version must be a single path-safe segment (no "/", "\\", "..", null bytes, or reserved names ".", "..", ".staging", ".backup")',
  })

export function isSafeRelativePosixPath(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  if (value.includes('\\') || value.includes('\0')) return false
  if (/^[A-Za-z]:/.test(value)) return false
  const segments = value.split('/')
  if (segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    return false
  }
  return true
}

export const safeRelativePosixPathSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine(isSafeRelativePosixPath, {
    message: 'Path must be a normalized relative POSIX path without leading "/", "\\", "..", or drive prefix',
  })

function createSafeRemoteUrlSchema(
  allowedProtocols: readonly ('http:' | 'https:')[] = ['http:', 'https:'],
) {
  return z.string().url().superRefine((raw, ctx) => {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid remote URL' })
      return
    }
    if (!allowedProtocols.includes(parsed.protocol as 'http:' | 'https:')) {
      ctx.addIssue({
        code: 'custom',
        message: `Remote URL protocol "${parsed.protocol}" is not permitted (allowed: ${allowedProtocols.join(', ')})`,
      })
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Remote URL must not contain embedded username or password credentials',
      })
    }
  })
}

export const httpOrHttpsRemoteUrlSchema = createSafeRemoteUrlSchema(['http:', 'https:'])
export const httpsOnlyRemoteUrlSchema = createSafeRemoteUrlSchema(['https:'])

export function isValidHuggingFaceRepoId(value: string): boolean {
  const parts = value.split('/')
  if (parts.length !== 2) return false
  const owner = parts[0]!
  const name = parts[1]!
  const segmentRe = /^[A-Za-z0-9._-]+$/
  if (!segmentRe.test(owner) || !segmentRe.test(name)) return false
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return false
  if (owner.includes('..') || name.includes('..')) return false
  return true
}

export const huggingFaceRepoIdSchema = z
  .string()
  .min(3)
  .max(256)
  .refine(isValidHuggingFaceRepoId, {
    message: 'Expected Hugging Face repoId in safe "owner/name" format without "." or ".." path segments',
  })

export const dataClassificationSchema = z.enum([
  'synthetic',
  'public-deidentified',
  'controlled-deidentified',
  'reference-licensed',
])

export const assetCategorySchema = z.enum([
  'reference',
  'hospital',
  'clinical',
  'personal-health',
  'knowledge',
  'evidence',
  'multimodal',
  'research',
  'simulation',
  'benchmark',
  'agent',
])

export const packKindSchema = z.enum([
  'reference-package',
  'hospital-config-pack',
  'knowledge-package',
  'case-pack',
  'dataset-package',
  'environment-bundle',
  'app-package',
  'patient-record-snapshot',
  'collaboration-trajectory',
  'model-asset',
  'research-bundle',
])

export const assetOriginSchema = z.enum([
  'authored-synthetic',
  'open-dataset',
  'deidentified-real',
  'reference-standard',
])

export const deidentificationAttestationSchema = z.object({
  attestedBy: z.string().min(1).max(256),
  attestedAt: z.iso.datetime({ offset: true }),
  method: z.string().min(1).max(256),
  noDirectIdentifiers: z.literal(true),
  notes: z.string().max(2_000).optional(),
}).strict()

function enforceDeidentificationPolicy(
  input: {
    readonly classification: z.infer<typeof dataClassificationSchema>
    readonly origin?: z.infer<typeof assetOriginSchema> | undefined
    readonly deidentification?: z.infer<typeof deidentificationAttestationSchema> | undefined
  },
  ctx: z.RefinementCtx,
): void {
  const isDeidentifiedClassification =
    input.classification === 'public-deidentified'
    || input.classification === 'controlled-deidentified'

  if (input.origin === 'deidentified-real' && !isDeidentifiedClassification) {
    ctx.addIssue({
      code: 'custom',
      path: ['classification'],
      message: `Asset with origin "deidentified-real" must use a deidentified classification ("public-deidentified" or "controlled-deidentified"), got "${input.classification}"`,
    })
  }

  const requiresAttestation = isDeidentifiedClassification || input.origin === 'deidentified-real'
  if (requiresAttestation && input.deidentification === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['deidentification'],
      message: `Asset with classification "${input.classification}"${input.origin !== undefined ? ` and origin "${input.origin}"` : ''} requires a deidentification attestation with noDirectIdentifiers: true`,
    })
  }
}

export const assetVersionRefSchema = z.object({
  id: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
}).strict()

export const assetSourceSchema = z.object({
  publisher: z.string().min(1).max(256),
  sourceId: z.string().min(1).max(256),
  url: z.string().url().optional(),
  retrievedAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

export const assetLicenseSchema = z.object({
  id: z.string().min(1).max(256),
  redistribution: z.boolean(),
  attribution: z.string().max(2_000).optional(),
  termsUrl: z.string().url().optional(),
}).strict()

export const assetStorageSchema = z.object({
  format: z.string().min(1).max(128),
  uri: z.string().min(1).max(2_000),
  sha256: sha256HexSchema.optional(),
  byteLength: z.number().int().nonnegative().optional(),
}).strict()

export const assetClinicalMetadataSchema = z.object({
  codeSystems: z.array(z.string().min(1).max(256)).optional(),
  country: z.string().min(2).max(64).optional(),
  locale: z.string().min(2).max(64).optional(),
  population: z.string().min(1).max(256).optional(),
}).strict()

export const assetLineageSchema = z.object({
  recipeId: z.string().min(1).max(256).optional(),
  recipeVersion: z.string().min(1).max(128).optional(),
  parentAssetIds: z.array(safeSingleSegmentIdSchema).optional(),
  snapshotId: z.string().min(1).max(256).optional(),
}).strict()

export const clinMeshAssetManifestSchema = z.object({
  schemaVersion: z.literal('clinmesh.asset.v1'),
  id: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  category: assetCategorySchema,
  packKind: packKindSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  classification: dataClassificationSchema,
  origin: assetOriginSchema.optional(),
  nature: dataNatureSchema.optional(),
  usagePolicy: dataUsagePolicySchema.optional(),
  source: assetSourceSchema,
  license: assetLicenseSchema,
  deidentification: deidentificationAttestationSchema.optional(),
  storage: assetStorageSchema,
  dependencies: z.array(assetVersionRefSchema).optional(),
  clinicalMetadata: assetClinicalMetadataSchema.optional(),
  contractRef: z.string().min(1).max(256).optional(),
  lineage: assetLineageSchema.optional(),
  createdAt: z.iso.datetime({ offset: true }),
}).strict().superRefine((manifest, ctx) => {
  enforceDeidentificationPolicy(manifest, ctx)
})

export const dataContractFieldTypeSchema = z.enum([
  'string',
  'integer',
  'number',
  'boolean',
  'date',
  'datetime',
  'object',
  'array',
])

export const dataContractFieldSchema = z.object({
  name: z.string().min(1).max(256),
  type: dataContractFieldTypeSchema,
  required: z.boolean(),
  nullable: z.boolean(),
  codeSystem: z.string().min(1).max(512).optional(),
  allowedValues: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  derivation: fieldDerivationSchema.optional(),
  description: z.string().max(2_000).optional(),
}).strict().superRefine((field, ctx) => {
  if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
    ctx.addIssue({
      code: 'custom',
      path: ['min'],
      message: `Field "${field.name}" has min (${field.min}) greater than max (${field.max})`,
    })
  }
})

export const dataContractQualityRuleKindSchema = z.enum([
  'not-null',
  'unique',
  'range',
  'regex',
  'code-system',
  'row-count-min',
])

export const dataContractQualityRuleSchema = z.object({
  id: z.string().min(1).max(256),
  kind: dataContractQualityRuleKindSchema,
  field: z.string().min(1).max(256).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  severity: z.enum(['error', 'warning']),
  description: z.string().max(2_000).optional(),
}).strict().superRefine((rule, ctx) => {
  if (rule.kind !== 'row-count-min' && rule.field === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['field'],
      message: `Quality rule "${rule.id}" of kind "${rule.kind}" requires a target field`,
    })
  }
})

export const dataContractAiContextSchema = z.object({
  synonyms: z.array(z.string().min(1).max(256)).optional(),
  semanticRole: z.string().min(1).max(256).optional(),
  usageNotes: z.string().max(4_000).optional(),
}).strict()

export const clinMeshDataContractSchema = z.object({
  schemaVersion: z.literal('clinmesh.contract.v1'),
  id: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  assetId: safeSingleSegmentIdSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  fields: z.array(dataContractFieldSchema).min(1),
  qualityRules: z.array(dataContractQualityRuleSchema).default([]),
  aiContext: dataContractAiContextSchema.optional(),
}).strict().superRefine((contract, ctx) => {
  const seenFields = new Set<string>()
  for (let idx = 0; idx < contract.fields.length; idx += 1) {
    const field = contract.fields[idx]!
    if (seenFields.has(field.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields', idx, 'name'],
        message: `Duplicate field name "${field.name}" in data contract "${contract.id}"`,
      })
    }
    seenFields.add(field.name)
  }

  const seenRules = new Set<string>()
  for (let idx = 0; idx < contract.qualityRules.length; idx += 1) {
    const rule = contract.qualityRules[idx]!
    if (seenRules.has(rule.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['qualityRules', idx, 'id'],
        message: `Duplicate quality rule id "${rule.id}" in data contract "${contract.id}"`,
      })
    }
    seenRules.add(rule.id)
  }
})

export const packPayloadFileSchema = z.object({
  path: safeRelativePosixPathSchema,
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(256),
}).strict()

export const packMediaRefSchema = z.object({
  mediaId: z.string().min(1).max(256),
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  modality: z.string().min(1).max(128),
  relativeUri: safeRelativePosixPathSchema.optional(),
}).strict()

export const clinMeshPackManifestSchema = z.object({
  schemaVersion: z.literal('clinmesh.pack.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  packKind: packKindSchema,
  assetManifest: clinMeshAssetManifestSchema,
  payloadFiles: z.array(packPayloadFileSchema),
  mediaRefs: z.array(packMediaRefSchema),
  createdAt: z.iso.datetime({ offset: true }),
}).strict().superRefine((pack, ctx) => {
  if (pack.packId !== pack.assetManifest.id) {
    ctx.addIssue({
      code: 'custom',
      path: ['packId'],
      message: `Pack id "${pack.packId}" must match assetManifest.id "${pack.assetManifest.id}"`,
    })
  }

  if (pack.version !== pack.assetManifest.version) {
    ctx.addIssue({
      code: 'custom',
      path: ['version'],
      message: `Pack version "${pack.version}" must match assetManifest.version "${pack.assetManifest.version}"`,
    })
  }

  if (pack.packKind !== pack.assetManifest.packKind) {
    ctx.addIssue({
      code: 'custom',
      path: ['packKind'],
      message: `Pack kind "${pack.packKind}" must match assetManifest.packKind "${pack.assetManifest.packKind}"`,
    })
  }

  const seenPaths = new Set<string>()
  for (let idx = 0; idx < pack.payloadFiles.length; idx += 1) {
    const file = pack.payloadFiles[idx]!
    if (seenPaths.has(file.path)) {
      ctx.addIssue({
        code: 'custom',
        path: ['payloadFiles', idx, 'path'],
        message: `Duplicate payload file path "${file.path}" in pack "${pack.packId}"`,
      })
    }
    seenPaths.add(file.path)
  }

  const seenMediaIds = new Set<string>()
  for (let idx = 0; idx < pack.mediaRefs.length; idx += 1) {
    const ref = pack.mediaRefs[idx]!
    if (seenMediaIds.has(ref.mediaId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['mediaRefs', idx, 'mediaId'],
        message: `Duplicate media reference "${ref.mediaId}" in pack "${pack.packId}"`,
      })
    }
    seenMediaIds.add(ref.mediaId)
  }
})

export const remoteVisibilitySchema = z.enum(['private', 'public'])

const artifactRemoteBaseFields = {
  id: safeSingleSegmentIdSchema,
  label: z.string().min(1).max(256),
  visibility: remoteVisibilitySchema,
} as const

export const localRemoteConfigSchema = z.object({
  ...artifactRemoteBaseFields,
  kind: z.literal('local'),
  rootDir: z.string().min(1).max(2_000),
}).strict()

const safeOptionalPrefixSchema = z
  .string()
  .max(512)
  .refine(value => value.length === 0 || isSafeRelativePosixPath(value), {
    message: 'Prefix must be empty or a normalized relative POSIX path without leading "/", "\\", "..", or null bytes',
  })

const DNS_BUCKET_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{1,61}[a-z0-9])?$/

export const s3RemoteConfigSchema = z.object({
  ...artifactRemoteBaseFields,
  kind: z.literal('s3'),
  endpoint: httpOrHttpsRemoteUrlSchema,
  bucket: safeSingleSegmentIdSchema,
  region: z.string().min(1).max(128),
  prefix: safeOptionalPrefixSchema.optional(),
  forcePathStyle: z.boolean().optional(),
}).strict().superRefine((cfg, ctx) => {
  if (cfg.forcePathStyle === false && !DNS_BUCKET_NAME_RE.test(cfg.bucket)) {
    ctx.addIssue({
      code: 'custom',
      path: ['bucket'],
      message: `S3 bucket "${cfg.bucket}" must be a valid DNS hostname label when forcePathStyle is false`,
    })
  }
})

export const huggingFaceRemoteConfigSchema = z.object({
  ...artifactRemoteBaseFields,
  kind: z.literal('huggingface'),
  repoId: huggingFaceRepoIdSchema,
  repoType: z.enum(['dataset', 'model', 'space']).default('dataset'),
  branch: z.string().min(1).max(256).default('main'),
  endpoint: httpOrHttpsRemoteUrlSchema.optional(),
  hubBaseUrl: httpOrHttpsRemoteUrlSchema.optional(),
  pathPrefix: safeOptionalPrefixSchema.optional(),
}).strict()

export const httpsReleaseRemoteConfigSchema = z.object({
  ...artifactRemoteBaseFields,
  kind: z.literal('https-release'),
  baseUrl: httpsOnlyRemoteUrlSchema,
}).strict()

export const artifactRemoteConfigSchema = z.discriminatedUnion('kind', [
  localRemoteConfigSchema,
  s3RemoteConfigSchema,
  huggingFaceRemoteConfigSchema,
  httpsReleaseRemoteConfigSchema,
])

export const hospitalCurrencySchema = z.object({
  code: z.string().regex(/^[A-Z]{3}$/, 'Expected ISO-4217 3-letter currency code'),
  symbol: z.string().min(1).max(16),
  minorUnitExponent: z.number().int().min(0).max(4),
}).strict()

export const hospitalIdentitySchema = z.object({
  id: safeSingleSegmentIdSchema,
  name: z.string().min(1).max(256),
  country: z.string().min(2).max(64),
  locale: z.string().min(2).max(64),
  timezone: z.string().min(1).max(128),
  currency: hospitalCurrencySchema,
}).strict()

export const clinicalRecordTemplateSchema = z.object({
  templateId: z.string().min(1).max(256),
  locale: z.string().min(2).max(64).optional(),
  sections: z.array(z.object({
    key: z.string().min(1).max(128),
    label: z.string().min(1).max(256),
    required: z.boolean().default(false),
  }).strict()).default([]),
}).strict()

export const hospitalConfigurationPackSchema = z.object({
  schemaVersion: z.literal('clinmesh.hospital-pack.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  hospital: hospitalIdentitySchema,
  enabledModules: z.array(z.string().min(1).max(128)),
  referencePackages: z.array(assetVersionRefSchema),
  policies: z.record(z.string(), z.unknown()),
  organization: z.record(z.string(), z.unknown()),
  catalog: z.record(z.string(), z.unknown()),
  clinicalRecordTemplate: clinicalRecordTemplateSchema.optional(),
}).strict()

export const referencePackageDomainSchema = z.enum([
  'diagnosis',
  'medication',
  'laboratory',
  'service',
  'unit',
  'other',
])

export const referenceDataPackageSchema = z.object({
  schemaVersion: z.literal('clinmesh.reference-package.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  providerId: safeSingleSegmentIdSchema,
  releaseId: safeSingleSegmentIdSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  country: z.string().min(2).max(64).optional(),
  locale: z.string().min(2).max(64).optional(),
  codeSystems: z.array(z.string().min(1).max(512)).min(1),
  domains: z.array(referencePackageDomainSchema).min(1),
  sourceReleaseHash: sha256HexSchema.optional(),
  effectiveFrom: z.iso.date().optional(),
  effectiveTo: z.iso.date().optional(),
  license: assetLicenseSchema,
  artifacts: z.array(z.object({
    path: safeRelativePosixPathSchema,
    format: z.string().min(1).max(128),
    domain: referencePackageDomainSchema.optional(),
  }).strict()).default([]),
}).strict()

export const knowledgePackageSchema = z.object({
  schemaVersion: z.literal('clinmesh.knowledge-package.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  language: z.string().min(2).max(64),
  specialty: z.string().min(1).max(256).optional(),
  sources: z.array(assetSourceSchema).min(1),
  license: assetLicenseSchema,
  topics: z.array(z.object({
    topicId: safeSingleSegmentIdSchema,
    title: z.string().min(1).max(512),
    documentPath: safeRelativePosixPathSchema,
    clinicalCodes: z.array(z.string().min(1).max(256)).optional(),
  }).strict()).default([]),
  referencePackages: z.array(assetVersionRefSchema).default([]),
}).strict()

export const casePackSchema = z.object({
  schemaVersion: z.literal('clinmesh.case-pack.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  origin: assetOriginSchema,
  classification: dataClassificationSchema,
  deidentification: deidentificationAttestationSchema.optional(),
  caseSource: z.object({
    sourcePath: safeRelativePosixPathSchema,
    format: z.string().min(1).max(128),
    readonlyExternalHistory: z.literal(true),
  }).strict(),
  personaPath: safeRelativePosixPathSchema.optional(),
  caseTruthPath: safeRelativePosixPathSchema.optional(),
  evaluationRubricPath: safeRelativePosixPathSchema.optional(),
  mediaBindings: z.array(z.object({
    mediaId: z.string().min(1).max(256),
    modality: z.string().min(1).max(128),
    sha256: sha256HexSchema,
  }).strict()).default([]),
  requiredHospitalConfig: assetVersionRefSchema.optional(),
  referencePackages: z.array(assetVersionRefSchema).default([]),
}).strict().superRefine((pack, ctx) => {
  enforceDeidentificationPolicy(pack, ctx)
})

export const datasetPackageSchema = z.object({
  schemaVersion: z.literal('clinmesh.dataset-package.v1'),
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  medallionLayer: z.enum(['bronze', 'silver', 'gold']),
  classification: dataClassificationSchema,
  origin: assetOriginSchema,
  deidentification: deidentificationAttestationSchema.optional(),
  contractRef: z.string().min(1).max(256).optional(),
  tables: z.array(z.object({
    name: safeSingleSegmentIdSchema,
    path: safeRelativePosixPathSchema,
    format: z.enum(['parquet', 'ndjson', 'csv', 'json', 'sqlite']),
    rowCount: z.number().int().nonnegative().optional(),
    contractRef: z.string().min(1).max(256).optional(),
  }).strict()).min(1),
  lineage: assetLineageSchema.optional(),
}).strict().superRefine((pack, ctx) => {
  enforceDeidentificationPolicy(pack, ctx)
})

export const environmentBundleSchema = z.object({
  schemaVersion: z.literal('clinmesh.bundle.v1'),
  bundleId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  title: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  hospitalConfig: assetVersionRefSchema.optional(),
  referencePackages: z.array(assetVersionRefSchema).default([]),
  knowledgePackages: z.array(assetVersionRefSchema).default([]),
  casePacks: z.array(assetVersionRefSchema).default([]),
  datasetPackages: z.array(assetVersionRefSchema).default([]),
  appPackages: z.array(assetVersionRefSchema).default([]),
  createdAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

export type DataClassification = z.infer<typeof dataClassificationSchema>
export type AssetCategory = z.infer<typeof assetCategorySchema>
export type PackKind = z.infer<typeof packKindSchema>
export type AssetOrigin = z.infer<typeof assetOriginSchema>
export type DeidentificationAttestation = z.infer<typeof deidentificationAttestationSchema>
export type AssetVersionRef = z.infer<typeof assetVersionRefSchema>
export type AssetSource = z.infer<typeof assetSourceSchema>
export type AssetLicense = z.infer<typeof assetLicenseSchema>
export type AssetStorage = z.infer<typeof assetStorageSchema>
export type AssetClinicalMetadata = z.infer<typeof assetClinicalMetadataSchema>
export type AssetLineage = z.infer<typeof assetLineageSchema>
export type ClinMeshAssetManifest = z.infer<typeof clinMeshAssetManifestSchema>
export type DataContractFieldType = z.infer<typeof dataContractFieldTypeSchema>
export type DataContractField = z.infer<typeof dataContractFieldSchema>
export type DataContractQualityRuleKind = z.infer<typeof dataContractQualityRuleKindSchema>
export type DataContractQualityRule = z.infer<typeof dataContractQualityRuleSchema>
export type DataContractAiContext = z.infer<typeof dataContractAiContextSchema>
export type ClinMeshDataContract = z.infer<typeof clinMeshDataContractSchema>
export type PackPayloadFile = z.infer<typeof packPayloadFileSchema>
export type PackMediaRef = z.infer<typeof packMediaRefSchema>
export type ClinMeshPackManifest = z.infer<typeof clinMeshPackManifestSchema>
export type RemoteVisibility = z.infer<typeof remoteVisibilitySchema>
export type LocalRemoteConfig = z.infer<typeof localRemoteConfigSchema>
export type S3RemoteConfig = z.infer<typeof s3RemoteConfigSchema>
export type HuggingFaceRemoteConfig = z.infer<typeof huggingFaceRemoteConfigSchema>
export type HttpsReleaseRemoteConfig = z.infer<typeof httpsReleaseRemoteConfigSchema>
export type ArtifactRemoteConfig = z.infer<typeof artifactRemoteConfigSchema>
export type HospitalCurrency = z.infer<typeof hospitalCurrencySchema>
export type HospitalIdentity = z.infer<typeof hospitalIdentitySchema>
export type ClinicalRecordTemplate = z.infer<typeof clinicalRecordTemplateSchema>
export type HospitalConfigurationPack = z.infer<typeof hospitalConfigurationPackSchema>
export type ReferencePackageDomain = z.infer<typeof referencePackageDomainSchema>
export type ReferenceDataPackage = z.infer<typeof referenceDataPackageSchema>
export type KnowledgePackage = z.infer<typeof knowledgePackageSchema>
export type CasePack = z.infer<typeof casePackSchema>
export type DatasetPackage = z.infer<typeof datasetPackageSchema>
export type EnvironmentBundle = z.infer<typeof environmentBundleSchema>
export type { DataNature, DataUsagePolicy, FieldDerivation }
