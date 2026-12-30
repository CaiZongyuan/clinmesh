import { existsSync, globSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { posix, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { z } from 'zod'
import {
  applyMigrations,
  openClinMeshDatabase,
} from '../../apps/server/src/infrastructure/sqlite/database.ts'
import {
  CLINMESH_MODULE_CATALOG,
  type ModuleLayer,
} from '../../apps/server/src/kernel/module-catalog.ts'
import {
  TABLE_OWNERSHIP_MANIFEST,
  TABLE_PREFIX_OWNERSHIP,
  parseActiveMigrationTables,
  type ModuleOwnerId,
  type TableOwnershipEntry,
  type TablePrefixOwnershipEntry,
} from '../../apps/server/src/kernel/table-ownership.ts'
import { verifyInTransactionHookBoundaries } from './verify-in-transaction-hooks.ts'
import { findHardcodedPackIdViolations } from './verify-no-hardcoded-pack-ids.ts'

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..')

const BARE_NODE_BUILTINS = new Set(
  builtinModules
    .map(name => name.replace(/^node:/, ''))
    .filter(name => name.length > 0 && !name.startsWith('_')),
)

function isNodeBuiltinSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true
  const rootSegment = specifier.split('/')[0] ?? specifier
  return BARE_NODE_BUILTINS.has(rootSegment)
}

export type ServerModuleLayer = ModuleLayer

export const SERVER_MODULE_LAYER_MAP: Readonly<Record<string, ServerModuleLayer>> = Object.fromEntries(
  CLINMESH_MODULE_CATALOG.map(entry => [entry.id, entry.layer]),
)

const ALLOWED_TABLE_OWNER_IDS: ReadonlySet<string> = new Set<string>([
  'kernel',
  ...CLINMESH_MODULE_CATALOG.map(entry => entry.id),
])

export const ALLOWED_CROSS_MODULE_FOREIGN_KEY_TARGET_OWNERS: ReadonlySet<string> = new Set<string>([
  'kernel',
  ...CLINMESH_MODULE_CATALOG
    .filter(entry => entry.layer === 1)
    .map(entry => entry.id),
])

export const SANDBOX_ONLY_SERVER_MODULES: ReadonlySet<string> = new Set<string>(
  CLINMESH_MODULE_CATALOG
    .filter(entry => !entry.worlds.includes('live'))
    .map(entry => entry.id),
)

export const LIVE_CAPABLE_SERVER_MODULES: ReadonlySet<string> = new Set<string>(
  CLINMESH_MODULE_CATALOG
    .filter(entry => entry.worlds.includes('live'))
    .map(entry => entry.id),
)

export const OPTIONAL_SERVER_MODULES: ReadonlySet<string> = new Set<string>(
  CLINMESH_MODULE_CATALOG
    .filter(entry => entry.tier === 'optional')
    .map(entry => entry.id),
)

/**
 * Ratchet allowlist for legacy imports from live-capable server modules into
 * sandbox-only modules (`case-simulation`, `agent-mirage`).
 * W2-2 (#744) completed full 17-module self-assembly, decomposed and deleted
 * `apps/server/src/composition/`, and decoupled `agent-runtime` from
 * `case-simulation`, tightening this ratchet permanently to 0 entries.
 *
 * Monotonic decrease only: any new world-crossing import fails verification.
 */
export const LEGACY_WORLD_IMPORT_ALLOWLIST: readonly string[] = [] as const

/**
 * Kernel files authorized to reference `scenario_epoch_state`:
 * - `business-clock.ts` owns all runtime reads/writes to the Business Clock table
 * - `table-ownership.ts` declares the table ownership manifest entry
 */
export const SCENARIO_EPOCH_STATE_OWNER_FILES: ReadonlySet<string> = new Set([
  'apps/server/src/kernel/business-clock.ts',
  'apps/server/src/kernel/table-ownership.ts',
])

/**
 * Explicit single-entry allowlist for legacy offline migration utilities that
 * still read `scenario_epoch_state` outside `kernel/business-clock.ts`.
 * Monotonic decrease only: new entries are forbidden.
 */
export const LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST: readonly string[] = [
  'apps/server/src/infrastructure/sqlite/payment-cutover.ts',
] as const

/**
 * Ratchet allowlist for legacy cross-module SQL foreign keys pointing to
 * business modules (L2–L4). Keyed per individual FK constraint as
 * `source_table(col1, col2, ...) -> target_table` so adding a second FK
 * between the same pair of tables is also rejected.
 *
 * Monotonic decrease only: new cross-module business FKs fail verification,
 * and stale entries that no longer exist in active migrations also fail.
 */
export const LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST: readonly string[] = [
  'charge_record(workspace_id, epoch, case_id) -> outpatient_case',
  // W2-4 (#745): `clinical_request_context` moved to `kernel`; its 2 outgoing FKs to outpatient/inpatient subjects remain explicit whitelist exceptions.
  'clinical_request_context(workspace_id, epoch, admission_id) -> inpatient_admission',
  'clinical_request_context(workspace_id, epoch, outpatient_case_id) -> outpatient_case',
  'inpatient_admission(workspace_id, epoch, source_case_id) -> synthetic_case_materialization',
  'inpatient_angiography_report(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_angiography_report(workspace_id, epoch, procedure_id) -> inpatient_surgery_execution',
  'inpatient_charge(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_deposit(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_agent_analysis(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_agent_plan(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_explanation(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_followup(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_payer_review(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_review(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_review_action(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_review_revision(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_drg_review_todo(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_financial_adjustment(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_financial_refund_preview(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_guideline_advice(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_guideline_advice(workspace_id, epoch, admission_id, request_id) -> inpatient_surgery_request',
  'inpatient_insurance_adjustment(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_investigation(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_material_estimate(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_material_estimate(workspace_id, epoch, request_id) -> inpatient_surgery_request',
  'inpatient_material_plan_confirmation(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_material_plan_confirmation(workspace_id, epoch, request_id) -> inpatient_surgery_request',
  'inpatient_material_reservation(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_order(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_payment_allocation(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_payment_preview(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_postoperative_investigation(workspace_id, epoch, admission_id, surgery_execution_id) -> inpatient_surgery_execution',
  'inpatient_postoperative_order(workspace_id, epoch, admission_id, surgery_execution_id) -> inpatient_surgery_execution',
  'inpatient_refund_preview(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_settlement(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_settlement_transaction(workspace_id, epoch, admission_id) -> inpatient_admission',
  'inpatient_surgery_material(workspace_id, epoch, execution_id) -> inpatient_surgery_execution',
  'inpatient_surgery_material_correction(workspace_id, epoch, original_charge_id) -> inpatient_charge',
  'inpatient_surgery_material_correction(workspace_id, epoch, reversal_charge_id) -> inpatient_charge',
  'inpatient_surgery_material_record(workspace_id, epoch, reservation_id) -> inpatient_material_reservation',
  'inpatient_surgery_medication(workspace_id, epoch, execution_id) -> inpatient_surgery_execution',
  'laboratory_request(workspace_id, result_snapshot_id) -> investigation_result_snapshot',
  'model_reply_wait(workspace_id, epoch, attempt_id) -> consultation_reply_attempt',
  'multi_charge_payment_preview(workspace_id, epoch, case_id) -> outpatient_case',
  'no_medication_conclusion(workspace_id, epoch, case_id) -> outpatient_case',
  'outpatient_case_source(workspace_id, epoch, source_case_id) -> synthetic_case_materialization',
  'outpatient_investigation_billing(workspace_id, epoch, case_id) -> outpatient_case',
  'outpatient_investigation_billing(workspace_id, epoch, request_id) -> laboratory_request',
  'pathology_request_state(workspace_id, epoch, case_id) -> outpatient_case',
  'pathology_study(workspace_id, epoch, case_id) -> outpatient_case',
  'payment_preview(workspace_id, epoch, case_id) -> outpatient_case',
  'prescription(workspace_id, epoch, case_id) -> outpatient_case',
  'prescription_draft_state(workspace_id, epoch, case_id) -> outpatient_case',
  'synthetic_case_materialization(workspace_id, epoch, outpatient_case_id) -> outpatient_case',
] as const

export const WEB_FEATURE_IDS: ReadonlySet<string> = new Set([
  'outpatient',
  'inpatient',
  'clinical-proposal',
  'longitudinal-care',
  'diagnostics',
  'pharmacy',
  'billing-drg',
  'cds',
  'simulation',
  'assistant',
  'voice',
  'settings',
  'data-governance',
])

export const WEB_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'collaboration-canvas',
  'remote-distribution',
  'imaging-viewer',
  'lakehouse',
  'medical-spatial',
])

/** 仅允许经受控校验的可信内部加载入口使用非字面量动态 `import(...)`；其余服务端源码禁止动态导入以杜绝执行专病包算子脚本。 */
const ALLOWED_SERVER_NON_LITERAL_DYNAMIC_IMPORT_FILES = new Set([
  'apps/server/src/optional-plugin-loader.ts',
])

export interface ExtractedImport {
  readonly specifier: string
  readonly isTypeOnly: boolean
  readonly isDynamic: boolean
  readonly line: number
}

export interface SourceStringLiteral {
  readonly text: string
  readonly line: number
}

export interface SourceAccessSignal {
  readonly kind: 'env' | 'dom-global'
  readonly expression: string
  readonly line: number
}

export interface SourceSignals {
  readonly imports: readonly ExtractedImport[]
  readonly accesses: readonly SourceAccessSignal[]
  readonly stringLiterals: readonly SourceStringLiteral[]
  readonly nonLiteralDynamicImportLines: readonly number[]
}

export interface ParsedOwnershipManifest {
  readonly tables: Readonly<Record<string, TableOwnershipEntry>>
  readonly prefixes: readonly TablePrefixOwnershipEntry[]
  readonly parseErrors: readonly string[]
}

export interface VerifyPackageBoundariesOptions {
  readonly crossModuleForeignKeyAllowlist?: readonly string[]
  readonly scenarioEpochStateSqlAllowlist?: readonly string[]
  readonly worldImportAllowlist?: readonly string[]
}

export interface BoundaryVerificationResult {
  readonly errors: string[]
  readonly checkedFiles: number
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join('/')
}

