import { parse as parseYaml } from 'yaml'
import type { z } from 'zod'
import {
  casePackSchema,
  clinMeshAssetManifestSchema,
  clinMeshDataContractSchema,
  clinMeshPackManifestSchema,
  datasetPackageSchema,
  environmentBundleSchema,
  hospitalConfigurationPackSchema,
  knowledgePackageSchema,
  referenceDataPackageSchema,
  type CasePack,
  type ClinMeshAssetManifest,
  type ClinMeshDataContract,
  type ClinMeshPackManifest,
  type DataContractField,
  type DataContractQualityRule,
  type DatasetPackage,
  type EnvironmentBundle,
  type HospitalConfigurationPack,
  type KnowledgePackage,
  type ReferenceDataPackage,
} from '@clinmesh/contracts/data-foundation'

export * from '@clinmesh/contracts/data-foundation'

export function parseStructuredYamlOrJson<T>(raw: string, schema: z.ZodType<T>): T {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error('Cannot parse empty YAML/JSON document')
  }
  let parsed: unknown
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // Flow-style YAML (e.g. `{ schemaVersion: clinmesh.asset.v1, id: demo }`) starts with `{` or `[`.
      parsed = parseYaml(trimmed)
    }
  } else {
    parsed = parseYaml(trimmed)
  }
  return schema.parse(parsed)
}

export function parseManifestYamlOrJson(raw: string): ClinMeshAssetManifest {
  return parseStructuredYamlOrJson(raw, clinMeshAssetManifestSchema)
}

export function parseDataContractYamlOrJson(raw: string): ClinMeshDataContract {
  return parseStructuredYamlOrJson(raw, clinMeshDataContractSchema)
}

export function parsePackManifestYamlOrJson(raw: string): ClinMeshPackManifest {
  return parseStructuredYamlOrJson(raw, clinMeshPackManifestSchema)
}

export function parseHospitalPackYamlOrJson(raw: string): HospitalConfigurationPack {
  return parseStructuredYamlOrJson(raw, hospitalConfigurationPackSchema)
}

export function parseReferenceDataPackageYamlOrJson(raw: string): ReferenceDataPackage {
  return parseStructuredYamlOrJson(raw, referenceDataPackageSchema)
}

export function parseKnowledgePackageYamlOrJson(raw: string): KnowledgePackage {
  return parseStructuredYamlOrJson(raw, knowledgePackageSchema)
}

export function parseCasePackYamlOrJson(raw: string): CasePack {
  return parseStructuredYamlOrJson(raw, casePackSchema)
}

export function parseDatasetPackageYamlOrJson(raw: string): DatasetPackage {
  return parseStructuredYamlOrJson(raw, datasetPackageSchema)
}

export function parseEnvironmentBundleYamlOrJson(raw: string): EnvironmentBundle {
  return parseStructuredYamlOrJson(raw, environmentBundleSchema)
}

export interface FrictionlessField {
  readonly name: string
  readonly type: string
  readonly nullable: boolean
  readonly description?: string
  readonly constraints?: Readonly<Record<string, unknown>>
  readonly 'x-codeSystem'?: string
  readonly 'x-derivation'?: string
}

export interface FrictionlessDataPackage {
  readonly profile: 'data-package' | 'tabular-data-package'
  readonly name: string
  readonly id: string
  readonly version: string
  readonly title: string
  readonly description?: string
  readonly created: string
  readonly licenses: readonly {
    readonly name: string
    readonly path?: string
    readonly title?: string
  }[]
  readonly sources: readonly {
    readonly title: string
    readonly path?: string
  }[]
  readonly resources: readonly {
    readonly name: string
    readonly path: string
    readonly format: string
    readonly hash?: string
    readonly bytes?: number
    readonly schema?: {
      readonly fields: readonly FrictionlessField[]
    }
  }[]
  readonly 'x-clinmesh': Readonly<Record<string, unknown>>
}

function toFrictionlessSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : 'clinmesh-asset'
}

function toFrictionlessField(field: DataContractField): FrictionlessField {
  const constraints: Record<string, unknown> = {}
  if (field.required) constraints.required = true
  if (field.allowedValues !== undefined) constraints.enum = [...field.allowedValues]
  if (field.min !== undefined) constraints.minimum = field.min
  if (field.max !== undefined) constraints.maximum = field.max

  return {
    name: field.name,
    type: field.type,
    nullable: field.nullable,
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
    ...(field.codeSystem !== undefined ? { 'x-codeSystem': field.codeSystem } : {}),
    ...(field.derivation !== undefined ? { 'x-derivation': field.derivation } : {}),
  }
}

