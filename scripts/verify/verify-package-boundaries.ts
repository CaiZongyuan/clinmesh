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
  findSameLayerHookCycles,
  validateInTransactionHookDirection,
  type InTransactionHookEdge,
} from '../../apps/server/src/kernel/in-transaction-hooks.ts'
import {
  CLINMESH_MODULE_CATALOG,
  isClinMeshModuleId,
  type ClinMeshModuleId,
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

/**
 * Ratchet allowlist for legacy imports from live-capable server modules
 * (`agent-runtime`: 3 files) and `apps/server/src/composition/` (5 files)
 * into sandbox-only modules (`case-simulation`, `agent-mirage`).
 * Keyed as `<relPath> -> <targetModuleId>` so adding a second sandbox-only
 * target to an allowlisted file is still rejected.
 *
 * Monotonic decrease only: new world-crossing imports fail verification,
 * and stale entries whose imports have been eliminated also fail.
 */
export const LEGACY_WORLD_IMPORT_ALLOWLIST: readonly string[] = [
  'apps/server/src/composition/diagnostics-context-adapter.ts -> case-simulation',
  'apps/server/src/composition/dsap-bundle.ts -> case-simulation',
  'apps/server/src/composition/dsap-read-adapter.ts -> case-simulation',
  'apps/server/src/composition/inpatient-context-adapter.ts -> case-simulation',
  'apps/server/src/composition/workflow-service.ts -> case-simulation',
  'apps/server/src/modules/agent-runtime/application/agent-output-scorer-service.ts -> case-simulation',
  'apps/server/src/modules/agent-runtime/application/consultation-dialogue-service.ts -> case-simulation',
  'apps/server/src/modules/agent-runtime/module.ts -> case-simulation',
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
  'clinical_request_context(workspace_id, epoch, admission_id) -> inpatient_admission',
  'clinical_request_context(workspace_id, epoch, outpatient_case_id) -> outpatient_case',
  'clinical_risk_assessment(workspace_id, epoch, case_id) -> clinical_request_context',
  'collection_transaction(workspace_id, epoch, owner_id, patient_id, encounter_id) -> clinical_request_context',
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
  // W1-1 (#706): `scenario_epoch_state` moved from `case-simulation` to `kernel` as Business Clock state;
  // this legacy FK to `case-simulation.scenario_definition` is reclassified here and scheduled for removal in W2 (#688).
  'scenario_epoch_state(scenario_id) -> scenario_definition',
  'synthetic_case_materialization(workspace_id, epoch, outpatient_case_id) -> outpatient_case',
] as const

export const WEB_FEATURE_IDS: ReadonlySet<string> = new Set([
  'outpatient',
  'inpatient',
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
}

export interface ParsedOwnershipManifest {
  readonly tables: Readonly<Record<string, TableOwnershipEntry>>
  readonly prefixes: readonly TablePrefixOwnershipEntry[]
  readonly parseErrors: readonly string[]
}

export interface VerifyPackageBoundariesOptions {
  readonly crossModuleForeignKeyAllowlist?: readonly string[]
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
        const specifier = extractStringFromExpression(firstArg)
        if (specifier !== undefined) {
          imports.push({
            specifier,
            isTypeOnly: false,
            isDynamic: true,
            line: getLineNumber(sourceFile, node.getStart(sourceFile)),
          })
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
  return { imports, accesses, stringLiterals }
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

interface ParsedInTransactionHookToken {
  readonly id: string
  readonly publisherModuleId: ClinMeshModuleId
  readonly filePath: string
  readonly line: number
}

interface ParsedFileHookSymbols {
  readonly filePath: string
  readonly sourceFile: ts.SourceFile
  readonly imports: ReadonlyMap<string, { readonly targetFile: string; readonly exportedName: string }>
  readonly namedReExports: ReadonlyMap<string, { readonly targetFile: string; readonly originalName: string }>
  readonly localExports: ReadonlyMap<string, string>
  readonly starReExports: readonly string[]
  readonly localTokens: ReadonlyMap<string, ParsedInTransactionHookToken>
  readonly tokensByCallNode: ReadonlyMap<ts.CallExpression, ParsedInTransactionHookToken>
  readonly localVarInitializers: ReadonlyMap<string, ts.Expression>
}

interface DeclaredModuleHookEntry {
  readonly token: ParsedInTransactionHookToken
  readonly filePath: string
  readonly line: number
}

function isCreateInTransactionHookTokenCallee(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === 'createInTransactionHookToken'
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return unwrapped.name.text === 'createInTransactionHookToken'
  }
  return false
}

function parseCreateInTransactionHookTokenCall(
  relPath: string,
  sourceFile: ts.SourceFile,
  call: ts.CallExpression,
  errors: string[],
): ParsedInTransactionHookToken | undefined {
  const line = getLineNumber(sourceFile, call.getStart(sourceFile))
  const idArg = call.arguments[0]
  const id = idArg === undefined ? undefined : extractStringFromExpression(unwrapExpression(idArg))
  if (id === undefined || id.trim().length === 0) {
    errors.push(
      `${relPath}:${line}: createInTransactionHookToken must use a non-empty static string literal id`,
    )
    return undefined
  }
  const trimmedId = id.trim()

  const optionsArg = call.arguments[1]
  const optionsObj = optionsArg === undefined ? undefined : unwrapExpression(optionsArg)
  if (optionsObj === undefined || !ts.isObjectLiteralExpression(optionsObj)) {
    errors.push(
      `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") must pass an object literal with a static publisherModuleId`,
    )
    return undefined
  }

  let publisherModuleId: string | undefined
  for (const prop of optionsObj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    if (getPropertyKeyName(prop.name) !== 'publisherModuleId') continue
    publisherModuleId = extractStringFromExpression(unwrapExpression(prop.initializer))
  }

  if (publisherModuleId === undefined) {
    errors.push(
      `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") must declare a static string literal publisherModuleId`,
    )
    return undefined
  }

  if (!isClinMeshModuleId(publisherModuleId)) {
    errors.push(
      `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") has unknown publisherModuleId "${publisherModuleId}" (must be a module ID in CLINMESH_MODULE_CATALOG)`,
    )
    return undefined
  }

  const ownerModule = parseServerModulePath(relPath)
  if (ownerModule === undefined) {
    errors.push(
      `${relPath}:${line}: in-transaction hook token "${trimmedId}" must be defined inside its publisher module "apps/server/src/modules/${publisherModuleId}/"`,
    )
  } else if (ownerModule.moduleId !== publisherModuleId) {
    errors.push(
      `${relPath}:${line}: in-transaction hook token "${trimmedId}" defined in module "${ownerModule.moduleId}" must declare publisherModuleId "${ownerModule.moduleId}" (got "${publisherModuleId}")`,
    )
  }

  return {
    id: trimmedId,
    publisherModuleId,
    filePath: relPath,
    line,
  }
}

function indexServerFileHookSymbols(
  relPath: string,
  sourceFile: ts.SourceFile,
  knownFiles: ReadonlySet<string>,
  tokensById: Map<string, ParsedInTransactionHookToken>,
  errors: string[],
): ParsedFileHookSymbols {
  const imports = new Map<string, { readonly targetFile: string; readonly exportedName: string }>()
  const namedReExports = new Map<string, { readonly targetFile: string; readonly originalName: string }>()
  const localExports = new Map<string, string>()
  const starReExports: string[] = []
  const localTokens = new Map<string, ParsedInTransactionHookToken>()
  const tokensByCallNode = new Map<ts.CallExpression, ParsedInTransactionHookToken>()
  const localVarInitializers = new Map<string, ts.Expression>()

  const isHookDefinitionKernelFile = relPath === 'apps/server/src/kernel/in-transaction-hooks.ts'

  // 先收录顶层变量声明，避免被函数局部同名变量遮蔽。
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        localVarInitializers.set(declaration.name.text, declaration.initializer)
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const specifier = extractStringFromExpression(node.moduleSpecifier)
      const targetFile = specifier === undefined
        ? undefined
        : resolveRelativeTarget(relPath, specifier, knownFiles)
      const bindings = node.importClause?.namedBindings
      if (targetFile !== undefined && bindings !== undefined) {
        if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue
            imports.set(element.name.text, {
              targetFile,
              exportedName: element.propertyName?.text ?? element.name.text,
            })
          }
        } else if (ts.isNamespaceImport(bindings)) {
          imports.set(bindings.name.text, {
            targetFile,
            exportedName: '*',
          })
        }
      }
      return
    }

    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const specifier = node.moduleSpecifier === undefined
        ? undefined
        : extractStringFromExpression(node.moduleSpecifier)
      if (specifier !== undefined) {
        const targetFile = resolveRelativeTarget(relPath, specifier, knownFiles)
        if (targetFile !== undefined) {
          if (node.exportClause === undefined) {
            starReExports.push(targetFile)
          } else if (ts.isNamedExports(node.exportClause)) {
            for (const element of node.exportClause.elements) {
              if (element.isTypeOnly) continue
              namedReExports.set(element.name.text, {
                targetFile,
                originalName: element.propertyName?.text ?? element.name.text,
              })
            }
          }
        }
      } else if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          if (element.isTypeOnly) continue
          localExports.set(element.name.text, element.propertyName?.text ?? element.name.text)
        }
      }
      return
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (!localVarInitializers.has(node.name.text)) {
        localVarInitializers.set(node.name.text, node.initializer)
      }
      const unwrapped = unwrapExpression(node.initializer)
      if (
        !isHookDefinitionKernelFile
        && ts.isCallExpression(unwrapped)
        && isCreateInTransactionHookTokenCallee(unwrapped.expression)
      ) {
        const parsed = parseCreateInTransactionHookTokenCall(relPath, sourceFile, unwrapped, errors)
        if (parsed !== undefined) {
          const existing = tokensById.get(parsed.id)
          if (existing !== undefined) {
            errors.push(
              `${relPath}:${parsed.line}: duplicate in-transaction hook token id "${parsed.id}" (already defined at ${existing.filePath}:${existing.line})`,
            )
          } else {
            tokensById.set(parsed.id, parsed)
          }
          localTokens.set(node.name.text, parsed)
          tokensByCallNode.set(unwrapped, parsed)
        }
        return
      }
    }

    if (
      !isHookDefinitionKernelFile
      && ts.isCallExpression(node)
      && isCreateInTransactionHookTokenCallee(node.expression)
      && !tokensByCallNode.has(node)
    ) {
      const parsed = parseCreateInTransactionHookTokenCall(relPath, sourceFile, node, errors)
      if (parsed !== undefined) {
        const existing = tokensById.get(parsed.id)
        if (existing !== undefined) {
          errors.push(
            `${relPath}:${parsed.line}: duplicate in-transaction hook token id "${parsed.id}" (already defined at ${existing.filePath}:${existing.line})`,
          )
        } else {
          tokensById.set(parsed.id, parsed)
        }
        tokensByCallNode.set(node, parsed)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  return {
    filePath: relPath,
    sourceFile,
    imports,
    namedReExports,
    localExports,
    starReExports,
    localTokens,
    tokensByCallNode,
    localVarInitializers,
  }
}

function isHookRegistryReceiverExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  const name = ts.isIdentifier(unwrapped)
    ? unwrapped.text
    : ts.isPropertyAccessExpression(unwrapped)
      ? unwrapped.name.text
      : undefined
  if (name === undefined) return false
  return name === 'inTransactionHooks' || name.endsWith('InTransactionHooks') || name === 'hookRegistry'
}

