import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  classifyHisOperationPermission,
  EXTRA_CONFIRMATION_OPERATION_IDS,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import { roleCodeSchema } from '@clinmesh/contracts/his'
import { excludedHisRoutes, hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { loadClinMeshOntologyPackage } from '@clinmesh/ontology/bindings'
import {
  projectClinMeshOntology,
  type ClinMeshOntologyProjection,
} from '@clinmesh/ontology/projection'

export type OperationMode = 'query' | 'draft' | 'preview' | 'command'
export type OperationRisk = 'read' | 'write' | 'high-risk-write'
export type OperationHttpMethod = 'DELETE' | 'GET' | 'POST' | 'PUT'
export type OperationAgentTier = 'allow' | 'confirm' | 'deny'

export interface OperationSchemaField {
  readonly name: string
  readonly type: string
  readonly required: boolean
  readonly description?: string
  readonly enumValues?: readonly string[]
  readonly children?: readonly OperationSchemaField[]
  readonly more?: number
}

export interface OperationSchemaTree {
  readonly type: string
  readonly fields: readonly OperationSchemaField[]
  readonly more?: number
}

export interface OperationRouteLocation {
  readonly path: string
  readonly line: number
}

export interface OperationOntologyRuleRef {
  readonly id: string
  readonly alias: string
}

export interface OperationActionBinding {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly objectId: string
  readonly objectName: string
  readonly description: string
  readonly rules: readonly OperationOntologyRuleRef[]
  readonly hasPlaygroundFixture: boolean
}

export interface OperationCatalogEntry {
  readonly id: string
  readonly group: string
  readonly resource: string
  readonly summary: string
  readonly mode: OperationMode
  readonly risk: OperationRisk
  readonly roles: readonly string[]
  readonly skill: string
  readonly domainLabel: string
  readonly handlerOwner: string
  readonly method: OperationHttpMethod
  readonly path: string
  readonly cliPath: readonly string[]
  readonly cliCommand: string
  readonly version: number
  readonly idempotency: 'none' | 'required'
  readonly expectedVersions: boolean
  readonly previewToken: 'none' | 'required'
  readonly commandOperation: string | null
  readonly identities: readonly string[]
  readonly agentTier: OperationAgentTier
  readonly extraConfirmGate: boolean
  readonly agentToolName: string
  readonly input: OperationSchemaTree
  readonly output: OperationSchemaTree
  readonly route: OperationRouteLocation | null
  readonly catalogLine: number | null
  readonly runtimeLine: number | null
  readonly skillPath: string | null
  readonly skillLine: number | null
  readonly ontologyAction: OperationActionBinding | null
}

export interface OperationDomainSummary {
  readonly skill: string
  readonly label: string
  readonly description: string
  readonly skillPath: string
  readonly total: number
  readonly readCount: number
  readonly writeCount: number
  readonly highRiskWriteCount: number
  readonly confirmCount: number
  readonly boundActionCount: number
  readonly resourceCount: number
}

export interface OperationRoleLabelEntry {
  readonly code: string
  readonly nameZh: string
  readonly dataScope?: string
  readonly description?: string
}

export interface ExcludedHisRouteEntry {
  readonly method: string
  readonly path: string
  readonly reason: string
}

export interface OperationsProjection {
  readonly totalOperations: number
  readonly counts: {
    readonly total: number
    readonly read: number
    readonly write: number
    readonly highRiskWrite: number
    readonly confirmRequired: number
    readonly boundToOntology: number
    readonly domains: number
    readonly excludedRoutes: number
  }
  readonly domains: readonly OperationDomainSummary[]
  readonly operations: readonly OperationCatalogEntry[]
  readonly roles: readonly OperationRoleLabelEntry[]
  readonly excludedRoutes: readonly ExcludedHisRouteEntry[]
  readonly sources: {
    readonly catalog: string
    readonly runtime: string
    readonly ontology: string
  }
}

type JsonObject = Record<string, unknown>

const INPUT_DEPTH = 5
const OUTPUT_DEPTH = 3
const MAX_CHILDREN = 28

const CATALOG_REL_PATH = 'packages/contracts/src/his-operations.ts'
const RUNTIME_REL_PATH = 'packages/contracts/src/his-operations-runtime.ts'
const ONTOLOGY_DIR_REL_PATH = 'docs/ontology/outpatient'
const ONTOLOGY_MANIFEST_REL_PATH = 'docs/ontology/outpatient/manifest.json'

const SKILL_LABELS: Readonly<Record<string, string>> = {
  'clinmesh-inpatient': '住院与手术',
  'clinmesh-doctor': '门诊诊疗与医技',
  'clinmesh-billing': '收费结算与医保',
  'clinmesh-registration': '患者与挂号',
  'clinmesh-administrator': '系统与目录管理',
  'clinmesh-fhir': 'FHIR R5 互操作',
  'clinmesh-pharmacy': '药房审方与发药',
  'clinmesh-triage': '分诊评估',
  'clinmesh-shared': '共享基础设施',
}

const SKILL_ORDER: readonly string[] = [
  'clinmesh-inpatient',
  'clinmesh-doctor',
  'clinmesh-billing',
  'clinmesh-registration',
  'clinmesh-administrator',
  'clinmesh-fhir',
  'clinmesh-pharmacy',
  'clinmesh-triage',
  'clinmesh-shared',
]

const ROLE_LABELS_ZH: Readonly<Record<string, string>> = {
  registrar: '挂号员',
  'triage-nurse': '分诊护士',
  'outpatient-doctor': '门诊医生',
  cashier: '收费员',
  pharmacist: '药师',
  'inpatient-doctor': '住院医生',
  'ward-nurse': '病区护士',
  'medical-records': '病案人员',
  'medical-insurance': '医保办',
  administrator: '系统管理员',
}

const ROLE_ORDER_INDEX = new Map<string, number>(
  roleCodeSchema.options.map((code, index) => [code, index]),
)

function asJsonObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

function resolveRef(schema: JsonObject, root: JsonObject): JsonObject {
  const ref = schema.$ref
  if (typeof ref !== 'string') return schema
  const name = ref.replace(/^#\/(\$defs|definitions)\//, '')
  const defs = asJsonObject(root.$defs) ?? asJsonObject(root.definitions) ?? {}
  return asJsonObject(defs[name]) ?? { type: 'ref', description: ref }
}

function formatTypeLabel(schema: JsonObject, root: JsonObject): string {
  const resolved = resolveRef(schema, root)
  if (resolved.const !== undefined) return `const ${JSON.stringify(resolved.const)}`
  if (Array.isArray(resolved.enum)) return 'enum'
  const variants = (resolved.anyOf ?? resolved.oneOf) as unknown[] | undefined
  if (Array.isArray(variants)) {
    const labels = [...new Set(variants.map(v => formatTypeLabel(asJsonObject(v) ?? {}, root)))]
    return labels.join(' | ')
  }
  if (Array.isArray(resolved.allOf)) return 'object'
  const type = Array.isArray(resolved.type)
    ? resolved.type.join(' | ')
    : typeof resolved.type === 'string'
      ? resolved.type
      : 'any'
  if (type === 'array') {
    const items = asJsonObject(resolved.items)
    return items === undefined ? 'array' : `${formatTypeLabel(items, root)}[]`
  }
  if (type === 'string' && typeof resolved.format === 'string') return `string<${resolved.format}>`
  if (type === 'integer' || type === 'number') {
    const bounds: string[] = []
    if (typeof resolved.minimum === 'number') bounds.push(`≥${resolved.minimum}`)
    if (typeof resolved.maximum === 'number') bounds.push(`≤${resolved.maximum}`)
    return bounds.length > 0 ? `${type} ${bounds.join(' ')}` : type
  }
  return type
}

function extractChildren(
  schema: JsonObject,
  root: JsonObject,
  depth: number,
  seen: Set<JsonObject>,
): { readonly children?: readonly OperationSchemaField[]; readonly more?: number } {
  const resolved = resolveRef(schema, root)
  if (depth <= 0 || seen.has(resolved)) return {}
  const nextSeen = new Set(seen).add(resolved)

  if (Array.isArray(resolved.allOf)) {
    const mergedProperties: JsonObject = {}
    const mergedRequired: string[] = []
    for (const part of resolved.allOf) {
      const resolvedPart = resolveRef(asJsonObject(part) ?? {}, root)
      Object.assign(mergedProperties, asJsonObject(resolvedPart.properties) ?? {})
      const req = resolvedPart.required
      if (Array.isArray(req)) {
        for (const item of req) {
          if (typeof item === 'string') mergedRequired.push(item)
        }
      }
    }
    return extractChildren(
      { type: 'object', properties: mergedProperties, required: mergedRequired },
      root,
      depth,
      nextSeen,
    )
  }

  const variants = (resolved.anyOf ?? resolved.oneOf) as unknown[] | undefined
  if (Array.isArray(variants)) {
    const nonNull = variants
      .map(v => resolveRef(asJsonObject(v) ?? {}, root))
      .filter(v => v.type !== 'null')
    if (nonNull.length === 1 && nonNull[0] !== undefined) {
      return extractChildren(nonNull[0], root, depth, nextSeen)
    }
    const structuredVariants = nonNull.filter(
      v => asJsonObject(v.properties) !== undefined || v.type === 'array',
    )
    if (structuredVariants.length === 0) return {}
    const list: OperationSchemaField[] = structuredVariants.slice(0, 6).map((variant, index) => {
      const discriminator = Object.entries(asJsonObject(variant.properties) ?? {})
        .map(([key, value]) => [key, asJsonObject(value)?.const] as const)
        .find(([, value]) => value !== undefined)
      const nested = extractChildren(variant, root, depth - 1, nextSeen)
      return {
        name: discriminator !== undefined
          ? `〈${discriminator[0]}=${String(discriminator[1])}〉`
          : `〈变体 ${index + 1}〉`,
        type: formatTypeLabel(variant, root),
        required: true,
        ...(nested.children !== undefined ? { children: nested.children } : {}),
        ...(nested.more !== undefined ? { more: nested.more } : {}),
      }
    })
    return {
      children: list,
      ...(structuredVariants.length > 6 ? { more: structuredVariants.length - 6 } : {}),
    }
  }

  if (resolved.type === 'array') {
    const items = asJsonObject(resolved.items)
    return items === undefined ? {} : extractChildren(items, root, depth, nextSeen)
  }

  const props = asJsonObject(resolved.properties)
  if (props === undefined) return {}

  const required = new Set<string>(
    Array.isArray(resolved.required)
      ? resolved.required.filter((item): item is string => typeof item === 'string')
      : [],
  )
  const entries = Object.entries(props)
  const fields = entries
    .slice(0, MAX_CHILDREN)
    .map(([name, value]) =>
      extractField(name, asJsonObject(value) ?? {}, required.has(name), root, depth - 1, nextSeen),
    )

  return {
    children: fields,
    ...(entries.length > MAX_CHILDREN ? { more: entries.length - MAX_CHILDREN } : {}),
  }
}

function extractField(
  name: string,
  schema: JsonObject,
  required: boolean,
  root: JsonObject,
  depth: number,
  seen: Set<JsonObject>,
): OperationSchemaField {
  const resolved = resolveRef(schema, root)
  let type = formatTypeLabel(resolved, root)
  if (typeof resolved.maxLength === 'number') {
    type += ` ≤${resolved.maxLength}字符`
  }
  type = type.replace(/ ≤9007199254740991| ≥-9007199254740991/g, '')

  const description = typeof resolved.description === 'string' && resolved.description.trim() !== ''
    ? resolved.description.trim().slice(0, 160)
    : undefined
  const enumValues = Array.isArray(resolved.enum) && resolved.enum.length > 0
    ? resolved.enum.slice(0, 16).map(String)
    : undefined
  const nested = extractChildren(resolved, root, depth, seen)

  return {
    name,
    type,
    required,
    ...(description !== undefined ? { description } : {}),
    ...(enumValues !== undefined ? { enumValues } : {}),
    ...(nested.children !== undefined ? { children: nested.children } : {}),
    ...(nested.more !== undefined ? { more: nested.more } : {}),
  }
}

function extractSchemaTree(schema: z.ZodType, depth: number): OperationSchemaTree {
  let json: JsonObject
  try {
    json = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as JsonObject
  } catch {
    return { type: 'unknown', fields: [] }
  }
  const nested = extractChildren(json, json, depth, new Set())
  return {
    type: formatTypeLabel(json, json),
    fields: nested.children ?? [],
    ...(nested.more !== undefined ? { more: nested.more } : {}),
  }
}

const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function walkTypeScriptFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  const names = readdirSync(dir).sort(compareCodePoints)
  for (const name of names) {
    const fullPath = join(dir, name)
    if (statSync(fullPath).isDirectory()) {
      walkTypeScriptFiles(fullPath, out)
    } else if (name.endsWith('.ts')) {
      out.push(fullPath)
    }
  }
  return out
}

function findRouteRegistrations(rootDir: string): Map<string, OperationRouteLocation> {
  const routes = new Map<string, OperationRouteLocation>()
  const serverSrc = resolve(rootDir, 'apps/server/src')
  const files = walkTypeScriptFiles(serverSrc)
  const pattern = /\b(?:app|router|routes)\.(get|post|put|delete)\(\s*['`]([^'`]+)['`]/g

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('/api/his/') && !text.includes('/fhir/')) continue

    const lineStarts = [0]
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === '\n') lineStarts.push(index + 1)
    }

    for (const match of text.matchAll(pattern)) {
      const method = match[1]?.toUpperCase()
      const routePath = match[2]
      if (method === undefined || routePath === undefined) continue
      const key = `${method} ${routePath}`
      if (routes.has(key)) continue

      const offset = match.index ?? 0
      let low = 0
      let high = lineStarts.length - 1
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if ((lineStarts[mid] ?? 0) <= offset) low = mid
        else high = mid - 1
      }

      routes.set(key, {
        path: relative(rootDir, file).replaceAll('\\', '/'),
        line: low + 1,
      })
    }
  }

  return routes
}