export function toFrictionlessDataPackage(
  manifestInput: ClinMeshAssetManifest,
  contractInput?: ClinMeshDataContract,
): FrictionlessDataPackage {
  const manifest = clinMeshAssetManifestSchema.parse(manifestInput)
  const contract = contractInput !== undefined ? clinMeshDataContractSchema.parse(contractInput) : undefined
  const slug = toFrictionlessSlug(manifest.id)

  return {
    profile: contract !== undefined ? 'tabular-data-package' : 'data-package',
    name: slug,
    id: manifest.id,
    version: manifest.version,
    title: manifest.title,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    created: manifest.createdAt,
    licenses: [
      {
        name: manifest.license.id,
        ...(manifest.license.termsUrl !== undefined ? { path: manifest.license.termsUrl } : {}),
        ...(manifest.license.attribution !== undefined ? { title: manifest.license.attribution } : {}),
      },
    ],
    sources: [
      {
        title: `${manifest.source.publisher} (${manifest.source.sourceId})`,
        ...(manifest.source.url !== undefined ? { path: manifest.source.url } : {}),
      },
    ],
    resources: [
      {
        name: slug,
        path: manifest.storage.uri,
        format: manifest.storage.format,
        ...(manifest.storage.sha256 !== undefined ? { hash: `sha256:${manifest.storage.sha256}` } : {}),
        ...(manifest.storage.byteLength !== undefined ? { bytes: manifest.storage.byteLength } : {}),
        ...(contract !== undefined
          ? {
              schema: {
                fields: contract.fields.map(toFrictionlessField),
              },
            }
          : {}),
      },
    ],
    'x-clinmesh': {
      schemaVersion: manifest.schemaVersion,
      category: manifest.category,
      packKind: manifest.packKind,
      classification: manifest.classification,
      ...(manifest.origin !== undefined ? { origin: manifest.origin } : {}),
      ...(manifest.nature !== undefined ? { nature: manifest.nature } : {}),
      ...(manifest.usagePolicy !== undefined ? { usagePolicy: manifest.usagePolicy } : {}),
      redistribution: manifest.license.redistribution,
      ...(manifest.deidentification !== undefined ? { deidentification: manifest.deidentification } : {}),
      ...(manifest.dependencies !== undefined ? { dependencies: manifest.dependencies } : {}),
      ...(manifest.clinicalMetadata !== undefined ? { clinicalMetadata: manifest.clinicalMetadata } : {}),
      ...(manifest.contractRef !== undefined ? { contractRef: manifest.contractRef } : {}),
      ...(manifest.lineage !== undefined ? { lineage: manifest.lineage } : {}),
      ...(contract !== undefined
        ? {
            contractId: contract.id,
            contractVersion: contract.version,
            qualityRules: contract.qualityRules,
          }
        : {}),
    },
  }
}

export interface Odcs32Property {
  readonly name: string
  readonly logicalType: string
  readonly required: boolean
  readonly nullable: boolean
  readonly classification: string
  readonly description?: string
  readonly logicalTypeOptions?: Readonly<Record<string, unknown>>
  readonly customProperties?: readonly { readonly property: string; readonly value: unknown }[]
}

export interface Odcs32QualityRule {
  readonly id: string
  readonly type: 'library'
  readonly rule: DataContractQualityRule['kind']
  readonly severity: DataContractQualityRule['severity']
  readonly column?: string
  readonly arguments?: Readonly<Record<string, unknown>>
  readonly description?: string
}

export interface Odcs32DataContract {
  readonly apiVersion: 'v3.2.0'
  readonly kind: 'DataContract'
  readonly id: string
  readonly version: string
  readonly name: string
  readonly status: 'active'
  readonly domain: string
  readonly dataProduct: string
  readonly description: {
    readonly purpose: string
    readonly usage?: string
  }
  readonly schema: readonly {
    readonly name: string
    readonly logicalType: 'object'
    readonly physicalName: string
    readonly properties: readonly Odcs32Property[]
  }[]
  readonly quality: readonly Odcs32QualityRule[]
  readonly customProperties: readonly { readonly property: string; readonly value: unknown }[]
}

function toOdcs32LogicalType(type: DataContractField['type']): string {
  if (type === 'datetime') return 'timestamp'
  return type
}