function hasSubscriberModuleIdOption(arg: ts.Expression | undefined): boolean {
  if (arg === undefined) return false
  const unwrapped = unwrapExpression(arg)
  if (!ts.isObjectLiteralExpression(unwrapped)) return false
  return unwrapped.properties.some(
    prop => (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
      && getPropertyKeyName(prop.name) === 'subscriberModuleId',
  )
}

/**
 * Statically parses `createInTransactionHookToken`, module `publishesHooks` /
 * `subscribesHooks` declarations, and hook registration / publication call sites
 * to enforce identical direction (lower -> higher or same-layer), same-layer
 * acyclicity, and declaration completeness rules as the runtime registry.
 */
function verifyInTransactionHookBoundaries(
  serverSourceFiles: ReadonlyMap<string, ts.SourceFile>,
  knownFiles: ReadonlySet<string>,
  errors: string[],
): void {
  const tokensById = new Map<string, ParsedInTransactionHookToken>()
  const filesByPath = new Map<string, ParsedFileHookSymbols>()

  for (const [relPath, sourceFile] of [...serverSourceFiles.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    filesByPath.set(
      relPath,
      indexServerFileHookSymbols(relPath, sourceFile, knownFiles, tokensById, errors),
    )
  }

  const resolveStaticString = (
    filePath: string,
    expr: ts.Expression,
    visited = new Set<string>(),
  ): string | undefined => {
    const unwrapped = unwrapExpression(expr)
    const direct = extractStringFromExpression(unwrapped)
    if (direct !== undefined) return direct
    if (ts.isIdentifier(unwrapped)) {
      const visitKey = `str:${filePath}::${unwrapped.text}`
      if (visited.has(visitKey)) return undefined
      visited.add(visitKey)
      const fileInfo = filesByPath.get(filePath)
      const localInit = fileInfo?.localVarInitializers.get(unwrapped.text)
      if (localInit !== undefined) {
        return resolveStaticString(filePath, localInit, visited)
      }
    }
    return undefined
  }

  const resolveExportedHookToken = (
    filePath: string,
    exportName: string,
    visited: Set<string>,
  ): ParsedInTransactionHookToken | undefined => {
    const visitKey = `export:${filePath}::${exportName}`
    if (visited.has(visitKey)) return undefined
    visited.add(visitKey)

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    const direct = fileInfo.localTokens.get(exportName)
    if (direct !== undefined) return direct

    const localExportTarget = fileInfo.localExports.get(exportName)
    if (localExportTarget !== undefined) {
      const resolvedLocal = resolveLocalSymbolHookToken(filePath, localExportTarget, visited)
      if (resolvedLocal !== undefined) return resolvedLocal
    }

    const localInit = fileInfo.localVarInitializers.get(exportName)
    if (localInit !== undefined) {
      const resolvedInit = resolveHookTokenExpression(filePath, localInit, visited)
      if (resolvedInit !== undefined) return resolvedInit
    }

    const reExport = fileInfo.namedReExports.get(exportName)
    if (reExport !== undefined) {
      return resolveExportedHookToken(reExport.targetFile, reExport.originalName, visited)
    }

    for (const starTarget of fileInfo.starReExports) {
      const found = resolveExportedHookToken(starTarget, exportName, visited)
      if (found !== undefined) return found
    }

    return undefined
  }

  const resolveLocalSymbolHookToken = (
    filePath: string,
    localName: string,
    visited: Set<string>,
  ): ParsedInTransactionHookToken | undefined => {
    const visitKey = `local:${filePath}::${localName}`
    if (visited.has(visitKey)) return undefined
    visited.add(visitKey)

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    const direct = fileInfo.localTokens.get(localName)
    if (direct !== undefined) return direct

    const localInit = fileInfo.localVarInitializers.get(localName)
    if (localInit !== undefined) {
      const resolvedInit = resolveHookTokenExpression(filePath, localInit, visited)
      if (resolvedInit !== undefined) return resolvedInit
    }

    const imported = fileInfo.imports.get(localName)
    if (imported !== undefined && imported.exportedName !== '*') {
      return resolveExportedHookToken(imported.targetFile, imported.exportedName, visited)
    }

    return undefined
  }

  const resolveHookTokenExpression = (
    filePath: string,
    expr: ts.Expression,
    visited: Set<string>,
  ): ParsedInTransactionHookToken | undefined => {
    const unwrapped = unwrapExpression(expr)
    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    if (ts.isCallExpression(unwrapped)) {
      return fileInfo.tokensByCallNode.get(unwrapped)
    }
    if (ts.isIdentifier(unwrapped)) {
      return resolveLocalSymbolHookToken(filePath, unwrapped.text, visited)
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const receiver = unwrapExpression(unwrapped.expression)
      if (ts.isIdentifier(receiver)) {
        const imported = fileInfo.imports.get(receiver.text)
        if (imported !== undefined && imported.exportedName === '*') {
          return resolveExportedHookToken(imported.targetFile, unwrapped.name.text, visited)
        }
        const localObjInit = fileInfo.localVarInitializers.get(receiver.text)
        if (localObjInit !== undefined) {
          const obj = unwrapExpression(localObjInit)
          if (ts.isObjectLiteralExpression(obj)) {
            for (const prop of obj.properties) {
              if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === unwrapped.name.text) {
                return resolveHookTokenExpression(filePath, prop.initializer, visited)
              }
              if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === unwrapped.name.text) {
                return resolveLocalSymbolHookToken(filePath, prop.name.text, visited)
              }
            }
          }
        }
      }
    }
    return undefined
  }

  const resolveExportedExpression = (
    filePath: string,
    exportName: string,
    visited: Set<string>,
  ): { readonly filePath: string; readonly expr: ts.Expression } | undefined => {
    const visitKey = `expr:${filePath}::${exportName}`
    if (visited.has(visitKey)) return undefined
    visited.add(visitKey)

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    const localInit = fileInfo.localVarInitializers.get(exportName)
    if (localInit !== undefined) {
      return { filePath, expr: localInit }
    }
    const localExportTarget = fileInfo.localExports.get(exportName)
    if (localExportTarget !== undefined) {
      const targetInit = fileInfo.localVarInitializers.get(localExportTarget)
      if (targetInit !== undefined) return { filePath, expr: targetInit }
    }
    const reExport = fileInfo.namedReExports.get(exportName)
    if (reExport !== undefined) {
      return resolveExportedExpression(reExport.targetFile, reExport.originalName, visited)
    }
    for (const starTarget of fileInfo.starReExports) {
      const found = resolveExportedExpression(starTarget, exportName, visited)
      if (found !== undefined) return found
    }
    return undefined
  }

  const resolveHookTokenArray = (
    filePath: string,
    expr: ts.Expression,
    label: string,
    fallbackLine: number,
    visited = new Set<string>(),
  ): DeclaredModuleHookEntry[] => {
    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return []
    const unwrapped = unwrapExpression(expr)

    if (ts.isArrayLiteralExpression(unwrapped)) {
      const entries: DeclaredModuleHookEntry[] = []
      for (const element of unwrapped.elements) {
        const elementLine = getLineNumber(fileInfo.sourceFile, element.getStart(fileInfo.sourceFile))
        if (ts.isSpreadElement(element)) {
          entries.push(
            ...resolveHookTokenArray(filePath, element.expression, label, elementLine, visited),
          )
          continue
        }
        const token = resolveHookTokenExpression(filePath, element, new Set())
        if (token === undefined) {
          errors.push(
            `${filePath}:${elementLine}: ${label} entry must be a statically analyzable InTransactionHookToken reference`,
          )
          continue
        }
        entries.push({ token, filePath, line: elementLine })
      }
      return entries
    }

    if (ts.isIdentifier(unwrapped)) {
      const visitKey = `arr:${filePath}::${unwrapped.text}`
      if (!visited.has(visitKey)) {
        visited.add(visitKey)
        const localInit = fileInfo.localVarInitializers.get(unwrapped.text)
        if (localInit !== undefined) {
          return resolveHookTokenArray(filePath, localInit, label, fallbackLine, visited)
        }
        const imported = fileInfo.imports.get(unwrapped.text)
        if (imported !== undefined && imported.exportedName !== '*') {
          const exported = resolveExportedExpression(imported.targetFile, imported.exportedName, visited)
          if (exported !== undefined) {
            return resolveHookTokenArray(exported.filePath, exported.expr, label, fallbackLine, visited)
          }
        }
      }
    }

    errors.push(
      `${filePath}:${fallbackLine}: ${label} must be a statically analyzable array of InTransactionHookToken references`,
    )
    return []
  }

  // Pass 2: Parse publishesHooks and subscribesHooks in apps/server/src/modules/<id>/module.ts.
  const declaredPublishesByModule = new Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>()
  const declaredSubscribesByModule = new Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>()

  const getOrCreateModuleHookMap = (
    outer: Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>,
    moduleId: ClinMeshModuleId,
  ): Map<string, DeclaredModuleHookEntry> => {
    const existing = outer.get(moduleId)
    if (existing !== undefined) return existing
    const created = new Map<string, DeclaredModuleHookEntry>()
    outer.set(moduleId, created)
    return created
  }

  for (const [relPath, fileInfo] of filesByPath) {
    const serverModule = parseServerModulePath(relPath)
    if (serverModule === undefined || serverModule.rest !== 'module.ts') continue
    if (!isClinMeshModuleId(serverModule.moduleId)) continue
    const moduleId = serverModule.moduleId

    const visitModule = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        let declaredId: string | undefined
        for (const prop of node.properties) {
          if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === 'id') {
            declaredId = resolveStaticString(relPath, prop.initializer)
          }
        }
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
          const key = getPropertyKeyName(prop.name)
          if (key !== 'publishesHooks' && key !== 'subscribesHooks') continue
          const propLine = getLineNumber(fileInfo.sourceFile, prop.getStart(fileInfo.sourceFile))
          if (declaredId !== undefined && declaredId !== moduleId) {
            errors.push(
              `${relPath}:${propLine}: module definition id "${declaredId}" does not match directory module "${moduleId}"`,
            )
          }
          const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
          const entries = resolveHookTokenArray(relPath, valueExpr, key, propLine)
          const seenInArray = new Set<string>()
          for (const entry of entries) {
            if (seenInArray.has(entry.token.id)) {
              errors.push(
                `${relPath}:${entry.line}: duplicate hook "${entry.token.id}" in ${key} of module "${moduleId}"`,
              )
              continue
            }
            seenInArray.add(entry.token.id)
            if (key === 'publishesHooks') {
              if (entry.token.publisherModuleId !== moduleId) {
                errors.push(
                  `${relPath}:${entry.line}: module "${moduleId}" declares publishesHooks for "${entry.token.id}", but its token publisherModuleId is "${entry.token.publisherModuleId}"`,
                )
                continue
              }
              getOrCreateModuleHookMap(declaredPublishesByModule, moduleId).set(entry.token.id, {
                token: entry.token,
                filePath: relPath,
                line: entry.line,
              })
            } else {
              getOrCreateModuleHookMap(declaredSubscribesByModule, moduleId).set(entry.token.id, {
                token: entry.token,
                filePath: relPath,
                line: entry.line,
              })
            }
          }
        }
      }
      ts.forEachChild(node, visitModule)
    }

    visitModule(fileInfo.sourceFile)
  }

  // Pass 3: Validate declared subscribesHooks direction, publisher declaration, and collect same-layer edges.
  const sameLayerEdges: InTransactionHookEdge[] = []
  for (const [subscriberModuleId, subscribedMap] of [...declaredSubscribesByModule.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    for (const entry of [...subscribedMap.values()].toSorted((a, b) => a.token.id.localeCompare(b.token.id))) {
      const publisherModuleId = entry.token.publisherModuleId
      const direction = validateInTransactionHookDirection(publisherModuleId, subscriberModuleId)
      if (!direction.ok) {
        errors.push(
          `${entry.filePath}:${entry.line}: forbidden higher-to-lower in-transaction hook subscription: module "${subscriberModuleId}" (L${direction.subscriberLayer}) cannot subscribe to hook "${entry.token.id}" published by "${publisherModuleId}" (L${direction.publisherLayer})`,
        )
      }
      if (!declaredPublishesByModule.get(publisherModuleId)?.has(entry.token.id)) {
        errors.push(
          `${entry.filePath}:${entry.line}: undeclared in-transaction hook publisher: module "${subscriberModuleId}" declares subscribesHooks for "${entry.token.id}", but "${publisherModuleId}" does not declare it in publishesHooks`,
        )
      }
      if (direction.ok && direction.subscriberLayer === direction.publisherLayer) {
        sameLayerEdges.push({ publisherModuleId, subscriberModuleId })
      }
    }
  }

  // Pass 4: Validate hook registration and publication call sites outside kernel/.
  for (const [relPath, fileInfo] of filesByPath) {
    if (relPath.startsWith('apps/server/src/kernel/')) continue
    const callerModule = parseServerModulePath(relPath)

    const visitCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpression(node.expression)
        const methodName = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isIdentifier(callee)
            ? callee.text
            : undefined

        if (methodName === 'publishHook' || methodName === 'publish') {
          const line = getLineNumber(fileInfo.sourceFile, node.getStart(fileInfo.sourceFile))
          const arg0 = node.arguments[0]
          const token = arg0 === undefined ? undefined : resolveHookTokenExpression(relPath, arg0, new Set())
          if (token === undefined) {
            const isHookRegistryReceiver = ts.isPropertyAccessExpression(callee)
              && isHookRegistryReceiverExpression(callee.expression)
            if (methodName === 'publishHook' || (methodName === 'publish' && isHookRegistryReceiver)) {
              errors.push(
                `${relPath}:${line}: ${methodName}() must pass a statically analyzable InTransactionHookToken`,
              )
            }
          } else {
            if (!declaredPublishesByModule.get(token.publisherModuleId)?.has(token.id)) {
              errors.push(
                `${relPath}:${line}: undeclared in-transaction hook publication "${token.id}": module "${token.publisherModuleId}" must declare it in publishesHooks`,
              )
            }
            if (callerModule !== undefined && callerModule.moduleId !== token.publisherModuleId) {
              errors.push(
                `${relPath}:${line}: module "${callerModule.moduleId}" cannot publish in-transaction hook "${token.id}" owned by "${token.publisherModuleId}"`,
              )
            }
          }
        } else if (methodName === 'register' || methodName === 'subscribe') {
          const line = getLineNumber(fileInfo.sourceFile, node.getStart(fileInfo.sourceFile))
          const arg0 = node.arguments[0]
          const arg1 = node.arguments[1]
          const token = arg0 === undefined ? undefined : resolveHookTokenExpression(relPath, arg0, new Set())
          if (token === undefined) {
            const isHookRegistryReceiver = ts.isPropertyAccessExpression(callee)
              && isHookRegistryReceiverExpression(callee.expression)
            if (
              (hasSubscriberModuleIdOption(arg1) && (methodName === 'register' || isHookRegistryReceiver))
              || (methodName === 'register' && isHookRegistryReceiver)
            ) {
              errors.push(
                `${relPath}:${line}: in-transaction hook registration must pass a statically analyzable InTransactionHookToken`,
              )
            }
          } else {
            let subscriberModuleId: string | undefined
            if (arg1 !== undefined) {
              const unwrappedArg1 = unwrapExpression(arg1)
              if (ts.isObjectLiteralExpression(unwrappedArg1)) {
                for (const prop of unwrappedArg1.properties) {
                  if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === 'subscriberModuleId') {
                    subscriberModuleId = resolveStaticString(relPath, prop.initializer)
                  } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'subscriberModuleId') {
                    subscriberModuleId = resolveStaticString(relPath, prop.name)
                  }
                }
              } else {
                subscriberModuleId = resolveStaticString(relPath, unwrappedArg1)
              }
            }
            if (subscriberModuleId === undefined) {
              errors.push(
                `${relPath}:${line}: in-transaction hook registration for "${token.id}" must specify a statically analyzable subscriberModuleId`,
              )
            } else if (!isClinMeshModuleId(subscriberModuleId)) {
              errors.push(
                `${relPath}:${line}: in-transaction hook registration for "${token.id}" has unknown subscriberModuleId "${subscriberModuleId}" (must be a module ID in CLINMESH_MODULE_CATALOG)`,
              )
            } else {
              if (callerModule !== undefined && callerModule.moduleId !== subscriberModuleId) {
                errors.push(
                  `${relPath}:${line}: module "${callerModule.moduleId}" cannot register in-transaction hook "${token.id}" on behalf of "${subscriberModuleId}"`,
                )
              }
              const direction = validateInTransactionHookDirection(token.publisherModuleId, subscriberModuleId)
              if (!direction.ok) {
                errors.push(
                  `${relPath}:${line}: forbidden higher-to-lower in-transaction hook registration: module "${subscriberModuleId}" (L${direction.subscriberLayer}) cannot subscribe to hook "${token.id}" published by "${token.publisherModuleId}" (L${direction.publisherLayer})`,
                )
              }
              if (!declaredPublishesByModule.get(token.publisherModuleId)?.has(token.id)) {
                errors.push(
                  `${relPath}:${line}: undeclared in-transaction hook registration for "${token.id}": publisher "${token.publisherModuleId}" must declare it in publishesHooks`,
                )
              }
              if (!declaredSubscribesByModule.get(subscriberModuleId)?.has(token.id)) {
                errors.push(
                  `${relPath}:${line}: undeclared in-transaction hook registration for "${token.id}": subscriber "${subscriberModuleId}" must declare it in subscribesHooks`,
                )
              }
              if (direction.ok && direction.subscriberLayer === direction.publisherLayer) {
                sameLayerEdges.push({
                  publisherModuleId: token.publisherModuleId,
                  subscriberModuleId,
                })
              }
            }
          }
        }
      }
      ts.forEachChild(node, visitCalls)
    }

    visitCalls(fileInfo.sourceFile)
  }

  // Pass 5: Same-layer cycle detection across all declared & registered edges.
  for (const { layer, cycle } of findSameLayerHookCycles(sameLayerEdges)) {
    errors.push(
      `apps/server/src/modules: same-layer L${layer} in-transaction hook cycle detected: ${cycle.join(' -> ')}`,
    )
  }
}