function getLineNumber(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

function extractStringFromExpression(expression: ts.Expression): string | undefined {
  const unwrapped = unwrapParens(expression)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return undefined
}

function templateExpressionToText(node: ts.TemplateExpression): string {
  let result = node.head.text
  for (const span of node.templateSpans) {
    result += ` __expr__ ${span.literal.text}`
  }
  return result
}

const ENV_OBJECT_NAMES = new Set(['process', 'Bun', 'Deno'])
const DOM_GLOBAL_NAMES = new Set(['window', 'document', 'localStorage'])

function resolveEnvRootName(expr: ts.Expression): string | undefined {
  const unwrapped = unwrapParens(expr)
  if (ts.isIdentifier(unwrapped) && ENV_OBJECT_NAMES.has(unwrapped.text)) {
    return unwrapped.text
  }
  if (
    ts.isMetaProperty(unwrapped)
    && unwrapped.keywordToken === ts.SyntaxKind.ImportKeyword
    && unwrapped.name.text === 'meta'
  ) {
    return 'import.meta'
  }
  if (
    ts.isPropertyAccessExpression(unwrapped)
    && ts.isIdentifier(unwrapParens(unwrapped.expression))
    && (unwrapParens(unwrapped.expression) as ts.Identifier).text === 'globalThis'
    && ENV_OBJECT_NAMES.has(unwrapped.name.text)
  ) {
    return `globalThis.${unwrapped.name.text}`
  }
  if (
    ts.isElementAccessExpression(unwrapped)
    && ts.isIdentifier(unwrapParens(unwrapped.expression))
    && (unwrapParens(unwrapped.expression) as ts.Identifier).text === 'globalThis'
  ) {
    const key = extractStringFromExpression(unwrapped.argumentExpression)
    if (key !== undefined && ENV_OBJECT_NAMES.has(key)) {
      return `globalThis['${key}']`
    }
  }
  return undefined
}

function isPlusBinary(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
}

function flattenPlusChain(expr: ts.Expression): ts.Expression[] {
  const unwrapped = unwrapParens(expr)
  if (isPlusBinary(unwrapped)) {
    return [...flattenPlusChain(unwrapped.left), ...flattenPlusChain(unwrapped.right)]
  }
  return [unwrapped]
}

function isStringLikeNode(expr: ts.Expression): boolean {
  const unwrapped = unwrapParens(expr)
  return (
    ts.isStringLiteral(unwrapped)
    || ts.isNoSubstitutionTemplateLiteral(unwrapped)
    || ts.isTemplateExpression(unwrapped)
  )
}

export function extractSourceSignals(
  filePath: string,
  sourceText: string,
  options: { collectStrings?: boolean } = {},
): SourceSignals {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  return extractSourceSignalsFromAst(sourceFile, options)
}

function extractSourceSignalsFromAst(
  sourceFile: ts.SourceFile,
  options: { collectStrings?: boolean } = {},
): SourceSignals {
  const imports: ExtractedImport[] = []
  const accesses: SourceAccessSignal[] = []
  const stringLiterals: SourceStringLiteral[] = []
  const nonLiteralDynamicImportLines: number[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = extractStringFromExpression(node.moduleSpecifier)
      if (specifier !== undefined) {
        imports.push({
          specifier,
          isTypeOnly: Boolean(node.importClause?.isTypeOnly),
          isDynamic: false,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      }
      return
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const specifier = extractStringFromExpression(node.moduleSpecifier)
      if (specifier !== undefined) {
        imports.push({
          specifier,
          isTypeOnly: node.isTypeOnly,
          isDynamic: false,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      }
      return
    }

    if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression !== undefined
    ) {
      const specifier = extractStringFromExpression(node.moduleReference.expression)
      if (specifier !== undefined) {
        imports.push({
          specifier,
          isTypeOnly: node.isTypeOnly,
          isDynamic: false,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      }
      return
    }

    if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      imports.push({
        specifier: node.argument.literal.text,
        isTypeOnly: true,
        isDynamic: false,
        line: getLineNumber(sourceFile, node.getStart(sourceFile)),
      })
    }

    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
    ) {
      const firstArg = node.arguments[0]
      if (firstArg !== undefined) {
        const line = getLineNumber(sourceFile, node.getStart(sourceFile))
        const specifier = extractStringFromExpression(firstArg)
        if (specifier !== undefined) {
          imports.push({
            specifier,
            isTypeOnly: false,
            isDynamic: true,
            line,
          })
        } else {
          nonLiteralDynamicImportLines.push(line)
        }
      }
    }

    // Direct and indirect environment variable access:
    // process.env, process['env'], globalThis.process.env, globalThis['process']['env'],
    // Bun.env, Deno.env, import.meta.env, import.meta['env'].
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'env') {
      const root = resolveEnvRootName(node.expression)
      if (root !== undefined) {
        accesses.push({
          kind: 'env',
          expression: `${root}.env`,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      }
    } else if (ts.isElementAccessExpression(node)) {
      const key = extractStringFromExpression(node.argumentExpression)
      if (key === 'env') {
        const root = resolveEnvRootName(node.expression)
        if (root !== undefined) {
          accesses.push({
            kind: 'env',
            expression: `${root}['env']`,
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          })
        }
      }
    }

    // Direct or globalThis-qualified DOM/storage globals: window, document, localStorage.
    if (
      ts.isPropertyAccessExpression(node)
      || ts.isElementAccessExpression(node)
      || ts.isCallExpression(node)
    ) {
      const target = unwrapParens(node.expression)
      if (ts.isIdentifier(target) && DOM_GLOBAL_NAMES.has(target.text)) {
        accesses.push({
          kind: 'dom-global',
          expression: target.text,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      } else if (
        ts.isPropertyAccessExpression(node)
        && ts.isIdentifier(target)
        && target.text === 'globalThis'
        && DOM_GLOBAL_NAMES.has(node.name.text)
      ) {
        accesses.push({
          kind: 'dom-global',
          expression: `globalThis.${node.name.text}`,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      } else if (
        ts.isElementAccessExpression(node)
        && ts.isIdentifier(target)
        && target.text === 'globalThis'
      ) {
        const key = extractStringFromExpression(node.argumentExpression)
        if (key !== undefined && DOM_GLOBAL_NAMES.has(key)) {
          accesses.push({
            kind: 'dom-global',
            expression: `globalThis['${key}']`,
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          })
        }
      }
    }

    // String & concatenated string literal collection for SQL ownership checks.
    if (options.collectStrings === true) {
      if (isPlusBinary(node) && !isPlusBinary(node.parent)) {
        const parts = flattenPlusChain(node)
        if (parts.some(isStringLikeNode)) {
          let combined = ''
          for (const part of parts) {
            const unwrapped = unwrapParens(part)
            if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
              combined += unwrapped.text
            } else if (ts.isTemplateExpression(unwrapped)) {
              combined += templateExpressionToText(unwrapped)
              for (const span of unwrapped.templateSpans) {
                visit(span.expression)
              }
            } else {
              combined += ' __expr__ '
              visit(unwrapped)
            }
          }
          stringLiterals.push({
            text: combined,
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          })
          return
        }
      } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        stringLiterals.push({
          text: node.text,
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      } else if (ts.isTemplateExpression(node)) {
        stringLiterals.push({
          text: templateExpressionToText(node),
          line: getLineNumber(sourceFile, node.getStart(sourceFile)),
        })
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { imports, accesses, stringLiterals, nonLiteralDynamicImportLines }
}

function isHonoSpecifier(spec: string): boolean {
  return spec === 'hono' || spec.startsWith('hono/') || spec.startsWith('@hono/')
}

function isReactSpecifier(spec: string): boolean {
  return /^react(?:-dom|-native)?(?:\/|$)/.test(spec)
}

function isElectronSpecifier(spec: string): boolean {
  return spec === 'electron' || spec.startsWith('electron/')
}

function isSqliteOrDrizzleDriverSpecifier(spec: string): boolean {
  return /^(?:@libsql\/client|better-sqlite3|bun:sqlite|drizzle-orm(?:\/.*)?|node:sqlite|sqlite3?)$/.test(spec)
}

function isNodeFsSpecifier(spec: string): boolean {
  return /^(?:node:)?fs(?:\/promises)?$/.test(spec)
}

function isNodeProcessSpecifier(spec: string): boolean {
  return /^(?:node:)?process$/.test(spec)
}

function isWorkspacePackageSpecifier(spec: string, packageName: string): boolean {
  return spec === `@clinmesh/${packageName}` || spec.startsWith(`@clinmesh/${packageName}/`)
}

function isMirageSpecifier(spec: string): boolean {
  return (
    spec === '@struktoai/mirage'
    || spec.startsWith('@struktoai/mirage-')
    || spec.startsWith('@struktoai/mirage/')
  )
}

export type ForbiddenHospitalProtocolCategory =
  | 'hl7-v2'
  | 'soap'
  | 'hl7-v3'
  | 'cda'
  | 'fhir-r4-converter'

export interface ForbiddenHospitalProtocolMatch {
  readonly category: ForbiddenHospitalProtocolCategory
  readonly label: string
}

const FORBIDDEN_HOSPITAL_PROTOCOL_RULES: ReadonlyArray<{
  readonly category: ForbiddenHospitalProtocolCategory
  readonly label: string
  readonly pattern: RegExp
}> = [
  {
    category: 'hl7-v3',
    label: 'HL7 v3 parser/client',
    pattern: /^(?:@[^/]+\/)?(?:node-)?hl7[-_]?v3(?:[-_][a-z0-9-]+)?(?:\/|$)/i,
  },
  {
    category: 'hl7-v2',
    label: 'HL7 v2 / MLLP parser/client',
    pattern: /^(?:@[^/]+\/)?(?:(?:node-|simple-)?hl7(?:[-_]?v?2|[-_]?(?:parser|client|server|standard|dictionary|complete|object[-_]?parser))?|mllp(?:[-_][a-z0-9-]+)?)(?:\/|$)/i,
  },
  {
    category: 'soap',
    label: 'SOAP / WSDL client/parser',
    pattern: /^(?:@[^/]+\/)?(?:(?:strong-|easy-|node-)?soap(?:[-_](?:request|client|server|as-promised|parser|xml))?|wsdl(?:[-_][a-z0-9-]+)?)(?:\/|$)/i,
  },
  {
    category: 'cda',
    label: 'CDA / C-CDA parser',
    pattern: /^(?:@[^/]+\/)?(?:(?:hl7[-_])?c?cda(?:[-_][a-z0-9-]+)?|c-cda(?:[-_][a-z0-9-]+)?|blue-?button(?:[-_][a-z0-9-]+)?)(?:\/|$)/i,
  },
  {
    category: 'fhir-r4-converter',
    label: 'FHIR R4<->R5 conversion engine',
    pattern: /^(?:@[^/]+\/)?(?:fhir[-_]r4(?:[-_][a-z0-9-]+)?|r4[-_]to[-_]r5(?:[-_][a-z0-9-]+)?|fhir[-_](?:converter|mapper)(?:[-_][a-z0-9-]+)?)(?:\/|$)/i,
  },
]

/**
 * Matches external hospital wire-protocol parser/client dependencies (HL7 v2 /
 * MLLP, SOAP / WSDL, HL7 v3, CDA / C-CDA, and generic FHIR R4<->R5 conversion
 * engines) that must stay outside core packages and server business modules.
 * Deliberately does NOT ban legitimate generic XML/JSON libraries such as
 * `fast-xml-parser` or `yaml`.
 */
export function matchForbiddenHospitalProtocolDependency(
  specifier: string,
): ForbiddenHospitalProtocolMatch | undefined {
  if (
    specifier.startsWith('.')
    || specifier.startsWith('/')
    || specifier.startsWith('node:')
    || specifier.startsWith('@clinmesh/')
  ) {
    return undefined
  }
  for (const rule of FORBIDDEN_HOSPITAL_PROTOCOL_RULES) {
    if (rule.pattern.test(specifier)) {
      return {
        category: rule.category,
        label: rule.label,
      }
    }
  }
  return undefined
}

function isOpenArtifactSpecifier(spec: string): boolean {
  return spec.startsWith('@open-artifact/')
}

function isOpenSeadragonSpecifier(spec: string): boolean {
  return spec === 'openseadragon' || spec.startsWith('openseadragon/')
}

function isDuckDbSpecifier(spec: string): boolean {
  return spec.startsWith('@duckdb/')
}

function isMedicalSpatialSpecifier(spec: string): boolean {
  return spec === '@medical-spatial/host' || spec.startsWith('@medical-spatial/')
}

function isCornerstoneViewerSpecifier(spec: string): boolean {
  return (
    spec.startsWith('@cornerstonejs/')
    && spec !== '@cornerstonejs/codec-openjpeg'
    && !spec.startsWith('@cornerstonejs/codec-openjpeg/')
  )
}

function isAnyCornerstoneSpecifier(spec: string): boolean {
  return spec.startsWith('@cornerstonejs/')
}

function resolveRelativeTarget(
  importerRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const rawJoined = posix.normalize(posix.join(posix.dirname(importerRelPath), specifier))
  if (knownFiles.has(rawJoined)) return rawJoined
  if (rawJoined.endsWith('.js')) {
    const asTs = `${rawJoined.slice(0, -3)}.ts`
    if (knownFiles.has(asTs)) return asTs
    const asTsx = `${rawJoined.slice(0, -3)}.tsx`
    if (knownFiles.has(asTsx)) return asTsx
  }
  for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = `${rawJoined}${suffix}`
    if (knownFiles.has(candidate)) return candidate
  }
  return rawJoined
}

function getPropertyKeyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  return undefined
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function parseObjectOwnershipEntry(obj: ts.ObjectLiteralExpression): TableOwnershipEntry | undefined {
  let owner: string | undefined
  let subModule: string | undefined
  let runtimeCreated: boolean | undefined

  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const key = getPropertyKeyName(prop.name)
    const value = unwrapExpression(prop.initializer)
    if (key === 'owner') {
      owner = extractStringFromExpression(value)
    } else if (key === 'subModule') {
      subModule = extractStringFromExpression(value)
    } else if (key === 'runtimeCreated') {
      if (value.kind === ts.SyntaxKind.TrueKeyword) runtimeCreated = true
      else if (value.kind === ts.SyntaxKind.FalseKeyword) runtimeCreated = false
    }
  }

  if (owner === undefined) return undefined
  return {
    owner: owner as ModuleOwnerId,
    ...(subModule === undefined ? {} : { subModule }),
    ...(runtimeCreated === undefined ? {} : { runtimeCreated }),
  }
}

/**
 * Statically parses `TABLE_OWNERSHIP_MANIFEST` and `TABLE_PREFIX_OWNERSHIP`
 * from a `table-ownership.ts` file via TypeScript AST so fixture tests and the
 * real repo are verified without dynamic import caching.
 */
export function parseTableOwnershipManifestSource(
  filePath: string,
  sourceText: string,
): ParsedOwnershipManifest {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const tables: Record<string, TableOwnershipEntry> = {}
  const prefixes: TablePrefixOwnershipEntry[] = []
  const parseErrors: string[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const init = unwrapExpression(node.initializer)
      if (node.name.text === 'TABLE_OWNERSHIP_MANIFEST' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) {
            const line = getLineNumber(sourceFile, prop.getStart(sourceFile))
            parseErrors.push(
              `apps/server/src/kernel/table-ownership.ts:${line}: TABLE_OWNERSHIP_MANIFEST entry must be a static property assignment with a constant string owner`,
            )
            continue
          }
          const tableName = getPropertyKeyName(prop.name)
          const value = unwrapExpression(prop.initializer)
          if (tableName === undefined || !ts.isObjectLiteralExpression(value)) {
            const line = getLineNumber(sourceFile, prop.getStart(sourceFile))
            parseErrors.push(
              `apps/server/src/kernel/table-ownership.ts:${line}: TABLE_OWNERSHIP_MANIFEST entry "${tableName ?? '<dynamic>'}" must be an object literal with a constant string owner`,
            )
            continue
          }
          const entry = parseObjectOwnershipEntry(value)
          if (entry !== undefined) {
            tables[tableName.toLowerCase()] = entry
          } else {
            const line = getLineNumber(sourceFile, value.getStart(sourceFile))
            parseErrors.push(
              `apps/server/src/kernel/table-ownership.ts:${line}: table "${tableName.toLowerCase()}" has missing or non-constant owner (must be a string literal in CLINMESH_MODULE_CATALOG or "kernel")`,
            )
          }
        }
      } else if (node.name.text === 'TABLE_PREFIX_OWNERSHIP' && ts.isArrayLiteralExpression(init)) {
        for (const element of init.elements) {
          const obj = unwrapExpression(element)
          if (!ts.isObjectLiteralExpression(obj)) {
            const line = getLineNumber(sourceFile, element.getStart(sourceFile))
            parseErrors.push(
              `apps/server/src/kernel/table-ownership.ts:${line}: TABLE_PREFIX_OWNERSHIP entry must be an object literal with constant prefix and owner`,
            )
            continue
          }
          let prefix: string | undefined
          let owner: string | undefined
          let subModule: string | undefined
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const key = getPropertyKeyName(prop.name)
            const value = unwrapExpression(prop.initializer)
            if (key === 'prefix') prefix = extractStringFromExpression(value)
            else if (key === 'owner') owner = extractStringFromExpression(value)
            else if (key === 'subModule') subModule = extractStringFromExpression(value)
          }
          if (prefix !== undefined && owner !== undefined) {
            prefixes.push({
              prefix: prefix.toLowerCase(),
              owner: owner as ModuleOwnerId,
              ...(subModule === undefined ? {} : { subModule }),
              runtimeCreated: true,
            })
          } else {
            const line = getLineNumber(sourceFile, obj.getStart(sourceFile))
            parseErrors.push(
              `apps/server/src/kernel/table-ownership.ts:${line}: table prefix "${prefix ?? '<dynamic>'}" has missing or non-constant owner (must be a string literal in CLINMESH_MODULE_CATALOG or "kernel")`,
            )
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { tables, prefixes, parseErrors }
}

function lookupManifestOwner(
  manifest: ParsedOwnershipManifest,
  tableName: string,
): TableOwnershipEntry | undefined {
  const normalized = tableName.trim().toLowerCase()
  const direct = manifest.tables[normalized]
  if (direct !== undefined) return direct
  for (const rule of manifest.prefixes) {
    if (normalized.startsWith(rule.prefix)) {
      return {
        owner: rule.owner,
        ...(rule.subModule === undefined ? {} : { subModule: rule.subModule }),
        runtimeCreated: true,
      }
    }
  }
  return undefined
}

function resolveEffectiveTableOwner(entry: TableOwnershipEntry): string {
  if (entry.subModule !== undefined && ALLOWED_TABLE_OWNER_IDS.has(entry.subModule)) {
    return entry.subModule
  }
  return entry.owner
}

const sqliteTableRowSchema = z.object({
  name: z.string(),
})

const sqliteForeignKeyRowSchema = z.object({
  id: z.number().int(),
  seq: z.number().int(),
  table: z.string(),
  from: z.string(),
})

interface ActiveForeignKeyConstraint {
  readonly key: string
  readonly sourceTable: string
  readonly sourceColumns: readonly string[]
  readonly targetTable: string
}

function extractActiveMigrationForeignKeys(drizzleDir: string): ActiveForeignKeyConstraint[] {
  const database = openClinMeshDatabase({
    busyTimeoutMs: 5_000,
    databasePath: ':memory:',
  })
  try {
    applyMigrations(database, drizzleDir)
    const tables = z.array(sqliteTableRowSchema).parse(
      database.driver.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name
      `).all(),
    )

    const constraints: ActiveForeignKeyConstraint[] = []
    for (const { name } of tables) {
      if (name === 'schema_migration') continue
      const escaped = name.replaceAll('"', '""')
      const rows = z.array(sqliteForeignKeyRowSchema).parse(
        database.driver.prepare(`PRAGMA foreign_key_list("${escaped}")`).all(),
      )
      const byId = new Map<number, Array<z.infer<typeof sqliteForeignKeyRowSchema>>>()
      for (const row of rows) {
        const group = byId.get(row.id)
        if (group !== undefined) {
          group.push(row)
        } else {
          byId.set(row.id, [row])
        }
      }

      const sourceTable = name.toLowerCase()
      for (const group of byId.values()) {
        const ordered = group.toSorted((left, right) => left.seq - right.seq)
        const targetTable = ordered[0]!.table.toLowerCase()
        const sourceColumns = ordered.map(row => row.from.toLowerCase())
        const key = `${sourceTable}(${sourceColumns.join(', ')}) -> ${targetTable}`
        constraints.push({ key, sourceTable, sourceColumns, targetTable })
      }
    }

    return constraints.toSorted((left, right) => left.key.localeCompare(right.key))
  } finally {
    database.close()
  }
}

interface AllowlistRatchetOptions {
  readonly allowlist: readonly string[]
  readonly mode: 'one-to-one' | 'per-key'
  readonly formatDuplicateError: (entry: string) => string
  readonly formatStaleError: (entry: string) => string
}

class AllowlistRatchet {
  private readonly allowed = new Set<string>()
  private readonly matched = new Set<string>()
  private readonly mode: 'one-to-one' | 'per-key'
  private readonly formatStaleError: (entry: string) => string

  constructor(options: AllowlistRatchetOptions, errors: string[]) {
    this.mode = options.mode
    this.formatStaleError = options.formatStaleError
    for (const entry of options.allowlist) {
      if (this.allowed.has(entry)) {
        errors.push(options.formatDuplicateError(entry))
      }
      this.allowed.add(entry)
    }
  }

  match(key: string): boolean {
    if (!this.allowed.has(key)) return false
    if (this.mode === 'one-to-one' && this.matched.has(key)) return false
    this.matched.add(key)
    return true
  }

  reportStaleEntries(errors: string[]): void {
    for (const entry of [...this.allowed].toSorted()) {
      if (!this.matched.has(entry)) {
        errors.push(this.formatStaleError(entry))
      }
    }
  }
}

function verifyCrossModuleForeignKeys(
  drizzleDir: string,
  ownershipManifest: ParsedOwnershipManifest,
  allowlist: readonly string[],
  errors: string[],
): void {
  const fkRatchet = new AllowlistRatchet(
    {
      allowlist,
      mode: 'one-to-one',
      formatDuplicateError: entry =>
        `apps/server/drizzle: duplicate cross-module foreign key allowlist entry "${entry}"`,
      formatStaleError: entry =>
        `apps/server/drizzle: stale cross-module foreign key allowlist entry "${entry}" is no longer an active cross-module business foreign key; remove it from LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST`,
    },
    errors,
  )

  let activeForeignKeys: ActiveForeignKeyConstraint[]
  try {
    activeForeignKeys = extractActiveMigrationForeignKeys(drizzleDir)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    errors.push(
      `apps/server/drizzle: failed to replay Drizzle migrations for cross-module foreign key check (${detail})`,
    )
    return
  }

  for (const fk of activeForeignKeys) {
    const sourceEntry = lookupManifestOwner(ownershipManifest, fk.sourceTable)
    if (sourceEntry === undefined) continue

    const targetEntry = lookupManifestOwner(ownershipManifest, fk.targetTable)
    if (targetEntry === undefined) {
      errors.push(
        `apps/server/drizzle: foreign key "${fk.key}" references table "${fk.targetTable}" with no registered owner in table-ownership.ts`,
      )
      continue
    }

    const sourceOwner = resolveEffectiveTableOwner(sourceEntry)
    const targetOwner = resolveEffectiveTableOwner(targetEntry)
    if (sourceOwner === targetOwner) continue
    if (ALLOWED_CROSS_MODULE_FOREIGN_KEY_TARGET_OWNERS.has(targetOwner)) continue

    if (!fkRatchet.match(fk.key)) {
      errors.push(
        `apps/server/drizzle: forbidden cross-module foreign key "${fk.key}" ("${sourceOwner}" -> "${targetOwner}"); only L0 (kernel) and L1 (identity, hospital-catalog, data-governance) tables may be referenced across modules`,
      )
    }
  }

  fkRatchet.reportStaleEntries(errors)
}

type SqlTokenKind = 'word' | 'quoted' | 'string' | 'punct' | 'number'

interface SqlToken {
  readonly kind: SqlTokenKind
  readonly raw: string
  readonly upper: string
  readonly lower: string
}

function tokenizeSql(rawText: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  const length = rawText.length

  while (i < length) {
    const ch = rawText[i]!
    const next = rawText[i + 1]

    if (/\s/.test(ch)) {
      i += 1
      continue
    }

    // Line comment
    if (ch === '-' && next === '-') {
      i += 2
      while (i < length && rawText[i] !== '\n') i += 1
      continue
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < length && !(rawText[i] === '*' && rawText[i + 1] === '/')) i += 1
      i += 2
      continue
    }

    // Single-quoted SQL string literal
    if (ch === '\'') {
      let value = ''
      i += 1
      while (i < length) {
        const inner = rawText[i]!
        i += 1
        if (inner === '\'') {
          if (rawText[i] === '\'') {
            value += '\''
            i += 1
          } else {
            break
          }
        } else {
          value += inner
        }
      }
      tokens.push({ kind: 'string', raw: value, upper: value.toUpperCase(), lower: value.toLowerCase() })
      continue
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const quote = ch
      let value = ''
      i += 1
      while (i < length) {
        const inner = rawText[i]!
        i += 1
        if (inner === quote) {
          if (rawText[i] === quote) {
            value += quote
            i += 1
          } else {
            break
          }
        } else {
          value += inner
        }
      }
      tokens.push({ kind: 'quoted', raw: value, upper: value.toUpperCase(), lower: value.toLowerCase() })
      continue
    }

    // Bracket-quoted identifier [table]
    if (ch === '[') {
      let value = ''
      i += 1
      while (i < length && rawText[i] !== ']') {
        value += rawText[i]!
        i += 1
      }
      if (rawText[i] === ']') i += 1
      tokens.push({ kind: 'quoted', raw: value, upper: value.toUpperCase(), lower: value.toLowerCase() })
      continue
    }

    // Word / identifier
    if (/[A-Za-z_]/.test(ch)) {
      let value = ch
      i += 1
      while (i < length && /[A-Za-z0-9_]/.test(rawText[i]!)) {
        value += rawText[i]!
        i += 1
      }
      tokens.push({ kind: 'word', raw: value, upper: value.toUpperCase(), lower: value.toLowerCase() })
      continue
    }

    // Number
    if (/[0-9]/.test(ch)) {
      let value = ch
      i += 1
      while (i < length && /[0-9.]/.test(rawText[i]!)) {
        value += rawText[i]!
        i += 1
      }
      tokens.push({ kind: 'number', raw: value, upper: value, lower: value })
      continue
    }

    // Punctuation / operators
    tokens.push({ kind: 'punct', raw: ch, upper: ch, lower: ch })
    i += 1
  }

  return tokens
}

function isIdentToken(tok: SqlToken | undefined): tok is SqlToken {
  return tok !== undefined && (tok.kind === 'word' || tok.kind === 'quoted')
}

function isMixedTitleCaseWord(tok: SqlToken): boolean {
  return (
    tok.kind === 'word'
    && tok.raw.length >= 2
    && /^[A-Z][a-z]+$/.test(tok.raw)
  )
}

function readQualifiedTableName(
  tokens: readonly SqlToken[],
  startIndex: number,
): { name: string; nextIndex: number } | undefined {
  const first = tokens[startIndex]
  if (!isIdentToken(first)) return undefined
  if (tokens[startIndex + 1]?.raw === '.' && isIdentToken(tokens[startIndex + 2])) {
    return { name: tokens[startIndex + 2]!.lower, nextIndex: startIndex + 3 }
  }
  return { name: first.lower, nextIndex: startIndex + 1 }
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i += 1) {
    const raw = tokens[i]!.raw
    if (raw === '(') depth += 1
    else if (raw === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return tokens.length - 1
}

const FROM_CLAUSE_TERMINATORS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WINDOW',
  'RETURNING',
  'SET',
  'VALUES',
  'ON',
  'USING',
])

const JOIN_MODIFIER_KEYWORDS = new Set([
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
])

const ALIAS_STOP_KEYWORDS = new Set([
  ...FROM_CLAUSE_TERMINATORS,
  ...JOIN_MODIFIER_KEYWORDS,
  'SELECT',
  'FROM',
  'INTO',
  'UPDATE',
  'DELETE',
  'INSERT',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'WITH',
  'AND',
  'OR',
])

const SQL_CONFLICT_ACTIONS = new Set(['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK'])

const SQL_SIGNAL_KEYWORDS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'CROSS',
  'ORDER',
  'GROUP',
  'HAVING',
  'LIMIT',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'DISTINCT',
  'AS',
  'RETURNING',
  'VALUES',
])

const SQL_SIGNAL_PUNCT = new Set(['*', ',', '.', '(', ')', '=', '?', ':', '$', ';'])

export type SqlTableOperationKind = 'read' | 'write' | 'ddl'

export interface SqlTableOperation {
  readonly table: string
  readonly kind: SqlTableOperationKind
}

const COMPOSITION_FORBIDDEN_TRUTH_TABLES = new Set([
  'scenario_hidden_fact',
  'synthetic_case_truth',
])

function recordTableOp(
  found: Map<string, Set<SqlTableOperationKind>>,
  cteNames: ReadonlySet<string>,
  name: string,
  kind: SqlTableOperationKind,
): void {
  if (name === '__expr__' || name.startsWith('sqlite_') || cteNames.has(name)) return
  const existing = found.get(name)
  if (existing !== undefined) {
    existing.add(kind)
  } else {
    found.set(name, new Set([kind]))
  }
}

function scanFromClauseTables(
  tokens: readonly SqlToken[],
  fromIndex: number,
  found: Map<string, Set<SqlTableOperationKind>>,
  cteNames: ReadonlySet<string>,
): void {
  let idx = fromIndex + 1
  let expectTableSource = true
  let parenDepth = 0

  while (idx < tokens.length) {
    const tok = tokens[idx]!

    if (tok.raw === '(') {
      if (expectTableSource && parenDepth === 0) {
        idx = findMatchingParen(tokens, idx) + 1
        // Skip optional subquery alias
        if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'AS' && isIdentToken(tokens[idx + 1])) {
          idx += 2
        } else if (isIdentToken(tokens[idx]) && !ALIAS_STOP_KEYWORDS.has(tokens[idx]!.upper)) {
          idx += 1
        }
        expectTableSource = false
        continue
      }
      parenDepth += 1
      idx += 1
      continue
    }

    if (tok.raw === ')') {
      if (parenDepth === 0) break
      parenDepth -= 1
      idx += 1
      continue
    }

    if (parenDepth > 0) {
      idx += 1
      continue
    }

    if (tok.raw === ';') break

    if (expectTableSource) {
      const table = readQualifiedTableName(tokens, idx)
      if (table === undefined) break
      // Reject table-valued function calls like json_each(...)
      if (tokens[table.nextIndex]?.raw === '(') {
        idx = findMatchingParen(tokens, table.nextIndex) + 1
      } else {
        recordTableOp(found, cteNames, table.name, 'read')
        idx = table.nextIndex
      }
      // Skip optional table alias (`AS alias` or `alias`)
      if (tokens[idx]?.kind === 'word' && tokens[idx]!.upper === 'AS' && isIdentToken(tokens[idx + 1])) {
        idx += 2
      } else if (isIdentToken(tokens[idx]) && !ALIAS_STOP_KEYWORDS.has(tokens[idx]!.upper)) {
        idx += 1
      }
      expectTableSource = false
      continue
    }

    if (tok.raw === ',') {
      expectTableSource = true
      idx += 1
      continue
    }

    if (tok.kind === 'word' && tok.upper === 'JOIN') {
      expectTableSource = true
      idx += 1
      continue
    }

    if (tok.kind === 'word' && JOIN_MODIFIER_KEYWORDS.has(tok.upper)) {
      idx += 1
      continue
    }

    if (tok.kind === 'word' && (tok.upper === 'ON' || tok.upper === 'USING')) {
      idx += 1
      continue
    }

    if (tok.kind === 'word' && FROM_CLAUSE_TERMINATORS.has(tok.upper)) {
      break
    }

    idx += 1
  }
}

function isProseSelectClause(
  tokens: readonly SqlToken[],
  selectIndex: number,
  fromIndex: number,
): boolean {
  const selectTok = tokens[selectIndex]!
  const fromTok = tokens[fromIndex]!

  // Empty projection (`Select from user`) is not valid SQL.
  if (fromIndex <= selectIndex + 1) return true

  // Mixed-case prose like "Select item from user" with lowercase "from" and no SQL markers.
  if (isMixedTitleCaseWord(selectTok) && fromTok.raw === 'from') {
    for (let i = selectIndex + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok.kind === 'punct' && SQL_SIGNAL_PUNCT.has(tok.raw)) return false
      if (tok.kind === 'word' && SQL_SIGNAL_KEYWORDS.has(tok.upper)) return false
      if (tok.kind === 'number') return false
    }
    return true
  }

  return false
}

function findMatchingFromForSelect(tokens: readonly SqlToken[], selectIndex: number): number {
  let depth = 0
  for (let i = selectIndex + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (tok.raw === '(') depth += 1
    else if (tok.raw === ')') {
      if (depth === 0) return -1
      depth -= 1
    } else if (depth === 0) {
      if (tok.raw === ';') return -1
      if (tok.kind === 'word' && tok.upper === 'FROM') return i
    }
  }
  return -1
}

function hasValidUpdateSetClause(tokens: readonly SqlToken[], setIndex: number): boolean {
  const col = tokens[setIndex + 1]
  if (col === undefined) return false
  // SET (a, b) = (...)
  if (col.raw === '(') {
    const close = findMatchingParen(tokens, setIndex + 1)
    return tokens[close + 1]?.raw === '='
  }
  if (!isIdentToken(col)) return false
  // SET col = ...
  if (tokens[setIndex + 2]?.raw === '=') return true
  // SET alias.col = ...
  if (
    tokens[setIndex + 2]?.raw === '.'
    && isIdentToken(tokens[setIndex + 3])
    && tokens[setIndex + 4]?.raw === '='
  ) {
    return true
  }
  return false
}

/**
 * Extracts SQL table operations (`read` / `write` / `ddl`) referenced in SQL queries
 * (DML, DDL, CTEs, subqueries, comma-joins, aliased UPDATEs, PRAGMA table_info)
 * while avoiding false positives on ordinary English prose strings.
 */
export function extractSqlTableOperations(rawText: string): SqlTableOperation[] {
  const tokens = tokenizeSql(rawText)
  if (tokens.length < 2) return []

  const cteNames = new Set<string>()
  const found = new Map<string, Set<SqlTableOperationKind>>()
  const statementStartIndices = new Set<number>([0])

  // Pass 1: identify statement boundaries (after `;`, `(`, set operators, CTE lists).
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (tok.raw === ';' || tok.raw === '(') {
      if (i + 1 < tokens.length) statementStartIndices.add(i + 1)
      continue
    }
    if (tok.kind === 'word' && (tok.upper === 'UNION' || tok.upper === 'INTERSECT' || tok.upper === 'EXCEPT')) {
      const nextIdx = tokens[i + 1]?.upper === 'ALL' ? i + 2 : i + 1
      if (nextIdx < tokens.length) statementStartIndices.add(nextIdx)
      continue
    }
    if (tok.kind === 'word' && tok.upper === 'WITH' && statementStartIndices.has(i)) {
      let cursor = tokens[i + 1]?.upper === 'RECURSIVE' ? i + 2 : i + 1
      while (cursor < tokens.length) {
        const cteIdent = tokens[cursor]
        if (!isIdentToken(cteIdent)) break
        let next = cursor + 1
        // Optional column list: cte(a, b)
        if (tokens[next]?.raw === '(') {
          next = findMatchingParen(tokens, next) + 1
        }
        if (tokens[next]?.upper !== 'AS') break
        next += 1
        // Optional SQLite MATERIALIZED / NOT MATERIALIZED hint
        if (tokens[next]?.upper === 'NOT' && tokens[next + 1]?.upper === 'MATERIALIZED') {
          next += 2
        } else if (tokens[next]?.upper === 'MATERIALIZED') {
          next += 1
        }
        if (tokens[next]?.raw !== '(') break
        cteNames.add(cteIdent.lower)
        const closeIdx = findMatchingParen(tokens, next)
        cursor = closeIdx + 1
        if (tokens[cursor]?.raw === ',') {
          cursor += 1
          continue
        }
        statementStartIndices.add(cursor)
        break
      }
    }
  }

  // Pass 2: parse SQL statements at statement boundaries.
  for (let i = 0; i < tokens.length; i += 1) {
    if (!statementStartIndices.has(i)) continue
    const tok = tokens[i]!
    if (tok.kind !== 'word') continue

    // SELECT ... FROM t1 [alias], t2 [alias] [JOIN t3 ...]
    if (tok.upper === 'SELECT') {
      const fromIndex = findMatchingFromForSelect(tokens, i)
      if (fromIndex !== -1 && !isProseSelectClause(tokens, i, fromIndex)) {
        scanFromClauseTables(tokens, fromIndex, found, cteNames)
      }
      continue
    }

    // INSERT [OR <action>] INTO tbl (... | VALUES | SELECT | DEFAULT VALUES | WITH)
    // REPLACE INTO tbl (... | VALUES | SELECT | DEFAULT VALUES | WITH)
    if (tok.upper === 'INSERT' || tok.upper === 'REPLACE') {
      let cursor = i + 1
      if (
        tok.upper === 'INSERT'
        && tokens[cursor]?.upper === 'OR'
        && tokens[cursor + 1] !== undefined
        && SQL_CONFLICT_ACTIONS.has(tokens[cursor + 1]!.upper)
      ) {
        cursor += 2
      }
      if (tokens[cursor]?.upper !== 'INTO') continue
      const table = readQualifiedTableName(tokens, cursor + 1)
      if (table === undefined) continue
      let after = table.nextIndex
      if (tokens[after]?.upper === 'AS' && isIdentToken(tokens[after + 1])) {
        after += 2
      }
      // Optional column list (...)
      if (tokens[after]?.raw === '(') {
        recordTableOp(found, cteNames, table.name, 'write')
        const closeCol = findMatchingParen(tokens, after)
        const follow = tokens[closeCol + 1]
        if (follow?.upper === 'SELECT' || follow?.upper === 'WITH') {
          statementStartIndices.add(closeCol + 1)
        }
        continue
      }
      const follow = tokens[after]
      if (
        follow?.upper === 'VALUES'
        || follow?.upper === 'SELECT'
        || follow?.upper === 'WITH'
        || (follow?.upper === 'DEFAULT' && tokens[after + 1]?.upper === 'VALUES')
      ) {
        recordTableOp(found, cteNames, table.name, 'write')
        if (follow.upper === 'SELECT' || follow.upper === 'WITH') {
          statementStartIndices.add(after)
        }
      }
      continue
    }

    // UPDATE [OR <action>] tbl [[AS] alias] SET col = ... [FROM ...]
    if (tok.upper === 'UPDATE') {
      let cursor = i + 1
      if (
        tokens[cursor]?.upper === 'OR'
        && tokens[cursor + 1] !== undefined
        && SQL_CONFLICT_ACTIONS.has(tokens[cursor + 1]!.upper)
      ) {
        cursor += 2
      }
      const table = readQualifiedTableName(tokens, cursor)
      if (table === undefined) continue
      let after = table.nextIndex
      if (tokens[after]?.upper === 'AS' && isIdentToken(tokens[after + 1])) {
        after += 2
      } else if (
        isIdentToken(tokens[after])
        && tokens[after]!.upper !== 'SET'
        && !ALIAS_STOP_KEYWORDS.has(tokens[after]!.upper)
      ) {
        after += 1
      }
      if (tokens[after]?.upper === 'SET' && hasValidUpdateSetClause(tokens, after)) {
        recordTableOp(found, cteNames, table.name, 'write')
        // Also support SQLite `UPDATE ... SET ... FROM other_tbl`
        let depth = 0
        for (let scan = after + 1; scan < tokens.length; scan += 1) {
          const s = tokens[scan]!
          if (s.raw === '(') depth += 1
          else if (s.raw === ')') {
            if (depth === 0) break
            depth -= 1
          } else if (depth === 0) {
            if (s.raw === ';') break
            if (s.kind === 'word' && s.upper === 'FROM') {
              scanFromClauseTables(tokens, scan, found, cteNames)
              break
            }
          }
        }
      }
      continue
    }

    // DELETE FROM tbl [[AS] alias] [WHERE | RETURNING | ORDER | LIMIT | ; | EOF]
    if (tok.upper === 'DELETE' && tokens[i + 1]?.upper === 'FROM') {
      const table = readQualifiedTableName(tokens, i + 2)
      if (table === undefined) continue
      let after = table.nextIndex
      if (tokens[after]?.upper === 'AS' && isIdentToken(tokens[after + 1])) {
        after += 2
      } else if (
        isIdentToken(tokens[after])
        && !ALIAS_STOP_KEYWORDS.has(tokens[after]!.upper)
        && tokens[after + 1] !== undefined
        && (
          tokens[after + 1]!.upper === 'WHERE'
          || tokens[after + 1]!.upper === 'RETURNING'
          || tokens[after + 1]!.upper === 'ORDER'
          || tokens[after + 1]!.upper === 'LIMIT'
          || tokens[after + 1]!.raw === ';'
          || tokens[after + 1]!.raw === ')'
        )
      ) {
        after += 1
      }
      const nextTok = tokens[after]
      const validDeleteTail = nextTok === undefined
        || nextTok.raw === ';'
        || nextTok.raw === ')'
        || (
          nextTok.kind === 'word'
          && (
            nextTok.upper === 'WHERE'
            || nextTok.upper === 'RETURNING'
            || nextTok.upper === 'ORDER'
            || nextTok.upper === 'LIMIT'
          )
        )
      if (validDeleteTail) {
        if (isMixedTitleCaseWord(tok) && tokens[i + 1]!.raw === 'from' && nextTok === undefined) {
          continue
        }
        recordTableOp(found, cteNames, table.name, 'write')
      }
      continue
    }

    // DDL: CREATE [TEMP|TEMPORARY|VIRTUAL] TABLE [IF NOT EXISTS] tbl (|AS|USING
    //      CREATE [UNIQUE] INDEX [IF NOT EXISTS] idx ON tbl (
    if (tok.upper === 'CREATE') {
      let cursor = i + 1
      if (
        tokens[cursor]?.upper === 'TEMP'
        || tokens[cursor]?.upper === 'TEMPORARY'
        || tokens[cursor]?.upper === 'VIRTUAL'
        || tokens[cursor]?.upper === 'UNIQUE'
      ) {
        cursor += 1
      }
      if (tokens[cursor]?.upper === 'TABLE') {
        cursor += 1
        if (
          tokens[cursor]?.upper === 'IF'
          && tokens[cursor + 1]?.upper === 'NOT'
          && tokens[cursor + 2]?.upper === 'EXISTS'
        ) {
          cursor += 3
        }
        const table = readQualifiedTableName(tokens, cursor)
        if (table !== undefined) {
          const follow = tokens[table.nextIndex]
          if (follow?.raw === '(' || follow?.upper === 'AS' || follow?.upper === 'USING') {
            recordTableOp(found, cteNames, table.name, 'ddl')
            if (follow.upper === 'AS' && (tokens[table.nextIndex + 1]?.upper === 'SELECT' || tokens[table.nextIndex + 1]?.upper === 'WITH')) {
              statementStartIndices.add(table.nextIndex + 1)
            }
          }
        }
      } else if (tokens[cursor]?.upper === 'INDEX') {
        cursor += 1
        if (
          tokens[cursor]?.upper === 'IF'
          && tokens[cursor + 1]?.upper === 'NOT'
          && tokens[cursor + 2]?.upper === 'EXISTS'
        ) {
          cursor += 3
        }
        const indexIdent = readQualifiedTableName(tokens, cursor)
        if (indexIdent !== undefined && tokens[indexIdent.nextIndex]?.upper === 'ON') {
          const table = readQualifiedTableName(tokens, indexIdent.nextIndex + 1)
          if (table !== undefined && tokens[table.nextIndex]?.raw === '(') {
            recordTableOp(found, cteNames, table.name, 'ddl')
          }
        }
      }
      continue
    }

    // DDL: ALTER TABLE tbl (ADD | RENAME | DROP)
    if (tok.upper === 'ALTER' && tokens[i + 1]?.upper === 'TABLE') {
      const table = readQualifiedTableName(tokens, i + 2)
      if (table !== undefined) {
        const action = tokens[table.nextIndex]?.upper
        if (action === 'ADD' || action === 'RENAME' || action === 'DROP') {
          recordTableOp(found, cteNames, table.name, 'ddl')
          if (action === 'RENAME' && tokens[table.nextIndex + 1]?.upper === 'TO') {
            const renamed = readQualifiedTableName(tokens, table.nextIndex + 2)
            if (renamed !== undefined) recordTableOp(found, cteNames, renamed.name, 'ddl')
          }
        }
      }
      continue
    }

    // DDL: DROP TABLE [IF EXISTS] tbl
    if (tok.upper === 'DROP' && tokens[i + 1]?.upper === 'TABLE') {
      let cursor = i + 2
      if (tokens[cursor]?.upper === 'IF' && tokens[cursor + 1]?.upper === 'EXISTS') {
        cursor += 2
      }
      const table = readQualifiedTableName(tokens, cursor)
      if (table !== undefined) {
        const nextTok = tokens[table.nextIndex]
        if (nextTok === undefined || nextTok.raw === ';' || nextTok.raw === ')') {
          recordTableOp(found, cteNames, table.name, 'ddl')
        }
      }
      continue
    }

    // PRAGMA table_info(tbl)
    if (
      tok.upper === 'PRAGMA'
      && tokens[i + 1]?.lower === 'table_info'
      && tokens[i + 2]?.raw === '('
    ) {
      const arg = tokens[i + 3]
      if (arg !== undefined && (arg.kind === 'word' || arg.kind === 'quoted' || arg.kind === 'string')) {
        recordTableOp(found, cteNames, arg.lower, 'read')
      }
    }
  }

  const operations: SqlTableOperation[] = []
  for (const table of [...found.keys()].toSorted()) {
    for (const kind of [...found.get(table)!].toSorted()) {
      operations.push({ table, kind })
    }
  }
  return operations
}

/**
 * Extracts SQL table names referenced in SQL queries (DML, DDL, CTEs, subqueries,
 * comma-joins, aliased UPDATEs, PRAGMA table_info) while avoiding false positives
 * on ordinary English prose strings.
 */
export function extractSqlTableReferences(rawText: string): string[] {
  return [...new Set(extractSqlTableOperations(rawText).map(op => op.table))].toSorted()
}

function findCyclesInGraph(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const indexMap = new Map<string, number>()
  const lowLink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  let currentIndex = 0
  const cycles: string[][] = []

  const allNodes = new Set<string>()
  for (const [node, neighbors] of graph) {
    allNodes.add(node)
    for (const neighbor of neighbors) allNodes.add(neighbor)
  }

  const strongConnect = (node: string): void => {
    indexMap.set(node, currentIndex)
    lowLink.set(node, currentIndex)
    currentIndex += 1
    stack.push(node)
    onStack.add(node)

    const neighbors = [...(graph.get(node) ?? [])].toSorted()
    for (const neighbor of neighbors) {
      if (!indexMap.has(neighbor)) {
        strongConnect(neighbor)
        lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(neighbor)!))
      } else if (onStack.has(neighbor)) {
        lowLink.set(node, Math.min(lowLink.get(node)!, indexMap.get(neighbor)!))
      }
    }

    if (lowLink.get(node) === indexMap.get(node)) {
      const component: string[] = []
      while (stack.length > 0) {
        const member = stack.pop()!
        onStack.delete(member)
        component.push(member)
        if (member === node) break
      }

      if (component.length > 1) {
        const componentSet = new Set(component)
        const start = [...component].toSorted()[0]!
        const cyclePath = traceCycleInComponent(start, componentSet, graph)
        cycles.push(cyclePath)
      } else if (component.length === 1) {
        const single = component[0]!
        if (graph.get(single)?.has(single) === true) {
          cycles.push([single, single])
        }
      }
    }
  }

  for (const node of [...allNodes].toSorted()) {
    if (!indexMap.has(node)) {
      strongConnect(node)
    }
  }

  return cycles
}

function traceCycleInComponent(
  start: string,
  component: ReadonlySet<string>,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const path: string[] = []
  const pathIndex = new Map<string, number>()

  const dfs = (node: string): string[] | undefined => {
    pathIndex.set(node, path.length)
    path.push(node)

    const neighbors = [...(graph.get(node) ?? [])]
      .filter(neighbor => component.has(neighbor))
      .toSorted()

    for (const neighbor of neighbors) {
      const seenAt = pathIndex.get(neighbor)
      if (seenAt !== undefined) {
        return [...path.slice(seenAt), neighbor]
      }
      const found = dfs(neighbor)
      if (found !== undefined) return found
    }

    path.pop()
    pathIndex.delete(node)
    return undefined
  }

  return dfs(start) ?? [...component].toSorted()
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  const existing = graph.get(from)
  if (existing !== undefined) {
    existing.add(to)
  } else {
    graph.set(from, new Set([to]))
  }
}

function listWorkspaceFiles(rootDir: string, patterns: readonly string[]): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    for (const rawPath of globSync(pattern, { cwd: rootDir })) {
      const normalized = toPosixPath(rawPath)
      if (
        normalized.includes('/node_modules/')
        || normalized.includes('/dist/')
        || normalized.includes('/.turbo/')
      ) {
        continue
      }
      found.add(normalized)
    }
  }
  return [...found].toSorted()
}

function parseServerModulePath(relPath: string): { moduleId: string; rest: string } | undefined {
  const match = /^apps\/server\/src\/modules\/([^/]+)\/(.+)$/.exec(relPath)
  if (match === null) return undefined
  const moduleId = match[1]
  const rest = match[2]
  if (moduleId === undefined || rest === undefined) return undefined
  return { moduleId, rest }
}

function parseWebFeaturePath(relPath: string): { featureId: string; rest: string } | undefined {
  const match = /^apps\/web\/src\/features\/([^/]+)\/(.+)$/.exec(relPath)
  if (match === null) return undefined
  const featureId = match[1]
  const rest = match[2]
  if (featureId === undefined || rest === undefined) return undefined
  return { featureId, rest }
}

function parseWebPluginPath(relPath: string): { pluginId: string; rest: string } | undefined {
  const match = /^apps\/web\/src\/plugins\/([^/]+)\/(.+)$/.exec(relPath)
  if (match === null) return undefined
  const pluginId = match[1]
  const rest = match[2]
  if (pluginId === undefined || rest === undefined) return undefined
  return { pluginId, rest }
}

function isTestFile(relPath: string): boolean {
  return /\.(?:test|spec|test-fixture|test-support|browser\.fixture)\.[cm]?tsx?$/.test(relPath)
}

const PACKAGE_JSON_DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

function verifyPackageJsonDependencies(
  rootDir: string,
  relPath: string,
  forbiddenMatchers: ReadonlyArray<{
    readonly matches: (depName: string) => boolean
    readonly message: (section: string, depName: string) => string
  }>,
  errors: string[],
): void {
  const absPath = resolve(rootDir, relPath)
  if (!existsSync(absPath)) return

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    errors.push(`${relPath}: failed to parse package.json (${detail})`)
    return
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    errors.push(`${relPath}: package.json root must be a JSON object`)
    return
  }

  const manifest = parsed as Record<string, unknown>
  for (const section of PACKAGE_JSON_DEPENDENCY_SECTIONS) {
    const deps = manifest[section]
    if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) continue
    for (const depName of Object.keys(deps as Record<string, unknown>)) {
      for (const rule of forbiddenMatchers) {
        if (rule.matches(depName)) {
          errors.push(`${relPath}: ${rule.message(section, depName)}`)
        }
      }
    }
  }
}

function parseWorkspacePackageId(relPath: string): string | undefined {
  const match = /^packages\/([^/]+)(?:\/|$)/.exec(relPath)
  return match?.[1]
}

function resolveSandboxOnlyTargetModule(
  specifier: string,
  resolvedTarget: string | undefined,
): string | undefined {
  if (resolvedTarget !== undefined) {
    const targetModule = parseServerModulePath(resolvedTarget)
    if (targetModule !== undefined && SANDBOX_ONLY_SERVER_MODULES.has(targetModule.moduleId)) {
      return targetModule.moduleId
    }
    const targetPackageId = parseWorkspacePackageId(resolvedTarget)
    if (targetPackageId !== undefined && SANDBOX_ONLY_SERVER_MODULES.has(targetPackageId)) {
      return targetPackageId
    }
  }
  for (const sandboxModuleId of SANDBOX_ONLY_SERVER_MODULES) {
    if (isWorkspacePackageSpecifier(specifier, sandboxModuleId)) {
      return sandboxModuleId
    }
  }
  return undefined
}

interface WorldImportCheckInput {
  readonly relPath: string
  readonly sourceLabel: string
  readonly imp: ExtractedImport
  readonly targetSandboxModule: string
}

function checkWorldImportBoundary(
  input: WorldImportCheckInput,
  ratchet: AllowlistRatchet,
  errors: string[],
): void {
  const allowlistKey = `${input.relPath} -> ${input.targetSandboxModule}`
  if (ratchet.match(allowlistKey)) return
  errors.push(
    `${input.relPath}:${input.imp.line}: world boundary violation: ${input.sourceLabel} must not import sandbox-only module "${input.targetSandboxModule}" ("${input.imp.specifier}")`,
  )
}

const MODULE_WORLDS_BY_ID: ReadonlyMap<string, readonly string[]> = new Map(
  CLINMESH_MODULE_CATALOG.map(entry => [entry.id, entry.worlds]),
)

const MODULE_DEFINITION_STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  'worlds',
  'layer',
  'tier',
  'requires',
  'optionalConsumes',
  'ownedTables',
  'providesPorts',
  'consumesPorts',
  'publishesHooks',
  'subscribesHooks',
  'register',
  'link',
  'start',
  'stop',
  'close',
])

type StaticPropNameResult =
  | { readonly kind: 'known'; readonly name: string }
  | { readonly kind: 'dynamic' }

type ResolvedObjectPropResult =
  | { readonly kind: 'found'; readonly expr: ts.Expression }
  | { readonly kind: 'opaque'; readonly node: ts.Node; readonly reason: string }
  | { readonly kind: 'missing' }

function verifyModuleWorldsConsistency(
  serverSourceFiles: ReadonlyMap<string, ts.SourceFile>,
  errors: string[],
): void {
  const sortedEntries = [...serverSourceFiles.entries()].toSorted(([a], [b]) => a.localeCompare(b))

  for (const [relPath, sourceFile] of sortedEntries) {
    const serverModule = parseServerModulePath(relPath)
    if (serverModule === undefined || serverModule.rest !== 'module.ts') continue

    const expectedWorlds = MODULE_WORLDS_BY_ID.get(serverModule.moduleId)
    if (expectedWorlds === undefined) continue

    const topLevelConsts = new Map<string, ts.Expression>()
    for (const statement of sourceFile.statements) {
      if (
        ts.isVariableStatement(statement)
        && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      ) {
        for (const decl of statement.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
            topLevelConsts.set(decl.name.text, decl.initializer)
          }
        }
      }
    }

    const resolveStaticString = (
      expr: ts.Expression,
      visited: Set<string>,
    ): string | undefined => {
      const unwrapped = unwrapExpression(expr)
      const direct = extractStringFromExpression(unwrapped)
      if (direct !== undefined) return direct
      if (ts.isIdentifier(unwrapped)) {
        if (visited.has(unwrapped.text)) return undefined
        const init = topLevelConsts.get(unwrapped.text)
        if (init === undefined) return undefined
        visited.add(unwrapped.text)
        return resolveStaticString(init, visited)
      }
      return undefined
    }

    const resolveStaticPropName = (name: ts.PropertyName): StaticPropNameResult => {
      if (ts.isComputedPropertyName(name)) {
        const computed = resolveStaticString(name.expression, new Set())
        return computed === undefined
          ? { kind: 'dynamic' }
          : { kind: 'known', name: computed }
      }
      const key = getPropertyKeyName(name)
      return key === undefined
        ? { kind: 'dynamic' }
        : { kind: 'known', name: key }
    }

    const resolveObjectPropExpr = (
      expr: ts.Expression,
      propName: string,
      visited: Set<string>,
      options: { readonly failOnOpaque: boolean },
    ): ResolvedObjectPropResult => {
      const unwrapped = unwrapExpression(expr)
      if (ts.isIdentifier(unwrapped)) {
        const key = `${unwrapped.text}:${propName}`
        if (visited.has(key)) return { kind: 'missing' }
        const init = topLevelConsts.get(unwrapped.text)
        if (init === undefined) {
          return options.failOnOpaque
            ? {
                kind: 'opaque',
                node: unwrapped,
                reason: `spread target "${unwrapped.text}" cannot be statically analyzed`,
              }
            : { kind: 'missing' }
        }
        visited.add(key)
        return resolveObjectPropExpr(init, propName, visited, options)
      }
      if (ts.isObjectLiteralExpression(unwrapped)) {
        for (let i = unwrapped.properties.length - 1; i >= 0; i -= 1) {
          const prop = unwrapped.properties[i]!
          if (ts.isPropertyAssignment(prop)) {
            const resolvedName = resolveStaticPropName(prop.name)
            if (resolvedName.kind === 'dynamic') {
              if (options.failOnOpaque) {
                return {
                  kind: 'opaque',
                  node: prop,
                  reason: 'computed property key is not statically analyzable',
                }
              }
              continue
            }
            if (resolvedName.name === propName) {
              return { kind: 'found', expr: prop.initializer }
            }
            continue
          }
          if (ts.isShorthandPropertyAssignment(prop)) {
            if (prop.name.text === propName) {
              return { kind: 'found', expr: prop.name }
            }
            continue
          }
          if (
            ts.isGetAccessorDeclaration(prop)
            || ts.isSetAccessorDeclaration(prop)
            || ts.isMethodDeclaration(prop)
          ) {
            const resolvedName = resolveStaticPropName(prop.name)
            if (resolvedName.kind === 'dynamic') {
              if (options.failOnOpaque) {
                return {
                  kind: 'opaque',
                  node: prop,
                  reason: 'computed accessor or method key is not statically analyzable',
                }
              }
              continue
            }
            if (resolvedName.name === propName) {
              return {
                kind: 'opaque',
                node: prop,
                reason: `"${propName}" must be a static property value, not an accessor or method`,
              }
            }
            continue
          }
          if (ts.isSpreadAssignment(prop)) {
            const fromSpread = resolveObjectPropExpr(
              prop.expression,
              propName,
              new Set(visited),
              options,
            )
            if (fromSpread.kind === 'found' || fromSpread.kind === 'opaque') {
              return fromSpread
            }
          }
        }
        return { kind: 'missing' }
      }
      return options.failOnOpaque
        ? {
            kind: 'opaque',
            node: unwrapped,
            reason: 'spread expression is not statically analyzable',
          }
        : { kind: 'missing' }
    }

    const hasModuleDefinitionStructure = (
      expr: ts.Expression,
      visited: Set<string>,
    ): boolean => {
      const unwrapped = unwrapExpression(expr)
      if (ts.isIdentifier(unwrapped)) {
        if (visited.has(unwrapped.text)) return false
        const init = topLevelConsts.get(unwrapped.text)
        if (init === undefined) return false
        visited.add(unwrapped.text)
        return hasModuleDefinitionStructure(init, visited)
      }
      if (!ts.isObjectLiteralExpression(unwrapped)) return false
      for (const prop of unwrapped.properties) {
        if (
          ts.isPropertyAssignment(prop)
          || ts.isGetAccessorDeclaration(prop)
          || ts.isSetAccessorDeclaration(prop)
          || ts.isMethodDeclaration(prop)
        ) {
          const resolvedName = resolveStaticPropName(prop.name)
          if (resolvedName.kind === 'known' && MODULE_DEFINITION_STRUCTURAL_KEYS.has(resolvedName.name)) {
            return true
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (MODULE_DEFINITION_STRUCTURAL_KEYS.has(prop.name.text)) {
            return true
          }
        } else if (ts.isSpreadAssignment(prop)) {
          if (hasModuleDefinitionStructure(prop.expression, new Set(visited))) {
            return true
          }
        }
      }
      return false
    }

    const hasOwnWorldsMember = (obj: ts.ObjectLiteralExpression): boolean => {
      for (const prop of obj.properties) {
        if (
          ts.isPropertyAssignment(prop)
          || ts.isGetAccessorDeclaration(prop)
          || ts.isSetAccessorDeclaration(prop)
          || ts.isMethodDeclaration(prop)
        ) {
          const resolvedName = resolveStaticPropName(prop.name)
          if (resolvedName.kind === 'known' && resolvedName.name === 'worlds') {
            return true
          }
        } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'worlds') {
          return true
        }
      }
      return false
    }

    const resolveStaticStringArray = (
      expr: ts.Expression,
      visited: Set<string>,
    ): string[] | undefined => {
      const unwrapped = unwrapExpression(expr)
      if (ts.isIdentifier(unwrapped)) {
        if (visited.has(unwrapped.text)) return undefined
        const init = topLevelConsts.get(unwrapped.text)
        if (init === undefined) return undefined
        visited.add(unwrapped.text)
        return resolveStaticStringArray(init, visited)
      }
      if (!ts.isArrayLiteralExpression(unwrapped)) return undefined
      const values: string[] = []
      for (const element of unwrapped.elements) {
        if (ts.isSpreadElement(element)) {
          const spreadValues = resolveStaticStringArray(element.expression, new Set(visited))
          if (spreadValues === undefined) return undefined
          values.push(...spreadValues)
        } else {
          const str = resolveStaticString(element, new Set())
          if (str === undefined) return undefined
          values.push(str)
        }
      }
      return values
    }

    const expectedSorted = [...expectedWorlds].toSorted()
    const reportedKeys = new Set<string>()
    let foundModuleDefinition = false

    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const idResult = resolveObjectPropExpr(node, 'id', new Set(), { failOnOpaque: false })
        const idValue = idResult.kind === 'found' ? resolveStaticString(idResult.expr, new Set()) : undefined
        const hasOwnWorlds = hasOwnWorldsMember(node)
        const isDefinitionCandidate = hasOwnWorlds
          || (idValue === serverModule.moduleId && hasModuleDefinitionStructure(node, new Set()))

        if (isDefinitionCandidate) {
          if (idValue === serverModule.moduleId) {
            foundModuleDefinition = true
          }
          const worldsResult = resolveObjectPropExpr(node, 'worlds', new Set(), { failOnOpaque: true })
          if (worldsResult.kind === 'missing') {
            const line = getLineNumber(sourceFile, node.getStart(sourceFile))
            const key = `missing:${line}`
            if (!reportedKeys.has(key)) {
              reportedKeys.add(key)
              errors.push(
                `${relPath}:${line}: module "${serverModule.moduleId}" definition must statically declare "worlds" matching CLINMESH_MODULE_CATALOG ([${expectedWorlds.join(', ')}])`,
              )
            }
          } else if (worldsResult.kind === 'opaque') {
            const opaqueLine = getLineNumber(sourceFile, worldsResult.node.getStart(sourceFile))
            const key = `opaque:${opaqueLine}`
            if (!reportedKeys.has(key)) {
              reportedKeys.add(key)
              errors.push(
                `${relPath}:${opaqueLine}: module "${serverModule.moduleId}" "worlds" cannot be statically verified (${worldsResult.reason}); must be a static string-literal array matching CLINMESH_MODULE_CATALOG ([${expectedWorlds.join(', ')}])`,
              )
            }
          } else {
            const worldsLine = getLineNumber(sourceFile, worldsResult.expr.getStart(sourceFile))
            const actualWorlds = resolveStaticStringArray(worldsResult.expr, new Set())
            if (actualWorlds === undefined) {
              const key = `nonstatic:${worldsLine}`
              if (!reportedKeys.has(key)) {
                reportedKeys.add(key)
                errors.push(
                  `${relPath}:${worldsLine}: module "${serverModule.moduleId}" "worlds" must be a static string-literal array matching CLINMESH_MODULE_CATALOG ([${expectedWorlds.join(', ')}])`,
                )
              }
            } else {
              const hasDuplicates = new Set(actualWorlds).size !== actualWorlds.length
              const actualSorted = [...actualWorlds].toSorted()
              const matches = !hasDuplicates
                && actualSorted.length === expectedSorted.length
                && actualSorted.every((world, index) => world === expectedSorted[index])
              if (!matches) {
                const key = `mismatch:${worldsLine}`
                if (!reportedKeys.has(key)) {
                  reportedKeys.add(key)
                  errors.push(
                    `${relPath}:${worldsLine}: module "${serverModule.moduleId}" declares worlds [${actualWorlds.join(', ')}], expected [${expectedWorlds.join(', ')}] matching CLINMESH_MODULE_CATALOG`,
                  )
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(sourceFile)

    if (!foundModuleDefinition) {
      errors.push(
        `${relPath}:1: module "${serverModule.moduleId}" module.ts must declare a ModuleDefinition with id "${serverModule.moduleId}" and worlds [${expectedWorlds.join(', ')}] matching CLINMESH_MODULE_CATALOG`,
      )
    }
  }
}


function isPermittedPatientSpecifier(specifier: string): boolean {
  if (
    specifier === 'react'
    || specifier === 'react-dom'
    || specifier === 'react-dom/client'
    || specifier === 'lucide-react'
    || specifier === 'zod/mini'
    || specifier === '@clinmesh/contracts/patient-channel'
    || specifier === '@clinmesh/contracts/visit-fact-display'
    || specifier === '@clinmesh/openui/patient'
    || specifier === '@clinmesh/ui/styles.css'
  ) {
    return true
  }
  return specifier.startsWith('@clinmesh/ui/components/')
    || specifier.startsWith('@clinmesh/ui/hooks/')
    || specifier.startsWith('@clinmesh/ui/lib/')
}

function checkPatientSources(root: string, errors: string[]) {
  const dir = resolve(root, 'apps/patient-h5/src')
  if (!existsSync(dir)) return
  const files = globSync('**/*.{ts,tsx,js,jsx,mjs,mts}', { cwd: dir }).map(file => resolve(dir, file))
  const contract = resolve(root, 'packages/contracts/src/patient-channel.ts')
  if (existsSync(contract)) files.push(contract)
  // 患者端与医生端共用的就诊事实展示文件：只允许对就诊事实合同做类型引用，不得把合同运行时带进患者包
  const factDisplay = resolve(root, 'packages/contracts/src/visit-fact-display.ts')
  if (existsSync(factDisplay)) files.push(factDisplay)
  for (const file of files) {
    const source = extractSourceSignals(file, readFileSync(file, 'utf8'))
    const local = file.replaceAll(sep, '/')
    if (source.nonLiteralDynamicImportLines.length) errors.push(local + ': dynamic import must be literal')
    for (const { specifier, isTypeOnly } of source.imports) {
      if (file === contract && specifier === 'zod/mini') continue
      if (file === factDisplay) {
        if (isTypeOnly && specifier === './visit-facts.ts') continue
        errors.push(local + ': forbidden patient dependency ' + specifier)
        continue
      }
      if (file !== contract && (isPermittedPatientSpecifier(specifier) ||
        (specifier.startsWith('.') && resolve(file, '..', specifier).startsWith(dir + sep)))) continue
      errors.push(local + ': forbidden patient dependency ' + specifier)
    }
  }
}

export function verifyPackageBoundaries(
  rootDir: string,
  options: VerifyPackageBoundariesOptions = {},
): BoundaryVerificationResult {
  const errors: string[] = []
  checkPatientSources(rootDir, errors)
  const isDefaultRepoRoot = resolve(rootDir) === DEFAULT_REPO_ROOT
  const crossModuleForeignKeyAllowlist = options.crossModuleForeignKeyAllowlist
    ?? (isDefaultRepoRoot ? LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST : [])
  const worldImportAllowlist = options.worldImportAllowlist
    ?? (isDefaultRepoRoot ? LEGACY_WORLD_IMPORT_ALLOWLIST : [])
  const scenarioEpochStateSqlAllowlist = options.scenarioEpochStateSqlAllowlist
    ?? (isDefaultRepoRoot ? LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST : [])

  const worldImportRatchet = new AllowlistRatchet(
    {
      allowlist: worldImportAllowlist,
      mode: 'per-key',
      formatDuplicateError: entry =>
        `apps/server/src: duplicate world import allowlist entry "${entry}"`,
      formatStaleError: entry =>
        `apps/server/src: stale world import allowlist entry "${entry}" no longer exists; remove it from LEGACY_WORLD_IMPORT_ALLOWLIST`,
    },
    errors,
  )

  const scenarioEpochStateSqlRatchet = new AllowlistRatchet(
    {
      allowlist: scenarioEpochStateSqlAllowlist,
      mode: 'per-key',
      formatDuplicateError: entry =>
        `apps/server/src: duplicate scenario_epoch_state SQL allowlist entry "${entry}"`,
      formatStaleError: entry =>
        `apps/server/src: stale scenario_epoch_state SQL allowlist entry "${entry}" no longer references scenario_epoch_state; remove it from LEGACY_SCENARIO_EPOCH_STATE_SQL_ALLOWLIST`,
    },
    errors,
  )

  // Retired flat apps/server/src/application/ directory must not exist (catches empty dirs and non-TS files).
  const retiredApplicationDir = resolve(rootDir, 'apps/server/src/application')
  if (existsSync(retiredApplicationDir)) {
    errors.push(
      'apps/server/src/application: flat apps/server/src/application/ directory is retired (M4b) and must not exist; move kernel primitives to apps/server/src/kernel/ and module logic to apps/server/src/modules/<id>/',
    )
  }

  // Retired apps/server/src/composition/ directory must not exist (catches empty dirs and non-TS files).
  const retiredCompositionDir = resolve(rootDir, 'apps/server/src/composition')
  if (existsSync(retiredCompositionDir)) {
    errors.push(
      'apps/server/src/composition: apps/server/src/composition/ directory is retired (W2-2) and must not exist; wire cross-module collaborations via ModuleHost.link() ports instead',
    )
  }

  // Retired flat apps/web/src/app/ directory must not exist (catches empty dirs and non-TS files).
  const retiredWebAppDir = resolve(rootDir, 'apps/web/src/app')
  if (existsSync(retiredWebAppDir)) {
    errors.push(
      'apps/web/src/app: flat apps/web/src/app/ directory is retired (M6b) and must not exist; move app shell primitives to apps/web/src/shell/ and domain modules to apps/web/src/features/<id>/',
    )
  }

  const allFiles = listWorkspaceFiles(rootDir, [
    'packages/contracts/**/*.{ts,tsx}',
    'packages/core/**/*.{ts,tsx}',
    'packages/ontology/**/*.{ts,tsx}',
    'packages/ui/**/*.{ts,tsx}',
    'packages/openui/**/*.{ts,tsx}',
    'packages/data-foundation/**/*.{ts,tsx}',
    'packages/agent-mirage/**/*.{ts,tsx}',
    'apps/server/src/**/*.{ts,tsx}',
    'apps/web/src/**/*.{ts,tsx}',
  ])
  const knownFiles = new Set(allFiles)

  // 0. Enforce workspace package.json dependency boundaries (prevent ghost dependency re-introduction).
  verifyPackageJsonDependencies(
    rootDir,
    'packages/agent-mirage/package.json',
    [
      {
        matches: dep => isWorkspacePackageSpecifier(dep, 'data-foundation'),
        message: (section, dep) =>
          `agent-mirage must not declare "${dep}" in ${section} (ghost dependency removed; agent-mirage only depends on @clinmesh/contracts)`,
      },
    ],
    errors,
  )
  verifyPackageJsonDependencies(
    rootDir,
    'packages/data-foundation/package.json',
    [
      {
        matches: dep => isWorkspacePackageSpecifier(dep, 'agent-mirage') || isMirageSpecifier(dep),
        message: (section, dep) =>
          `data-foundation must not declare "${dep}" in ${section} (zero Mirage dependency boundary)`,
      },
    ],
    errors,
  )

  // 0b. Enforce protocol-boundary gate on core/server package.json manifests:
  // core packages and apps/server must not declare HL7 v2, SOAP, HL7 v3, CDA, or FHIR R4 converter deps.
  const protocolProtectedManifests = [
    'apps/server/package.json',
    'packages/contracts/package.json',
    'packages/core/package.json',
    'packages/ontology/package.json',
    'packages/ui/package.json',
    'packages/openui/package.json',
    'packages/data-foundation/package.json',
    'packages/agent-mirage/package.json',
  ]
  for (const manifestRelPath of protocolProtectedManifests) {
    verifyPackageJsonDependencies(
      rootDir,
      manifestRelPath,
      [
        {
          matches: dep => matchForbiddenHospitalProtocolDependency(dep) !== undefined,
          message: (section, dep) => {
            const match = matchForbiddenHospitalProtocolDependency(dep)!
            return `core/server manifest must not declare ${match.label} dependency "${dep}" in ${section} (protocol translation stays outside core; internal FHIR is R5-only)`
          },
        },
      ],
      errors,
    )
  }

  // 1. Resolve table ownership manifest (from rootDir if present, else canonical manifest).
  const manifestPath = resolve(rootDir, 'apps/server/src/kernel/table-ownership.ts')
  const drizzleDir = resolve(rootDir, 'apps/server/drizzle')
  const hasLocalManifest = existsSync(manifestPath)
  const hasDrizzleDir = existsSync(drizzleDir)

  let ownershipManifest: ParsedOwnershipManifest = {
    tables: TABLE_OWNERSHIP_MANIFEST,
    prefixes: TABLE_PREFIX_OWNERSHIP,
    parseErrors: [],
  }

  if (hasLocalManifest) {
    const manifestSource = readFileSync(manifestPath, 'utf8')
    ownershipManifest = parseTableOwnershipManifestSource(manifestPath, manifestSource)
    errors.push(...ownershipManifest.parseErrors)
    for (const [table, entry] of Object.entries(ownershipManifest.tables)) {
      if (!ALLOWED_TABLE_OWNER_IDS.has(entry.owner)) {
        errors.push(
          `apps/server/src/kernel/table-ownership.ts: table "${table}" has unknown owner "${entry.owner}" (must be "kernel" or a module ID in CLINMESH_MODULE_CATALOG)`,
        )
      }
    }
    for (const rule of ownershipManifest.prefixes) {
      if (!ALLOWED_TABLE_OWNER_IDS.has(rule.owner)) {
        errors.push(
          `apps/server/src/kernel/table-ownership.ts: table prefix "${rule.prefix}" has unknown owner "${rule.owner}" (must be "kernel" or a module ID in CLINMESH_MODULE_CATALOG)`,
        )
      }
    }
  }

  if (hasDrizzleDir) {
    if (!hasLocalManifest) {
      errors.push(
        'apps/server/src/kernel/table-ownership.ts: table ownership manifest is missing while apps/server/drizzle/ exists',
      )
    } else {
      const activeTables = parseActiveMigrationTables(drizzleDir)
      const activeSet = new Set(activeTables)
      for (const table of activeTables) {
        if (lookupManifestOwner(ownershipManifest, table) === undefined) {
          errors.push(
            `apps/server/src/kernel/table-ownership.ts: active migration table "${table}" has no registered owner`,
          )
        }
      }
      for (const [table, entry] of Object.entries(ownershipManifest.tables)) {
        if (entry.runtimeCreated === true) continue
        if (!activeSet.has(table)) {
          errors.push(
            `apps/server/src/kernel/table-ownership.ts: manifest table "${table}" does not exist in active migrations`,
          )
        }
      }
      verifyCrossModuleForeignKeys(
        drizzleDir,
        ownershipManifest,
        crossModuleForeignKeyAllowlist,
        errors,
      )
    }
  }

  // Graphs for cycle detection across modules, inside modules, inside kernel, and across web features.
  const moduleGraph = new Map<string, Set<string>>()
  const internalModuleGraphs = new Map<string, Map<string, Set<string>>>()
  const kernelFileGraph = new Map<string, Set<string>>()
  const webFeatureGraph = new Map<string, Set<string>>()
  const webShellFeatureGraph = new Map<string, Set<string>>()
  const serverSourceFiles = new Map<string, ts.SourceFile>()

  let checkedFiles = 0

  for (const relPath of allFiles) {
    const isContracts = relPath.startsWith('packages/contracts/')
    const isCore = relPath.startsWith('packages/core/')
    const isOntology = relPath.startsWith('packages/ontology/')
    const isUi = relPath.startsWith('packages/ui/')
    const isOpenUi = relPath.startsWith('packages/openui/')
    const isDataFoundation = relPath.startsWith('packages/data-foundation/')
    const isAgentMirage = relPath.startsWith('packages/agent-mirage/')
    const isLegacyServerDomain = relPath.startsWith('apps/server/src/domain/')
    const isServerKernel = relPath.startsWith('apps/server/src/kernel/')
    const isServerComposition = relPath.startsWith('apps/server/src/composition/')
    const serverModule = parseServerModulePath(relPath)
    const isOtherServerSource = relPath.startsWith('apps/server/src/')
      && !isServerKernel
      && serverModule === undefined
    const isWebSource = relPath.startsWith('apps/web/src/')
    const isWebShell = relPath.startsWith('apps/web/src/shell/')
    const webFeature = parseWebFeaturePath(relPath)
    const webPlugin = parseWebPluginPath(relPath)

    if (
      !isContracts
      && !isCore
      && !isOntology
      && !isUi
      && !isOpenUi
      && !isDataFoundation
      && !isAgentMirage
      && !isLegacyServerDomain
      && !isServerKernel
      && serverModule === undefined
      && !isOtherServerSource
      && !isWebSource
    ) {
      continue
    }

    checkedFiles += 1
    const absPath = resolve(rootDir, relPath)
    const content = readFileSync(absPath, 'utf8')
    const isNonTestServerSrc = relPath.startsWith('apps/server/src/') && !isTestFile(relPath)
    const collectStrings = isNonTestServerSrc
    const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind)
    if (isNonTestServerSrc) {
      serverSourceFiles.set(relPath, sourceFile)
    }
    const signals = extractSourceSignalsFromAst(sourceFile, { collectStrings })

    // 1b. Business Clock encapsulation gate: forbid direct SQL access to `scenario_epoch_state`
    // in non-test server sources outside `kernel/business-clock.ts`, `kernel/table-ownership.ts`,
    // and the explicit legacy offline migration ratchet (`payment-cutover.ts`).
    if (isNonTestServerSrc && !SCENARIO_EPOCH_STATE_OWNER_FILES.has(relPath)) {
      const reportedEpochStateLines = new Set<number>()
      for (const literal of signals.stringLiterals) {
        if (
          !reportedEpochStateLines.has(literal.line)
          && extractSqlTableReferences(literal.text).includes('scenario_epoch_state')
        ) {
          reportedEpochStateLines.add(literal.line)
          if (!scenarioEpochStateSqlRatchet.match(relPath)) {
            errors.push(
              `${relPath}:${literal.line}: direct SQL access to "scenario_epoch_state" is forbidden outside kernel/business-clock.ts (use BusinessClock instead)`,
            )
          }
        }
      }
    }

    // 2. Shared workspace packages rules (aligned with packages/AGENTS.md)
    const isPlatformAgnosticCoreSrc = (
      relPath.startsWith('packages/contracts/src/')
      || relPath.startsWith('packages/core/src/')
      || relPath.startsWith('packages/ontology/src/')
      || isLegacyServerDomain
    )
      && relPath !== 'packages/ontology/src/node.ts'
      && !isTestFile(relPath)

    if (isPlatformAgnosticCoreSrc) {
      for (const imp of signals.imports) {
        if (isNodeBuiltinSpecifier(imp.specifier)) {
          errors.push(
            `${relPath}:${imp.line}: platform-agnostic core src/** must not import node:* modules (use explicit @clinmesh/ontology/node subpath for Node I/O) ("${imp.specifier}")`,
          )
        }
      }
    }

    if (isContracts) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isHonoSpecifier(imp.specifier)
          || isReactSpecifier(imp.specifier)
          || isElectronSpecifier(imp.specifier)
          || isSqliteOrDrizzleDriverSpecifier(imp.specifier)
          || isNodeProcessSpecifier(imp.specifier)
          || isWorkspacePackageSpecifier(imp.specifier, 'core')
          || isWorkspacePackageSpecifier(imp.specifier, 'ontology')
          || isWorkspacePackageSpecifier(imp.specifier, 'ui')
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('apps/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: contracts must stay independent of runtime frameworks, other workspace packages, and platform APIs ("${imp.specifier}")`,
          )
        }
      }
      for (const access of signals.accesses) {
        errors.push(
          `${relPath}:${access.line}: contracts must stay independent of DOM, storage, and environment globals ("${access.expression}")`,
        )
      }
    }

    if (isCore) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isHonoSpecifier(imp.specifier)
          || isReactSpecifier(imp.specifier)
          || isElectronSpecifier(imp.specifier)
          || isSqliteOrDrizzleDriverSpecifier(imp.specifier)
          || isNodeProcessSpecifier(imp.specifier)
          || isWorkspacePackageSpecifier(imp.specifier, 'ontology')
          || isWorkspacePackageSpecifier(imp.specifier, 'ui')
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('apps/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: core must only depend on contracts and platform-neutral libraries ("${imp.specifier}")`,
          )
        }
      }
      for (const access of signals.accesses) {
        errors.push(
          `${relPath}:${access.line}: core must stay independent of DOM, storage, and environment globals ("${access.expression}")`,
        )
      }
    }

    if (isOntology) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isHonoSpecifier(imp.specifier)
          || isReactSpecifier(imp.specifier)
          || isSqliteOrDrizzleDriverSpecifier(imp.specifier)
          || isNodeProcessSpecifier(imp.specifier)
          || isWorkspacePackageSpecifier(imp.specifier, 'core')
          || isWorkspacePackageSpecifier(imp.specifier, 'ui')
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('apps/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: ontology must only depend on contracts and platform-neutral libraries (forbids core, Hono, React, SQLite drivers, UI, and server; got "${imp.specifier}")`,
          )
        }
      }
      for (const access of signals.accesses) {
        if (access.kind === 'env') {
          errors.push(
            `${relPath}:${access.line}: ontology must not access environment variables ("${access.expression}")`,
          )
        }
      }
    }

    if (isUi) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isWorkspacePackageSpecifier(imp.specifier, 'core')
          || isWorkspacePackageSpecifier(imp.specifier, 'ontology')
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('apps/server/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: ui primitives must not depend on business core, ontology, data-foundation, or server ("${imp.specifier}")`,
          )
        }
      }
    }

    if (isOpenUi && !isTestFile(relPath)) {
      const isOpenUiValidator = relPath.startsWith('packages/openui/src/validator/')
      const isOpenUiPatient = relPath.startsWith('packages/openui/src/patient/')
      const isOpenUiClinical = relPath.startsWith('packages/openui/src/clinical/')
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isWorkspacePackageSpecifier(imp.specifier, 'core')
          || isWorkspacePackageSpecifier(imp.specifier, 'ontology')
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('apps/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: openui must not depend on business core, ontology, data-foundation, agent-mirage, or apps ("${imp.specifier}")`,
          )
        }
        if (isOpenUiValidator) {
          if (
            isReactSpecifier(imp.specifier)
            || imp.specifier === 'chart.js'
            || imp.specifier.startsWith('chart.js/')
            || imp.specifier === '@openuidev/react-lang'
            || imp.specifier.startsWith('@openuidev/react-lang/')
            || isWorkspacePackageSpecifier(imp.specifier, 'ui')
            || resolved?.startsWith('packages/openui/src/clinical/') === true
            || resolved?.startsWith('packages/openui/src/patient/') === true
          ) {
            errors.push(
              `${relPath}:${imp.line}: @clinmesh/openui/validator must stay pure runtime without React, UI, chart.js, or renderer subpaths ("${imp.specifier}")`,
            )
          }
        } else if (isOpenUiPatient) {
          if (
            imp.specifier === 'chart.js'
            || imp.specifier.startsWith('chart.js/')
            || resolved?.startsWith('packages/openui/src/clinical/') === true
          ) {
            errors.push(
              `${relPath}:${imp.line}: @clinmesh/openui/patient must not import chart.js or clinical renderer modules ("${imp.specifier}")`,
            )
          }
        } else if (isOpenUiClinical) {
          if (resolved?.startsWith('packages/openui/src/patient/') === true) {
            errors.push(
              `${relPath}:${imp.line}: @clinmesh/openui/clinical must not import patient renderer modules ("${imp.specifier}")`,
            )
          }
        }
      }
    }

    if (isDataFoundation) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isReactSpecifier(imp.specifier)
          || isHonoSpecifier(imp.specifier)
          || isWorkspacePackageSpecifier(imp.specifier, 'ui')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isMirageSpecifier(imp.specifier)
          || resolved?.startsWith('apps/server/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: data-foundation may depend on contracts but must not import React, Hono, UI, agent-mirage, @struktoai/mirage-*, or server internals ("${imp.specifier}")`,
          )
        }
      }
    }

    if (isAgentMirage) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isReactSpecifier(imp.specifier)
          || isHonoSpecifier(imp.specifier)
          || isSqliteOrDrizzleDriverSpecifier(imp.specifier)
          || isWorkspacePackageSpecifier(imp.specifier, 'data-foundation')
          || isWorkspacePackageSpecifier(imp.specifier, 'ui')
          || isWorkspacePackageSpecifier(imp.specifier, 'server')
          || resolved?.startsWith('packages/data-foundation/') === true
          || resolved?.startsWith('apps/server/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: agent-mirage may depend on contracts but must not import data-foundation, React, Hono, SQLite/Drizzle drivers, UI, or server internals ("${imp.specifier}")`,
          )
        }
      }
    }

    // 3. Pure server domain rule (legacy apps/server/src/domain/ AND modules/*/domain/)
    const isModuleDomain = serverModule !== undefined && serverModule.rest.startsWith('domain/')
    if (isLegacyServerDomain || isModuleDomain) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          isHonoSpecifier(imp.specifier)
          || isReactSpecifier(imp.specifier)
          || isSqliteOrDrizzleDriverSpecifier(imp.specifier)
          || isNodeFsSpecifier(imp.specifier)
          || isNodeProcessSpecifier(imp.specifier)
          || resolved?.startsWith('apps/server/src/infrastructure/sqlite/') === true
        ) {
          errors.push(
            `${relPath}:${imp.line}: server domain must stay pure (forbids Hono, React, SQLite/Drizzle drivers, infrastructure/sqlite, node:fs, and node:process; got "${imp.specifier}")`,
          )
        }
      }
      for (const access of signals.accesses) {
        if (access.kind === 'env') {
          errors.push(
            `${relPath}:${access.line}: server domain must not access environment variables ("${access.expression}")`,
          )
        }
      }
    }

    if (relPath.startsWith('apps/server/src/') && !isTestFile(relPath)) {
      for (const imp of signals.imports) {
        if (
          imp.specifier === '@clinmesh/openui/clinical'
          || imp.specifier === '@clinmesh/openui/patient'
          || imp.specifier === '@clinmesh/openui'
        ) {
          errors.push(
            `${relPath}:${imp.line}: server code may only import @clinmesh/openui/validator (forbids React/DOM subpath "${imp.specifier}")`,
          )
        }
      }
    }

    // 4. Server kernel (L0) rules
    if (isServerKernel) {
      if (!isTestFile(relPath)) {
        for (const literal of signals.stringLiterals) {
          for (const table of extractSqlTableReferences(literal.text)) {
            const owner = lookupManifestOwner(ownershipManifest, table)?.owner
            if (owner !== 'kernel') {
              errors.push(
                `${relPath}:${literal.line}: kernel (L0) must not directly query table "${table}" owned by "${owner ?? 'unregistered'}"`,
              )
            }
          }
        }
      }
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved === undefined) continue
        if (resolved.startsWith('apps/server/src/modules/')) {
          errors.push(
            `${relPath}:${imp.line}: kernel (L0) must not import from server modules ("${resolved}")`,
          )
        } else if (resolved.startsWith('apps/server/src/kernel/') && resolved !== relPath) {
          addEdge(kernelFileGraph, relPath, resolved)
        }
      }
    }

    // 5. Retired flat apps/server/src/application/ directory & non-module server files (app.ts, runtime.ts, composition/**, etc.):
    // forbid ANY file in apps/server/src/application/ and forbid deep module imports from non-module server files.
    if (relPath.startsWith('apps/server/src/application/')) {
      errors.push(
        `${relPath}: flat apps/server/src/application/ directory is retired (M4b); move kernel primitives to apps/server/src/kernel/ and module logic to apps/server/src/modules/<id>/`,
      )
    }

    if (relPath.startsWith('apps/server/src/composition/')) {
      errors.push(
        `${relPath}: apps/server/src/composition/ directory is retired (W2-2); wire cross-module collaborations via ModuleHost.link() ports instead`,
      )
    }

    // 5b. Optional plugin isolation rules inside apps/server/src/** (W2-7):
    // - Plugin-only external packages (`@open-artifact/*`, `@clinmesh/agent-mirage`, `@struktoai/mirage-*`, `@duckdb/*`)
    //   may only be imported inside their owning optional plugin directory.
    // - Core/domain modules, kernel, non-module server files, and sibling plugins must NEVER statically import
    //   any optional plugin module directory (`apps/server/src/modules/<optional>/**`). On-demand loading goes
    //   exclusively through `optional-plugin-loader.ts` (`import.meta.glob` + filesystem fallback).
    if (relPath.startsWith('apps/server/src/') && !isTestFile(relPath)) {
      for (const imp of signals.imports) {
        if (!relPath.startsWith('apps/server/src/modules/agent-mirage/') && !imp.isTypeOnly) {
          if (
            isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
            || isMirageSpecifier(imp.specifier)
          ) {
            errors.push(
              `${relPath}:${imp.line}: server code outside modules/agent-mirage/ must not import "${imp.specifier}" directly (keep Mirage isolated behind lazy OptionalModuleLoader in modules/agent-mirage/)`,
            )
            continue
          }
        }
        if (!relPath.startsWith('apps/server/src/modules/collaboration-canvas/')) {
          if (isOpenArtifactSpecifier(imp.specifier)) {
            errors.push(
              `${relPath}:${imp.line}: server code outside modules/collaboration-canvas/ must not import "${imp.specifier}" (keep @open-artifact/* isolated inside optional plugin modules/collaboration-canvas/)`,
            )
            continue
          }
        }
        if (!relPath.startsWith('apps/server/src/modules/lakehouse/') && !imp.isTypeOnly) {
          if (isDuckDbSpecifier(imp.specifier)) {
            errors.push(
              `${relPath}:${imp.line}: server code outside modules/lakehouse/ must not import "${imp.specifier}" (keep DuckDB isolated inside optional plugin modules/lakehouse/)`,
            )
            continue
          }
        }
        if (!relPath.startsWith('apps/server/src/modules/medical-spatial/')) {
          if (isMedicalSpatialSpecifier(imp.specifier)) {
            errors.push(
              `${relPath}:${imp.line}: server code outside modules/medical-spatial/ must not import "${imp.specifier}" (keep @medical-spatial/* isolated inside optional plugin modules/medical-spatial/)`,
            )
            continue
          }
          if (isCornerstoneViewerSpecifier(imp.specifier)) {
            errors.push(
              `${relPath}:${imp.line}: server code outside modules/medical-spatial/ must not import "${imp.specifier}" (keep @cornerstonejs/* viewer packages isolated outside core server modules)`,
            )
            continue
          }
        }

        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved === undefined) continue
        const targetModule = parseServerModulePath(resolved)
        if (targetModule === undefined || !OPTIONAL_SERVER_MODULES.has(targetModule.moduleId)) {
          continue
        }
        if (serverModule?.moduleId === targetModule.moduleId) {
          continue
        }
        // Avoid duplicate error reporting when the world-import boundary already governs live -> sandbox-only optional imports.
        if (
          serverModule !== undefined
          && LIVE_CAPABLE_SERVER_MODULES.has(serverModule.moduleId)
          && SANDBOX_ONLY_SERVER_MODULES.has(targetModule.moduleId)
        ) {
          continue
        }
        if (targetModule.moduleId === 'agent-mirage' && relPath === 'apps/server/src/runtime.ts' && imp.isDynamic) {
          errors.push(
            `${relPath}:${imp.line}: optional plugin "agent-mirage" must be loaded via optional-plugin-loader.ts instead of direct import("${imp.specifier}") in runtime.ts`,
          )
          continue
        }
        errors.push(
          `${relPath}:${imp.line}: importing optional plugin "${targetModule.moduleId}" (${resolved}) from outside modules/${targetModule.moduleId}/ is forbidden (use optional-plugin-loader.ts and consumer-owned ports so plugins remain deletable)`,
        )
      }
    }

    // 5c. Production runtime isolation rule for apps/server/src/**, apps/web/src/**, and packages/*/src/**:
    // forbid non-test runtime source from importing agent benchmarks (apps/server/benchmarks/**),
    // documentation portal (apps/docs/** or @clinmesh/docs), or local dev launcher (scripts/dev/**).
    if (
      (relPath.startsWith('apps/server/src/')
        || relPath.startsWith('apps/web/src/')
        || /^packages\/[^/]+\/src\//.test(relPath))
      && !isTestFile(relPath)
    ) {
      if (
        relPath.startsWith('apps/server/src/')
        && !ALLOWED_SERVER_NON_LITERAL_DYNAMIC_IMPORT_FILES.has(relPath)
      ) {
        for (const line of signals.nonLiteralDynamicImportLines) {
          errors.push(
            `${relPath}:${line}: server runtime must never dynamically import non-literal module specifiers (only explicit allowlisted loaders may do so); pack operator scripts must only be read as bytes`,
          )
        }
      }
      for (const imp of signals.imports) {
        if (isWorkspacePackageSpecifier(imp.specifier, 'docs')) {
          errors.push(
            `${relPath}:${imp.line}: runtime source must not import documentation portal package "${imp.specifier}"`,
          )
          continue
        }
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          relPath.startsWith('apps/server/src/')
          && (
            /(?:^|\/)disease-packs\//.test(imp.specifier)
            || (resolved !== undefined && (resolved === 'apps/server/disease-packs' || resolved.startsWith('apps/server/disease-packs/')))
          )
        ) {
          errors.push(
            `${relPath}:${imp.line}: server runtime must never import disease pack files or operator scripts directly ("${imp.specifier}")`,
          )
          continue
        }
        if (
          relPath.startsWith('apps/server/src/modules/clinical-evidence/')
          && imp.isDynamic
        ) {
          errors.push(
            `${relPath}:${imp.line}: clinical-evidence must never dynamically import modules ("${imp.specifier}"); pack operator scripts must only be read as bytes`,
          )
          continue
        }
        if (resolved === undefined) continue
        const offlinePackCommands = new Set([
          'apps/server/src/disease-pack-author.ts',
          'apps/server/src/disease-pack-check.ts',
          'apps/server/src/disease-pack-repository-exam.ts',
        ])
        if (offlinePackCommands.has(resolved) && !offlinePackCommands.has(relPath)) {
          errors.push(`${relPath}:${imp.line}: runtime must not import authoring or repository-only disease pack commands ("${resolved}")`)
        }
        if (resolved === 'apps/server/benchmarks' || resolved.startsWith('apps/server/benchmarks/')) {
          errors.push(
            `${relPath}:${imp.line}: runtime source must not import agent benchmarks "${resolved}"`,
          )
        } else if (resolved === 'apps/docs' || resolved.startsWith('apps/docs/')) {
          errors.push(
            `${relPath}:${imp.line}: runtime source must not import documentation portal "${resolved}"`,
          )
        } else if (resolved === 'scripts/dev' || resolved.startsWith('scripts/dev/')) {
          errors.push(
            `${relPath}:${imp.line}: runtime source must not import local dev launcher "${resolved}"`,
          )
        }
      }
    }

    // 5d. Hospital integration protocol boundary gate (W2-10):
    // core packages, server kernel, business modules, and core server infrastructure must not import
    // HL7 v2 / MLLP, SOAP / WSDL, HL7 v3, CDA / C-CDA, or FHIR R4<->R5 converter dependencies.
    // Generic XML/JSON parsers (e.g. fast-xml-parser) used legitimately are NOT blocked.
    const isProtocolProtectedSource = (
      (relPath.startsWith('apps/server/src/')
        && !relPath.startsWith('apps/server/src/adapters/protocol-edge/'))
      || /^packages\/[^/]+\/src\//.test(relPath)
    ) && !isTestFile(relPath)

    if (isProtocolProtectedSource) {
      for (const imp of signals.imports) {
        const match = matchForbiddenHospitalProtocolDependency(imp.specifier)
        if (match !== undefined) {
          errors.push(
            `${relPath}:${imp.line}: core and business modules must not import ${match.label} dependency "${imp.specifier}" (protocol translation stays outside core; internal FHIR is R5-only)`,
          )
        }
      }
    }

    // 5e. Reference external adapters / test doubles isolation gate (W2-10):
    // - kernel, business modules, and shared packages must not import from apps/server/src/adapters/**.
    // - apps/server/src/adapters/** must not import from apps/server/src/modules/** or apps/server/src/runtime.ts.
    if (
      (isServerKernel || serverModule !== undefined || /^packages\/[^/]+\/src\//.test(relPath))
      && !isTestFile(relPath)
    ) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved === 'apps/server/src/adapters' || resolved?.startsWith('apps/server/src/adapters/') === true) {
          errors.push(
            `${relPath}:${imp.line}: core/business module must not import reference adapters or test doubles "${resolved}" (plug external adapters via createClinMeshRuntime slice externalPorts instead)`,
          )
        }
      }
    }

    if (relPath.startsWith('apps/server/src/adapters/') && !isTestFile(relPath)) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (
          resolved === 'apps/server/src/modules'
          || resolved?.startsWith('apps/server/src/modules/') === true
          || resolved === 'apps/server/src/runtime.ts'
          || resolved === 'apps/server/src/runtime.js'
          || resolved === 'apps/server/src/runtime'
        ) {
          errors.push(
            `${relPath}:${imp.line}: reference adapter must not import "${resolved}" (adapters may depend only on @clinmesh/contracts and apps/server/src/kernel)`,
          )
        }
      }
    }

    if (isOtherServerSource) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (isServerComposition) {
          const sandboxTarget = resolveSandboxOnlyTargetModule(imp.specifier, resolved)
          if (sandboxTarget !== undefined) {
            checkWorldImportBoundary(
              { relPath, sourceLabel: 'composition/', imp, targetSandboxModule: sandboxTarget },
              worldImportRatchet,
              errors,
            )
          }
        }
        if (resolved === undefined) continue
        const targetModule = parseServerModulePath(resolved)
        if (targetModule === undefined) continue
        if (targetModule.rest !== 'index.ts' && targetModule.rest !== 'ports.ts') {
          errors.push(
            `${relPath}:${imp.line}: deep import into module "${targetModule.moduleId}/${targetModule.rest}" from non-module server file is forbidden (only "index.ts" or "ports.ts" may be imported)`,
          )
        }
      }
    }

    if (isServerComposition && !isTestFile(relPath)) {
      const reportedForFile = new Set<string>()
      for (const literal of signals.stringLiterals) {
        for (const op of extractSqlTableOperations(literal.text)) {
          if (op.kind === 'write' || op.kind === 'ddl') {
            const dedupKey = `composition-dml:${op.kind}:${op.table}:${literal.line}`
            if (!reportedForFile.has(dedupKey)) {
              reportedForFile.add(dedupKey)
              errors.push(
                `${relPath}:${literal.line}: SQL ${op.kind === 'ddl' ? 'DDL' : 'DML mutation'} on table "${op.table}" is forbidden in apps/server/src/composition/ (delegate writes to the owning module's infra/ repository or port)`,
              )
            }
          }
          if (COMPOSITION_FORBIDDEN_TRUTH_TABLES.has(op.table)) {
            const dedupKey = `composition-truth:${op.table}:${literal.line}`
            if (!reportedForFile.has(dedupKey)) {
              reportedForFile.add(dedupKey)
              errors.push(
                `${relPath}:${literal.line}: direct SQL access to Case Truth / hidden-fact table "${op.table}" is forbidden in apps/server/src/composition/ (delegate to case-simulation)`,
              )
            }
          }
        }
      }
    }

    // 6. Server modular monolith rules: encapsulation, layering DAG, internal DAG, table ownership
    if (serverModule !== undefined) {
      const { moduleId: modA, rest: restA } = serverModule
      const layerA = SERVER_MODULE_LAYER_MAP[modA]
      if (layerA === undefined) {
        errors.push(
          `${relPath}: unknown server module "${modA}" is not registered in SERVER_MODULE_LAYER_MAP`,
        )
      }

      let internalGraph = internalModuleGraphs.get(modA)
      if (internalGraph === undefined) {
        internalGraph = new Map<string, Set<string>>()
        internalModuleGraphs.set(modA, internalGraph)
      }

      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (LIVE_CAPABLE_SERVER_MODULES.has(modA)) {
          const sandboxTarget = resolveSandboxOnlyTargetModule(imp.specifier, resolved)
          if (sandboxTarget !== undefined && sandboxTarget !== modA) {
            checkWorldImportBoundary(
              { relPath, sourceLabel: `live-capable module "${modA}"`, imp, targetSandboxModule: sandboxTarget },
              worldImportRatchet,
              errors,
            )
          }
        }
        if (resolved === undefined) continue
        const targetModule = parseServerModulePath(resolved)
        if (targetModule === undefined) continue

        if (targetModule.moduleId === modA) {
          if (resolved !== relPath) {
            addEdge(internalGraph, relPath, resolved)
          }
          continue
        }

        const modB = targetModule.moduleId
        const restB = targetModule.rest
        addEdge(moduleGraph, modA, modB)

        // (a) Encapsulation: only index.ts or ports.ts may be imported across modules.
        if (restB !== 'index.ts' && restB !== 'ports.ts') {
          errors.push(
            `${relPath}:${imp.line}: cross-module deep import from "${modA}" into "${modB}/${restB}" is forbidden (only "index.ts" or "ports.ts" may be imported)`,
          )
        }

        // (b) Layering DAG: lower layers allowed; same-layer across ALL layers (L1..L4) restricted to ports.ts; upward forbidden.
        const layerB = SERVER_MODULE_LAYER_MAP[modB]
        if (layerA !== undefined && layerB !== undefined) {
          if (layerB > layerA) {
            errors.push(
              `${relPath}:${imp.line}: upward layer import forbidden ("${modA}" L${layerA} -> "${modB}" L${layerB})`,
            )
          } else if (layerB === layerA && restB === 'index.ts') {
            errors.push(
              `${relPath}:${imp.line}: same-layer L${layerA} import ("${modA}" -> "${modB}") must go through "ports.ts" instead of "index.ts"`,
            )
          }
        }
      }

      // (d) SQL table ownership check inside modules/<X>/**
      if (!isTestFile(relPath)) {
        const isInfra = restA.startsWith('infra/')
        const reportedForFile = new Set<string>()
        for (const literal of signals.stringLiterals) {
          for (const tableName of extractSqlTableReferences(literal.text)) {
            const ownership = lookupManifestOwner(ownershipManifest, tableName)
            if (ownership === undefined) continue

            if (!isInfra) {
              const dedupKey = `outside-infra:${tableName}:${literal.line}`
              if (!reportedForFile.has(dedupKey)) {
                reportedForFile.add(dedupKey)
                errors.push(
                  `${relPath}:${literal.line}: direct SQL reference to table "${tableName}" (owned by "${ownership.owner}") is forbidden outside modules/${modA}/infra/`,
                )
              }
            } else {
              const allowed = (ownership.subModule === undefined && ownership.owner === modA)
                || ownership.subModule === modA
              if (!allowed) {
                const dedupKey = `cross-owner:${tableName}:${literal.line}`
                if (!reportedForFile.has(dedupKey)) {
                  reportedForFile.add(dedupKey)
                  const ownerLabel = ownership.subModule === undefined
                    ? `"${ownership.owner}"`
                    : `"${ownership.owner}" (subModule "${ownership.subModule}")`
                  errors.push(
                    `${relPath}:${literal.line}: module "${modA}" infra must not directly query table "${tableName}" owned by ${ownerLabel}`,
                  )
                }
              }
            }
          }
        }
      }
    }

    // 7. Web frontend feature-module boundary rules (M6b)
    if (relPath.startsWith('apps/web/src/app/')) {
      errors.push(
        `${relPath}: flat apps/web/src/app/ directory is retired (M6b); move shell primitives to apps/web/src/shell/ and domain modules to apps/web/src/features/<id>/`,
      )
    }

    if (webFeature !== undefined) {
      const { featureId: featA } = webFeature
      if (!WEB_FEATURE_IDS.has(featA)) {
        errors.push(
          `${relPath}: unknown web feature "${featA}" is not registered in WEB_FEATURE_IDS`,
        )
      }

      if (!isTestFile(relPath)) {
        const featureNode = `feature:${featA}`
        for (const imp of signals.imports) {
          const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
          if (resolved === undefined) continue
          const targetFeature = parseWebFeaturePath(resolved)
          if (targetFeature !== undefined) {
            if (targetFeature.featureId === featA) continue
            const featB = targetFeature.featureId
            const restB = targetFeature.rest
            addEdge(webFeatureGraph, featA, featB)
            addEdge(webShellFeatureGraph, featureNode, `feature:${featB}`)
            if (restB !== 'index.ts' && restB !== 'types.ts') {
              errors.push(
                `${relPath}:${imp.line}: cross-feature deep import from "${featA}" into "${featB}/${restB}" is forbidden (only "index.ts" or "types.ts" may be imported)`,
              )
            }
          } else if (resolved.startsWith('apps/web/src/shell/')) {
            addEdge(webShellFeatureGraph, featureNode, resolved)
          }
        }
      }
    }

    if (isWebShell && !isTestFile(relPath)) {
      for (const imp of signals.imports) {
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved === undefined) continue
        const targetFeature = parseWebFeaturePath(resolved)
        if (targetFeature !== undefined) {
          const featB = targetFeature.featureId
          const restB = targetFeature.rest
          addEdge(webShellFeatureGraph, relPath, `feature:${featB}`)
          if (restB !== 'index.ts' && restB !== 'types.ts') {
            errors.push(
              `${relPath}:${imp.line}: deep import from shell into feature "${featB}/${restB}" is forbidden (only "index.ts" or "types.ts" may be imported)`,
            )
          }
        } else if (resolved.startsWith('apps/web/src/shell/') && resolved !== relPath) {
          addEdge(webShellFeatureGraph, relPath, resolved)
        }
      }
    }

    // 7b. Web optional plugin isolation rules (W2-7):
    // - Only registered plugins in WEB_PLUGIN_IDS may exist under apps/web/src/plugins/<id>/.
    // - Shell, core features, and other plugins must NEVER statically/directly import apps/web/src/plugins/<id>/**
    //   (lazy discovery goes solely through `import.meta.glob` in shell/plugin-registry.tsx).
    // - Heavy plugin-only dependencies (`openseadragon`, `@open-artifact/*`) must stay strictly inside their owning plugin.
    if (webPlugin !== undefined) {
      if (!WEB_PLUGIN_IDS.has(webPlugin.pluginId)) {
        errors.push(
          `${relPath}: unknown web plugin "${webPlugin.pluginId}" is not registered in WEB_PLUGIN_IDS`,
        )
      }
      if (!isTestFile(relPath)) {
        for (const imp of signals.imports) {
          const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
          if (resolved === undefined) continue
          const targetFeature = parseWebFeaturePath(resolved)
          if (targetFeature !== undefined && targetFeature.rest !== 'index.ts' && targetFeature.rest !== 'types.ts') {
            errors.push(
              `${relPath}:${imp.line}: deep import from web plugin "${webPlugin.pluginId}" into feature "${targetFeature.featureId}/${targetFeature.rest}" is forbidden (only "index.ts" or "types.ts" may be imported)`,
            )
          }
        }
      }
    }

    if (isWebSource && !isTestFile(relPath)) {
      for (const imp of signals.imports) {
        if (webPlugin?.pluginId !== 'imaging-viewer' && isOpenSeadragonSpecifier(imp.specifier)) {
          errors.push(
            `${relPath}:${imp.line}: web code outside plugins/imaging-viewer/ must not import "${imp.specifier}" (keep OpenSeadragon isolated in the lazy imaging-viewer plugin)`,
          )
        }
        if (webPlugin?.pluginId !== 'collaboration-canvas' && isOpenArtifactSpecifier(imp.specifier)) {
          errors.push(
            `${relPath}:${imp.line}: web code outside plugins/collaboration-canvas/ must not import "${imp.specifier}" (keep @open-artifact/* isolated in the lazy collaboration-canvas plugin)`,
          )
        }
        if (webPlugin?.pluginId !== 'medical-spatial' && isMedicalSpatialSpecifier(imp.specifier)) {
          errors.push(
            `${relPath}:${imp.line}: web code outside plugins/medical-spatial/ must not import "${imp.specifier}" (keep @medical-spatial/* isolated in the lazy medical-spatial plugin)`,
          )
        }
        if (webPlugin?.pluginId !== 'medical-spatial' && isAnyCornerstoneSpecifier(imp.specifier)) {
          errors.push(
            `${relPath}:${imp.line}: web code outside plugins/medical-spatial/ must not import "${imp.specifier}" (keep @cornerstonejs/* isolated outside core web shell and features)`,
          )
        }
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved === undefined) continue
        const targetPlugin = parseWebPluginPath(resolved)
        if (targetPlugin !== undefined && targetPlugin.pluginId !== webPlugin?.pluginId) {
          errors.push(
            `${relPath}:${imp.line}: direct import of web plugin "${targetPlugin.pluginId}" (${resolved}) from outside plugins/${targetPlugin.pluginId}/ is forbidden (use shell/plugin-registry.tsx lazy slots)`,
          )
        }
      }
    }
  }

  // 8. Cycle detection across modules, inside each module, inside kernel, and across web features/shell.
  for (const cycle of findCyclesInGraph(moduleGraph)) {
    errors.push(`apps/server/src/modules: cyclic dependency across server modules: ${cycle.join(' -> ')}`)
  }
  for (const [modId, internalGraph] of [...internalModuleGraphs.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    for (const cycle of findCyclesInGraph(internalGraph)) {
      errors.push(`apps/server/src/modules/${modId}: cyclic file dependency inside module: ${cycle.join(' -> ')}`)
    }
  }
  for (const cycle of findCyclesInGraph(kernelFileGraph)) {
    errors.push(`apps/server/src/kernel: cyclic file dependency inside kernel: ${cycle.join(' -> ')}`)
  }
  for (const cycle of findCyclesInGraph(webFeatureGraph)) {
    errors.push(`apps/web/src/features: cyclic dependency across web features: ${cycle.join(' -> ')}`)
  }
  for (const cycle of findCyclesInGraph(webShellFeatureGraph)) {
    const hasShell = cycle.some(node => node.startsWith('apps/web/src/shell/'))
    const hasFeature = cycle.some(node => node.startsWith('feature:'))
    if (hasShell && hasFeature) {
      errors.push(`apps/web/src/shell: cyclic dependency between shell and features: ${cycle.join(' -> ')}`)
    }
  }

  // 8b. In-transaction hook declaration, direction, and same-layer acyclicity verification.
  verifyInTransactionHookBoundaries(serverSourceFiles, knownFiles, errors)

  // 8b2. ModuleDefinition `worlds` consistency against CLINMESH_MODULE_CATALOG.
  verifyModuleWorldsConsistency(serverSourceFiles, errors)

  // 8c. World import and scenario_epoch_state SQL ratchets: fail on stale allowlist entries.
  worldImportRatchet.reportStaleEntries(errors)
  scenarioEpochStateSqlRatchet.reportStaleEntries(errors)

  // 9. Enforce zero hardcoded disease pack or pack-owned topic/order-set IDs in production sources.
  for (const violation of findHardcodedPackIdViolations(rootDir)) {
    errors.push(`${violation.path}:${violation.line}: forbidden hardcoded disease pack or topic ID '${violation.packId}'`)
  }

  return { errors, checkedFiles }
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1]
  if (entrypoint === undefined) return false
  return pathToFileURL(resolve(entrypoint)).href === import.meta.url
}

if (isMainModule()) {
  const root = resolve(import.meta.dirname, '../..')
  const result = verifyPackageBoundaries(root)
  if (result.errors.length === 0) {
    console.log(`verify-package-boundaries: package dependency rules satisfied (${result.checkedFiles} files checked).`)
  } else {
    console.error('verify-package-boundaries: violations found:')
    for (const error of result.errors) console.error(`  ${error}`)
    process.exitCode = 1
  }
}