export function toOdcs32Contract(
  manifestInput: ClinMeshAssetManifest,
  contractInput: ClinMeshDataContract,
): Odcs32DataContract {
  const manifest = clinMeshAssetManifestSchema.parse(manifestInput)
  const contract = clinMeshDataContractSchema.parse(contractInput)

  const properties: Odcs32Property[] = contract.fields.map((field) => {
    const logicalTypeOptions: Record<string, unknown> = {}
    if (field.min !== undefined) logicalTypeOptions.minimum = field.min
    if (field.max !== undefined) logicalTypeOptions.maximum = field.max
    if (field.allowedValues !== undefined) logicalTypeOptions.enum = [...field.allowedValues]

    const customProperties: { property: string; value: unknown }[] = []
    if (field.codeSystem !== undefined) {
      customProperties.push({ property: 'clinmesh.codeSystem', value: field.codeSystem })
    }
    if (field.derivation !== undefined) {
      customProperties.push({ property: 'clinmesh.derivation', value: field.derivation })
    }

    return {
      name: field.name,
      logicalType: toOdcs32LogicalType(field.type),
      required: field.required,
      nullable: field.nullable,
      classification: manifest.classification,
      ...(field.description !== undefined ? { description: field.description } : {}),
      ...(Object.keys(logicalTypeOptions).length > 0 ? { logicalTypeOptions } : {}),
      ...(customProperties.length > 0 ? { customProperties } : {}),
    }
  })

  const quality: Odcs32QualityRule[] = contract.qualityRules.map((rule) => ({
    id: rule.id,
    type: 'library',
    rule: rule.kind,
    severity: rule.severity,
    ...(rule.field !== undefined ? { column: rule.field } : {}),
    ...(rule.params !== undefined ? { arguments: rule.params } : {}),
    ...(rule.description !== undefined ? { description: rule.description } : {}),
  }))

  const customProperties: { property: string; value: unknown }[] = [
    { property: 'clinmesh.assetSchemaVersion', value: manifest.schemaVersion },
    { property: 'clinmesh.assetVersion', value: manifest.version },
    { property: 'clinmesh.packKind', value: manifest.packKind },
    { property: 'clinmesh.classification', value: manifest.classification },
    { property: 'clinmesh.licenseId', value: manifest.license.id },
    { property: 'clinmesh.redistribution', value: manifest.license.redistribution },
    { property: 'clinmesh.sourcePublisher', value: manifest.source.publisher },
    { property: 'clinmesh.sourceId', value: manifest.source.sourceId },
  ]
  if (manifest.origin !== undefined) {
    customProperties.push({ property: 'clinmesh.origin', value: manifest.origin })
  }
  if (manifest.nature !== undefined) {
    customProperties.push({ property: 'clinmesh.nature', value: manifest.nature })
  }
  if (manifest.usagePolicy !== undefined) {
    customProperties.push({ property: 'clinmesh.usagePolicy', value: manifest.usagePolicy })
  }
  if (manifest.deidentification !== undefined) {
    customProperties.push({ property: 'clinmesh.deidentification', value: manifest.deidentification })
  }
  if (manifest.dependencies !== undefined) {
    customProperties.push({ property: 'clinmesh.dependencies', value: manifest.dependencies })
  }
  if (manifest.lineage !== undefined) {
    customProperties.push({ property: 'clinmesh.lineage', value: manifest.lineage })
  }
  if (contract.aiContext !== undefined) {
    customProperties.push({ property: 'clinmesh.aiContext', value: contract.aiContext })
  }

  return {
    apiVersion: 'v3.2.0',
    kind: 'DataContract',
    id: contract.id,
    version: contract.version,
    name: contract.title,
    status: 'active',
    domain: manifest.category,
    dataProduct: manifest.id,
    description: {
      purpose: contract.description ?? manifest.description ?? manifest.title,
      ...(contract.aiContext?.usageNotes !== undefined ? { usage: contract.aiContext.usageNotes } : {}),
    },
    schema: [
      {
        name: manifest.id,
        logicalType: 'object',
        physicalName: manifest.storage.uri,
        properties,
      },
    ],
    quality,
    customProperties,
  }
}

export interface ContractValidationIssue {
  readonly ruleId: string
  readonly kind: 'schema-field' | DataContractQualityRule['kind']
  readonly severity: 'error' | 'warning'
  readonly field?: string
  readonly rowIndex?: number
  readonly message: string
}

export interface ContractValidationResult {
  readonly contractId: string
  readonly contractVersion: string
  readonly assetId: string
  readonly recordCount: number
  readonly passed: boolean
  readonly errorCount: number
  readonly warningCount: number
  readonly issues: readonly ContractValidationIssue[]
}

function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day
  )
}

function isValidIsoDateTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value)
  if (match === null) return false
  const datePart = match[1]!
  if (!isValidIsoDate(datePart)) return false

  const hour = Number(match[2])
  const minute = Number(match[3])
  const second = Number(match[4])
  if (hour > 23 || minute > 59 || second > 60) return false

  if (match[6] !== undefined && match[7] !== undefined) {
    const offsetHour = Number(match[6])
    const offsetMinute = Number(match[7])
    if (offsetHour > 23 || offsetMinute > 59) return false
  }

  return !Number.isNaN(Date.parse(value))
}

function matchesFieldType(value: unknown, type: DataContractField['type']): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'date':
      return typeof value === 'string' && isValidIsoDate(value)
    case 'datetime':
      return typeof value === 'string' && isValidIsoDateTime(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
  }
}

function stableSerializeValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return `${typeof value}:${String(value)}`
  if (Array.isArray(value)) {
    return `[${value.map(stableSerializeValue).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const entries = Object.keys(obj)
    .toSorted()
    .map(key => `${JSON.stringify(key)}:${stableSerializeValue(obj[key])}`)
  return `{${entries.join(',')}}`
}

function tryCompileRegex(
  pattern: string,
  flags = '',
): { readonly ok: true; readonly regex: RegExp } | { readonly ok: false; readonly message: string } {
  try {
    return { ok: true, regex: new RegExp(pattern, flags) }
  } catch (error: unknown) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function validateRecordField(
  record: Readonly<Record<string, unknown>>,
  rowIndex: number,
  field: DataContractField,
  issues: ContractValidationIssue[],
): void {
  const hasKey = Object.prototype.hasOwnProperty.call(record, field.name)
  const value = record[field.name]

  if (!hasKey || value === undefined) {
    if (field.required) {
      issues.push({
        ruleId: `field:${field.name}:required`,
        kind: 'schema-field',
        severity: 'error',
        field: field.name,
        rowIndex,
        message: `Row ${rowIndex}: required field "${field.name}" is missing`,
      })
    }
    return
  }

  if (value === null) {
    if (!field.nullable) {
      issues.push({
        ruleId: `field:${field.name}:nullable`,
        kind: 'schema-field',
        severity: 'error',
        field: field.name,
        rowIndex,
        message: `Row ${rowIndex}: non-nullable field "${field.name}" is null`,
      })
    }
    return
  }

  if (!matchesFieldType(value, field.type)) {
    issues.push({
      ruleId: `field:${field.name}:type`,
      kind: 'schema-field',
      severity: 'error',
      field: field.name,
      rowIndex,
      message: `Row ${rowIndex}: field "${field.name}" expected type "${field.type}"`,
    })
    return
  }

  if (field.allowedValues !== undefined) {
    const allowed = field.allowedValues as readonly unknown[]
    if (!allowed.includes(value)) {
      issues.push({
        ruleId: `field:${field.name}:allowedValues`,
        kind: 'schema-field',
        severity: 'error',
        field: field.name,
        rowIndex,
        message: `Row ${rowIndex}: field "${field.name}" value ${JSON.stringify(value)} is not in allowedValues`,
      })
    }
  }

  if (typeof value === 'number') {
    if (field.min !== undefined && value < field.min) {
      issues.push({
        ruleId: `field:${field.name}:min`,
        kind: 'schema-field',
        severity: 'error',
        field: field.name,
        rowIndex,
        message: `Row ${rowIndex}: field "${field.name}" value ${value} is below minimum ${field.min}`,
      })
    }
    if (field.max !== undefined && value > field.max) {
      issues.push({
        ruleId: `field:${field.name}:max`,
        kind: 'schema-field',
        severity: 'error',
        field: field.name,
        rowIndex,
        message: `Row ${rowIndex}: field "${field.name}" value ${value} exceeds maximum ${field.max}`,
      })
    }
  }
}

function readOptionalFiniteNumber(params: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {
  const raw = params?.[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function evaluateQualityRule(
  records: readonly Readonly<Record<string, unknown>>[],
  rule: DataContractQualityRule,
  issues: ContractValidationIssue[],
): void {
  const params = rule.params

  if (rule.kind === 'row-count-min') {
    const minRows = readOptionalFiniteNumber(params, 'min') ?? 1
    if (records.length < minRows) {
      issues.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        message: `Record count ${records.length} is below minimum required ${minRows}`,
      })
    }
    return
  }

  const field = rule.field
  if (field === undefined) return

  if (rule.kind === 'not-null') {
    const rejectEmptyString = params?.rejectEmptyString === true
    for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
      const value = records[rowIndex]![field]
      if (value === undefined || value === null || (rejectEmptyString && value === '')) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" failed not-null quality rule "${rule.id}"`,
        })
      }
    }
    return
  }

  if (rule.kind === 'unique') {
    const seen = new Map<string, number>()
    for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
      const value = records[rowIndex]![field]
      if (value === undefined || value === null) continue
      const key = stableSerializeValue(value)
      const firstRow = seen.get(key)
      if (firstRow !== undefined) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: duplicate value for unique field "${field}" (first seen at row ${firstRow})`,
        })
      } else {
        seen.set(key, rowIndex)
      }
    }
    return
  }

  if (rule.kind === 'range') {
    const min = readOptionalFiniteNumber(params, 'min')
    const max = readOptionalFiniteNumber(params, 'max')
    for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
      const value = records[rowIndex]![field]
      if (value === undefined || value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" must be a finite number for range rule "${rule.id}"`,
        })
        continue
      }
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" value ${value} is outside [${min ?? '-inf'}, ${max ?? '+inf'}]`,
        })
      }
    }
    return
  }

  if (rule.kind === 'regex') {
    const pattern = typeof params?.pattern === 'string' ? params.pattern : undefined
    const flags = typeof params?.flags === 'string' ? params.flags : ''
    if (pattern === undefined) {
      issues.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        field,
        message: `Regex rule "${rule.id}" is missing params.pattern`,
      })
      return
    }
    const compiled = tryCompileRegex(pattern, flags)
    if (!compiled.ok) {
      issues.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: 'error',
        field,
        message: `Regex rule "${rule.id}" has invalid regular expression: ${compiled.message}`,
      })
      return
    }
    for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
      const value = records[rowIndex]![field]
      if (value === undefined || value === null) continue
      compiled.regex.lastIndex = 0
      if (typeof value !== 'string' || !compiled.regex.test(value)) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" value ${JSON.stringify(value)} does not match /${pattern}/${flags}`,
        })
      }
    }
    return
  }

  if (rule.kind === 'code-system') {
    const allowedCodes = Array.isArray(params?.allowedCodes)
      ? new Set(params.allowedCodes.filter((item): item is string => typeof item === 'string'))
      : undefined
    const expectedSystem = typeof params?.system === 'string' ? params.system : undefined
    let pattern: RegExp | undefined
    if (typeof params?.pattern === 'string') {
      const compiled = tryCompileRegex(params.pattern)
      if (!compiled.ok) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: 'error',
          field,
          message: `Code-system rule "${rule.id}" has invalid regular expression: ${compiled.message}`,
        })
        return
      }
      pattern = compiled.regex
    }

    for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
      const rawValue = records[rowIndex]![field]
      if (rawValue === undefined || rawValue === null) continue

      let code: string | undefined
      let system: string | undefined
      if (typeof rawValue === 'string') {
        code = rawValue
      } else if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
        const coding = rawValue as Record<string, unknown>
        if (typeof coding.code === 'string') code = coding.code
        if (typeof coding.system === 'string') system = coding.system
      }

      if (code === undefined || code.trim().length === 0) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" is missing a valid code string`,
        })
        continue
      }

      if (expectedSystem !== undefined && system !== undefined && system !== expectedSystem) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" code system "${system}" does not match expected "${expectedSystem}"`,
        })
      }

      if (allowedCodes !== undefined && !allowedCodes.has(code)) {
        issues.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          field,
          rowIndex,
          message: `Row ${rowIndex}: field "${field}" code "${code}" is not in allowed code set`,
        })
      }

      if (pattern !== undefined) {
        pattern.lastIndex = 0
        if (!pattern.test(code)) {
          issues.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            field,
            rowIndex,
            message: `Row ${rowIndex}: field "${field}" code "${code}" does not match code-system pattern ${pattern.source}`,
          })
        }
      }
    }
  }
}

export function validateRecordsAgainstContract(
  records: readonly Readonly<Record<string, unknown>>[],
  contractInput: ClinMeshDataContract,
): ContractValidationResult {
  const contract = clinMeshDataContractSchema.parse(contractInput)
  const issues: ContractValidationIssue[] = []

  for (let rowIndex = 0; rowIndex < records.length; rowIndex += 1) {
    const record = records[rowIndex]!
    for (const field of contract.fields) {
      validateRecordField(record, rowIndex, field, issues)
    }
  }

  for (const rule of contract.qualityRules) {
    evaluateQualityRule(records, rule, issues)
  }

  let errorCount = 0
  let warningCount = 0
  for (const issue of issues) {
    if (issue.severity === 'error') errorCount += 1
    else warningCount += 1
  }

  return {
    contractId: contract.id,
    contractVersion: contract.version,
    assetId: contract.assetId,
    recordCount: records.length,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    issues,
  }
}