export function verifyPackageBoundaries(
  rootDir: string,
  options: VerifyPackageBoundariesOptions = {},
): BoundaryVerificationResult {
  const errors: string[] = []
  const isDefaultRepoRoot = resolve(rootDir) === DEFAULT_REPO_ROOT
  const crossModuleForeignKeyAllowlist = options.crossModuleForeignKeyAllowlist
    ?? (isDefaultRepoRoot ? LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST : [])
  const worldImportAllowlist = options.worldImportAllowlist
    ?? (isDefaultRepoRoot ? LEGACY_WORLD_IMPORT_ALLOWLIST : [])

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

  // Retired flat apps/server/src/application/ directory must not exist (catches empty dirs and non-TS files).
  const retiredApplicationDir = resolve(rootDir, 'apps/server/src/application')
  if (existsSync(retiredApplicationDir)) {
    errors.push(
      'apps/server/src/application: flat apps/server/src/application/ directory is retired (M4b) and must not exist; move kernel primitives to apps/server/src/kernel/, module logic to apps/server/src/modules/<id>/, or cross-module wiring to apps/server/src/composition/',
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

    if (
      !isContracts
      && !isCore
      && !isOntology
      && !isUi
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
    const collectStrings = (serverModule !== undefined || isServerComposition) && !isTestFile(relPath)
    const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind)
    if (relPath.startsWith('apps/server/src/') && !isTestFile(relPath)) {
      serverSourceFiles.set(relPath, sourceFile)
    }
    const signals = extractSourceSignalsFromAst(sourceFile, { collectStrings })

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

    // 4. Server kernel (L0) rules
    if (isServerKernel) {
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
        `${relPath}: flat apps/server/src/application/ directory is retired (M4b); move kernel primitives to apps/server/src/kernel/, module logic to apps/server/src/modules/<id>/, or cross-module wiring to apps/server/src/composition/`,
      )
    }

    // 5b. Lazy-isolation rule for optional Mirage integration inside apps/server/src/**:
    // outside apps/server/src/modules/agent-mirage/**, forbid non-type imports of
    // `@clinmesh/agent-mirage` or `@struktoai/mirage-*`, and forbid static non-type
    // imports of `modules/agent-mirage/**` (only lazy dynamic import in runtime.ts allowed).
    if (
      relPath.startsWith('apps/server/src/')
      && !relPath.startsWith('apps/server/src/modules/agent-mirage/')
    ) {
      for (const imp of signals.imports) {
        if (imp.isTypeOnly) continue
        if (
          isWorkspacePackageSpecifier(imp.specifier, 'agent-mirage')
          || isMirageSpecifier(imp.specifier)
        ) {
          errors.push(
            `${relPath}:${imp.line}: server code outside modules/agent-mirage/ must not import "${imp.specifier}" directly (keep Mirage isolated behind lazy OptionalModuleLoader in modules/agent-mirage/)`,
          )
          continue
        }
        const resolved = resolveRelativeTarget(relPath, imp.specifier, knownFiles)
        if (resolved?.startsWith('apps/server/src/modules/agent-mirage/') === true) {
          if (!imp.isDynamic || relPath !== 'apps/server/src/runtime.ts') {
            errors.push(
              `${relPath}:${imp.line}: optional L4 module "agent-mirage" must only be loaded via lazy dynamic import('./modules/agent-mirage/index.ts') in runtime.ts (got "${imp.specifier}")`,
            )
          }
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

  // 8c. World import ratchet: fail on stale allowlist entries whose imports have been eliminated.
  worldImportRatchet.reportStaleEntries(errors)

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