function indexOperationLineNumbers(filePath: string, ids: readonly string[]): Map<string, number> {
  const out = new Map<string, number>()
  if (!existsSync(filePath)) return out
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/)
  const remaining = new Set(ids)
  for (let i = 0; i < lines.length && remaining.size > 0; i += 1) {
    const line = lines[i] ?? ''
    for (const id of remaining) {
      if (line.includes(`'${id}'`) || line.includes(`"${id}"`)) {
        out.set(id, i + 1)
        remaining.delete(id)
      }
    }
  }
  return out
}

interface SkillDocument {
  readonly name: string
  readonly description: string
  readonly path: string
  readonly lines: readonly string[]
}

function readSkillDocuments(rootDir: string): Map<string, SkillDocument> {
  const skillsRoot = resolve(rootDir, 'apps/cli/skills')
  const map = new Map<string, SkillDocument>()
  if (!existsSync(skillsRoot)) return map

  const names = readdirSync(skillsRoot).sort(compareCodePoints)
  for (const name of names) {
    const skillDir = join(skillsRoot, name)
    if (!statSync(skillDir).isDirectory()) continue
    const relPath = `apps/cli/skills/${name}/SKILL.md`
    const absPath = resolve(rootDir, relPath)
    if (!existsSync(absPath)) continue
    const text = readFileSync(absPath, 'utf8')
    const rawDescription = /^description:\s*(.+)$/m.exec(text)?.[1]?.replace(/^["']|["']$/g, '') ?? ''
    map.set(name, {
      name,
      description: rawDescription.trim().slice(0, 400),
      path: relPath,
      lines: text.split(/\r?\n/),
    })
  }

  return map
}

function resolveOntology(
  rootDir: string,
  provided?: ClinMeshOntologyProjection,
): ClinMeshOntologyProjection | undefined {
  if (provided !== undefined) return provided
  const ontologyDir = resolve(rootDir, ONTOLOGY_DIR_REL_PATH)
  if (!existsSync(ontologyDir)) return undefined
  const loaded = loadClinMeshOntologyPackage(ontologyDir)
  return projectClinMeshOntology(
    loaded.suite,
    loaded.bindings,
    hisOperationCatalog,
    loaded.actionFixtures,
  )
}

function buildActionBindings(
  ontology: ClinMeshOntologyProjection | undefined,
): Map<string, OperationActionBinding> {
  const bindings = new Map<string, OperationActionBinding>()
  if (ontology === undefined) return bindings

  const objectNames = new Map<string, string>(
    ontology.businessObjects.map(bo => [bo.id, bo.alias || bo.name]),
  )
  const ruleAliases = new Map<string, string>()
  for (const bo of ontology.businessObjects) {
    for (const rule of bo.rules) {
      ruleAliases.set(rule.id, rule.alias || rule.name)
    }
  }
  for (const rule of ontology.models.M3.rules) {
    ruleAliases.set(rule.id, rule.alias || rule.name)
  }

  const fixtureOperationIds = new Set<string>(
    ontology.actionPlayground.fixtures.map(fixture => fixture.operationId),
  )

  const sortedActions = [...ontology.models.M2.actions].sort((a, b) => compareCodePoints(a.id, b.id))
  for (const action of sortedActions) {
    const opId = action.operation?.id
    if (opId === undefined || bindings.has(opId)) continue
    const rules: OperationOntologyRuleRef[] = [...new Set(action.invokedRuleIds)]
      .sort(compareCodePoints)
      .map(ruleId => ({
        id: ruleId,
        alias: ruleAliases.get(ruleId) ?? ruleId,
      }))
    bindings.set(opId, {
      id: action.id,
      name: action.name,
      alias: action.alias || action.name,
      objectId: action.ownerObjectId,
      objectName: objectNames.get(action.ownerObjectId) ?? action.ownerObjectId,
      description: action.description ?? '',
      rules,
      hasPlaygroundFixture: fixtureOperationIds.has(opId),
    })
  }

  return bindings
}

function deriveResourcePrefix(operationId: string): string {
  const [head, second] = operationId.split('.')
  if (
    (head === 'inpatient' || head === 'admin' || head === 'encounter' || head === 'doctor')
    && second !== undefined
    && second !== ''
  ) {
    return `${head}.${second}`
  }
  return head ?? operationId
}

function sortRoles(roles: readonly string[]): string[] {
  return [...roles].sort((a, b) => {
    const idxA = ROLE_ORDER_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER
    const idxB = ROLE_ORDER_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER
    return idxA - idxB || compareCodePoints(a, b)
  })
}

export function extractOperationsProjection(
  rootDir: string,
  ontology?: ClinMeshOntologyProjection,
): OperationsProjection {
  const resolvedOntology = resolveOntology(rootDir, ontology)
  const actionBindings = buildActionBindings(resolvedOntology)

  const m5ByRole = new Map(
    (resolvedOntology?.models.M5.roles ?? []).map(role => [role.roleCode, role]),
  )
  const roles: OperationRoleLabelEntry[] = roleCodeSchema.options.map((code) => {
    const m5 = m5ByRole.get(code)
    return {
      code,
      nameZh: ROLE_LABELS_ZH[code] ?? code,
      ...(m5?.dataScope !== undefined ? { dataScope: m5.dataScope } : {}),
      ...(m5?.description !== undefined && m5.description !== '' ? { description: m5.description } : {}),
    }
  })

  const sortedCatalog = [...hisOperationCatalog].sort((a, b) => compareCodePoints(a.id, b.id))
  const allOpIds = sortedCatalog.map(op => op.id)
  const catalogLines = indexOperationLineNumbers(resolve(rootDir, CATALOG_REL_PATH), allOpIds)
  const runtimeLines = indexOperationLineNumbers(resolve(rootDir, RUNTIME_REL_PATH), allOpIds)
  const routeMap = findRouteRegistrations(rootDir)
  const skillMap = readSkillDocuments(rootDir)

  const operations: OperationCatalogEntry[] = sortedCatalog.map((operation) => {
    const [head] = operation.id.split('.')
    const cliPath = [...operation.cliPath]
    const cliCommand = `clinmesh ${cliPath.join(' ')}`
    const skillDoc = skillMap.get(operation.skill)
    const skillLineIndex = skillDoc?.lines.findIndex(
      line =>
        line.includes(`${cliCommand} `)
        || line.endsWith(cliCommand)
        || line.includes(`${cliCommand}\``),
    )
    const route = routeMap.get(`${operation.http.method} ${operation.http.path}`) ?? null

    return {
      id: operation.id,
      group: head ?? operation.id,
      resource: deriveResourcePrefix(operation.id),
      summary: operation.summary,
      mode: operation.mode,
      risk: operation.risk,
      roles: sortRoles(operation.roles),
      skill: operation.skill,
      domainLabel: SKILL_LABELS[operation.skill] ?? operation.skill,
      handlerOwner: operation.handlerOwner,
      method: operation.http.method,
      path: operation.http.path,
      cliPath,
      cliCommand,
      version: operation.version,
      idempotency: operation.requirements.idempotency,
      expectedVersions: operation.requirements.expectedVersions,
      previewToken: operation.previewToken,
      commandOperation: operation.commandOperation ?? null,
      identities: [...operation.identities].sort(compareCodePoints),
      agentTier: classifyHisOperationPermission(operation),
      extraConfirmGate: EXTRA_CONFIRMATION_OPERATION_IDS.has(operation.id),
      agentToolName: toAgentHisToolName(operation.id),
      input: extractSchemaTree(operation.input, INPUT_DEPTH),
      output: extractSchemaTree(operation.output, OUTPUT_DEPTH),
      route,
      catalogLine: catalogLines.get(operation.id) ?? null,
      runtimeLine: runtimeLines.get(operation.id) ?? null,
      skillPath: skillDoc?.path ?? null,
      skillLine: skillLineIndex !== undefined && skillLineIndex >= 0 ? skillLineIndex + 1 : null,
      ontologyAction: actionBindings.get(operation.id) ?? null,
    }
  })

  const opsBySkill = new Map<string, OperationCatalogEntry[]>()
  for (const op of operations) {
    const list = opsBySkill.get(op.skill) ?? []
    list.push(op)
    opsBySkill.set(op.skill, list)
  }

  const orderedSkills = [
    ...SKILL_ORDER.filter(skill => opsBySkill.has(skill)),
    ...[...opsBySkill.keys()]
      .filter(skill => !SKILL_ORDER.includes(skill))
      .sort(compareCodePoints),
  ]

  const domains: OperationDomainSummary[] = orderedSkills.map((skill) => {
    const domainOps = opsBySkill.get(skill) ?? []
    const skillDoc = skillMap.get(skill)
    const resources = new Set(domainOps.map(op => op.resource))
    return {
      skill,
      label: SKILL_LABELS[skill] ?? skill,
      description: skillDoc?.description ?? '',
      skillPath: skillDoc?.path ?? '',
      total: domainOps.length,
      readCount: domainOps.filter(op => op.risk === 'read').length,
      writeCount: domainOps.filter(op => op.risk === 'write').length,
      highRiskWriteCount: domainOps.filter(op => op.risk === 'high-risk-write').length,
      confirmCount: domainOps.filter(op => op.agentTier === 'confirm').length,
      boundActionCount: domainOps.filter(op => op.ontologyAction !== null).length,
      resourceCount: resources.size,
    }
  })

  const excludedRoutes: ExcludedHisRouteEntry[] = [...excludedHisRoutes]
    .map(route => ({
      method: route.method,
      path: route.path,
      reason: route.reason,
    }))
    .sort((a, b) => compareCodePoints(a.path, b.path) || compareCodePoints(a.method, b.method))

  const readCount = operations.filter(op => op.risk === 'read').length
  const writeCount = operations.filter(op => op.risk === 'write').length
  const highRiskWriteCount = operations.filter(op => op.risk === 'high-risk-write').length
  const confirmRequired = operations.filter(op => op.agentTier === 'confirm').length
  const boundToOntology = operations.filter(op => op.ontologyAction !== null).length

  return {
    totalOperations: operations.length,
    counts: {
      total: operations.length,
      read: readCount,
      write: writeCount,
      highRiskWrite: highRiskWriteCount,
      confirmRequired,
      boundToOntology,
      domains: domains.length,
      excludedRoutes: excludedRoutes.length,
    },
    domains,
    operations,
    roles,
    excludedRoutes,
    sources: {
      catalog: CATALOG_REL_PATH,
      runtime: RUNTIME_REL_PATH,
      ontology: ONTOLOGY_MANIFEST_REL_PATH,
    },
  }
}
