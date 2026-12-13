import ts from 'typescript'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface UiConsistencyViolation {
  readonly file: string
  readonly line: number
  readonly rule:
    | 'no-bare-html-control'
    | 'no-direct-ui-sdk-import'
    | 'no-hardcoded-color'
    | 'no-clinical-internal-copy'
    | 'missing-agent-responsibility'
    | 'invalid-single-track-attr'
  readonly detail: string
}

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SCAN_ROOT = join(REPO_ROOT, 'apps', 'web', 'src')

const CLINICAL_INTERNAL_COPY = ['非正式临床医嘱', '仅供辅助分析', '隐藏病例真值', '源码摘要', '核实前不参与评分', '合成价目', '合成门诊价目', 'Synthetic outpatient price', 'FHIR 引用', '内部编号', '仅供仿真', '仅供演示', '不用于真实诊疗', '仿真环境', '免责声明', '免责说明', '免责标签', '仿真用语', '未核实', 'FHIR Reference', 'AI 用量']
const INPATIENT_DOCTOR_COPY_FILES = new Set([
  'apps/web/src/features/inpatient/inpatient-clinical.tsx',
  'apps/web/src/features/inpatient/inpatient-discharge.tsx',
  'apps/web/src/features/inpatient/inpatient-discharge-draft.tsx',
  'apps/web/src/features/inpatient/inpatient-patient-workspace.tsx',
  'apps/web/src/features/pharmacy/inpatient-order-composer.tsx',
  'apps/web/src/features/pharmacy/inpatient-stop-draft.tsx',
  'apps/web/src/features/diagnostics/inpatient-investigation-composer.tsx',
])
const CLINICAL_WORKSPACE_PREFIXES = [
  'apps/web/src/features/assistant/',
  'apps/web/src/features/outpatient/',
  'apps/web/src/features/diagnostics/outpatient-',
  'apps/web/src/features/billing-drg/investigation-billing.tsx',
]

const BARE_CONTROL_RE = /<(button|input|textarea|select)(?=[\s>/]|$)/g
const DIRECT_UI_SDK_IMPORT_RE =
  /(?:from\s+|import\s*\(\s*)['"](@ui-sdk\/(?:core|react)(?:\/[^'"]+)?)['"]/g
const ALLOWED_UI_SDK_IMPORTS = new Set(['@ui-sdk/react/agent'])
const RAW_TW_COLOR_RE =
  /\b(?:bg|text|border|ring|fill|stroke|from|to|via|outline|divide|decoration|accent|caret|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?\b/g
const MAGIC_HEX_RE =
  /(?:^|[\s:'"(,:])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F\w])/g

export function walkUiSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkUiSourceFiles(fullPath, out)
    } else if (
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.test\.(?:ts|tsx)$/.test(entry.name)
    ) {
      out.push(fullPath)
    }
  }
  return out
}

function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, (match, prefix: string) =>
      `${prefix}${' '.repeat(match.length - prefix.length)}`,
    )
}

const DIRECT_WRITE_HELPER_RE =
  /\.mutate(?:Async)?\s*\(|\benqueueEdit\s*\(|\bclearOutpatientLegacyDrafts\s*\(|\bonMigrate\s*\(|\bon(?:Save|SaveSessionSettings|ForkAtEntry|Compact|Reset|ToggleAutoCompact|SubmitInlineEdit|RecallQueuedInput)\s*\(|\bonAction\s*\([^)]*['"](?:save|dismiss)['"]/

const PROP_WRITE_CALLBACK_RE =
  /\bon(?:Adopt(?:All|Fill)?|UndoTurn|ReplaceWithSuggestion|AppendSuggestion|DismissDraft|Sign|PreviewSign|IssueLegacyOrder|Migrate|RemoveAdoptedRow|Save|SaveSessionSettings|ForkAtEntry|Compact|Reset|ToggleAutoCompact|SubmitInlineEdit|RecallQueuedInput)\b|\bonAction\s*\([^)]*['"](?:save|dismiss)['"]/

const AGENT_RESPONSIBILITY_PASSTHROUGH_FILES = new Set([
  'apps/web/src/shell/order-composer-layout.tsx',
  'apps/web/src/features/pharmacy/inpatient-order-picker.tsx',
])

const COPY_HELPER_NAMES = new Set(['t', 'text'])

interface WriteHelperDecl {
  readonly fnNode: ts.Node
  readonly body: ts.Node
}

interface WriteScope {
  readonly parent: WriteScope | null
  readonly decls: Map<string, WriteHelperDecl>
  readonly constInits: Map<string, ts.Expression>
  readonly shadowed: Set<string>
  readonly writeHelpers: Set<string>
}

interface WriteScopeIndex {
  readonly root: WriteScope
  readonly scopeByNode: Map<ts.Node, WriteScope>
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function unwrapCallbackFunction(expr: ts.Expression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  const unwrapped = unwrapExpression(expr)
  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) return unwrapped
  if (ts.isCallExpression(unwrapped) && unwrapped.arguments[0] !== undefined) {
    const callee = unwrapExpression(unwrapped.expression)
    const isUseCallback = (ts.isIdentifier(callee) && callee.text === 'useCallback')
      || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useCallback')
    if (isUseCallback) {
      const arg0 = unwrapExpression(unwrapped.arguments[0])
      if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) return arg0
    }
  }
  return undefined
}

function collectBindingNames(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    target.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingNames(element.name, target)
    }
  }
}

function createWriteScope(parent: WriteScope | null): WriteScope {
  return {
    parent,
    decls: new Map(),
    constInits: new Map(),
    shadowed: new Set(),
    writeHelpers: new Set(),
  }
}

function isWriteHelperInScope(name: string, scope: WriteScope): boolean {
  let current: WriteScope | null = scope
  while (current !== null) {
    if (current.decls.has(name)) return current.writeHelpers.has(name)
    if (current.shadowed.has(name)) return false
    current = current.parent
  }
  return false
}

function resolveConstInitInScope(
  name: string,
  scope: WriteScope,
): { readonly init: ts.Expression; readonly scope: WriteScope } | undefined {
  let current: WriteScope | null = scope
  while (current !== null) {
    const init = current.constInits.get(name)
    if (init !== undefined) return { init, scope: current }
    if (current.shadowed.has(name)) return undefined
    current = current.parent
  }
  return undefined
}

function nodeReferencesWriteHelper(
  root: ts.Node | undefined,
  startScope: WriteScope,
  scopeByNode: ReadonlyMap<ts.Node, WriteScope>,
): boolean {
  if (root === undefined) return false
  let found = false
  const walk = (node: ts.Node, scope: WriteScope): void => {
    if (found || ts.isTypeNode(node)) return
    const nextScope = scopeByNode.get(node) ?? scope
    if (ts.isIdentifier(node)) {
      const parent = node.parent
      const isNonValueIdentifier = parent !== undefined && (
        (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || (ts.isPropertyAssignment(parent) && parent.name === node)
        || (ts.isJsxAttribute(parent) && parent.name === node)
        || ((ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) && parent.tagName === node)
        || (ts.isVariableDeclaration(parent) && parent.name === node)
        || (ts.isFunctionDeclaration(parent) && parent.name === node)
        || (ts.isParameter(parent) && parent.name === node)
      )
      if (!isNonValueIdentifier && isWriteHelperInScope(node.text, nextScope)) {
        found = true
        return
      }
    }
    ts.forEachChild(node, child => walk(child, nextScope))
  }
  walk(root, startScope)
  return found
}

function buildWriteScopeIndex(source: ts.SourceFile): WriteScopeIndex {
  const root = createWriteScope(null)
  const scopeByNode = new Map<ts.Node, WriteScope>([[source, root]])
  const allScopes: WriteScope[] = [root]

  const registerScope = (node: ts.Node, parent: WriteScope): WriteScope => {
    const scope = createWriteScope(parent)
    scopeByNode.set(node, scope)
    allScopes.push(scope)
    return scope
  }

  const collect = (node: ts.Node, scope: WriteScope): void => {
    if (ts.isFunctionDeclaration(node)) {
      if (node.name !== undefined) {
        scope.shadowed.add(node.name.text)
        if (node.body !== undefined) {
          scope.decls.set(node.name.text, { fnNode: node, body: node.body })
        }
      }
      const fnScope = registerScope(node, scope)
      for (const param of node.parameters) collectBindingNames(param.name, fnScope.shadowed)
      if (node.body !== undefined) ts.forEachChild(node.body, child => collect(child, fnScope))
      return
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
      const fnScope = registerScope(node, scope)
      if ((ts.isFunctionExpression(node)) && node.name !== undefined) {
        fnScope.shadowed.add(node.name.text)
      }
      for (const param of node.parameters) collectBindingNames(param.name, fnScope.shadowed)
      if (node.body !== undefined) {
        if (ts.isBlock(node.body)) {
          ts.forEachChild(node.body, child => collect(child, fnScope))
        } else {
          collect(node.body, fnScope)
        }
      }
      return
    }
    if (ts.isBlock(node)) {
      const blockScope = registerScope(node, scope)
      ts.forEachChild(node, child => collect(child, blockScope))
      return
    }
    if (ts.isVariableDeclaration(node)) {
      collectBindingNames(node.name, scope.shadowed)
      if (ts.isIdentifier(node.name) && node.initializer !== undefined) {
        const list = node.parent
        if (ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0) {
          scope.constInits.set(node.name.text, node.initializer)
        }
        const fn = unwrapCallbackFunction(node.initializer)
        if (fn !== undefined) {
          scope.decls.set(node.name.text, { fnNode: fn, body: fn.body })
        }
      }
    }
    ts.forEachChild(node, child => collect(child, scope))
  }
  ts.forEachChild(source, child => collect(child, root))

  for (const scope of allScopes) {
    for (const [name, { body }] of scope.decls) {
      if (DIRECT_WRITE_HELPER_RE.test(body.getText(source))) {
        scope.writeHelpers.add(name)
      }
    }
  }

  let changed = true
  while (changed) {
    changed = false
    for (const scope of allScopes) {
      for (const [name, { fnNode, body }] of scope.decls) {
        if (scope.writeHelpers.has(name)) continue
        const bodyScope = scopeByNode.get(fnNode) ?? scope
        if (nodeReferencesWriteHelper(body, bodyScope, scopeByNode)) {
          scope.writeHelpers.add(name)
          changed = true
        }
      }
    }
  }

  return { root, scopeByNode }
}

function isAlwaysTrueBooleanExpr(expr: ts.Expression): boolean {
  const node = unwrapExpression(expr)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (ts.isConditionalExpression(node)) {
    return isAlwaysTrueBooleanExpr(node.whenTrue) && isAlwaysTrueBooleanExpr(node.whenFalse)
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return isAlwaysTrueBooleanExpr(node.left) || isAlwaysTrueBooleanExpr(node.right)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isAlwaysTrueBooleanExpr(node.left) && isAlwaysTrueBooleanExpr(node.right)
    }
  }
  return false
}

function isAlwaysPresentDataAttrExpr(expr: ts.Expression): boolean {
  const node = unwrapExpression(expr)
  if (
    node.kind === ts.SyntaxKind.TrueKeyword
    || ts.isStringLiteral(node)
    || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isTemplateExpression(node)
  ) {
    return true
  }
  if (ts.isConditionalExpression(node)) {
    return isAlwaysPresentDataAttrExpr(node.whenTrue) && isAlwaysPresentDataAttrExpr(node.whenFalse)
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken) {
      return isAlwaysPresentDataAttrExpr(node.left) || isAlwaysPresentDataAttrExpr(node.right)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isAlwaysTrueBooleanExpr(node.left) && isAlwaysPresentDataAttrExpr(node.right)
    }
  }
  return false
}

function isAlwaysPresentConfirmExpr(
  expr: ts.Expression,
  scope: WriteScope,
  visited = new Set<string>(),
): boolean {
  const node = unwrapExpression(expr)
  if (
    node.kind === ts.SyntaxKind.TrueKeyword
    || ts.isStringLiteral(node)
    || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isTemplateExpression(node)
  ) {
    return true
  }
  if (ts.isConditionalExpression(node)) {
    return isAlwaysPresentConfirmExpr(node.whenTrue, scope, visited)
      && isAlwaysPresentConfirmExpr(node.whenFalse, scope, visited)
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken) {
      return isAlwaysPresentConfirmExpr(node.left, scope, visited)
        || isAlwaysPresentConfirmExpr(node.right, scope, visited)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isAlwaysTrueBooleanExpr(node.left) && isAlwaysPresentConfirmExpr(node.right, scope, visited)
    }
    return false
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'messages') {
    return true
  }
  if (ts.isCallExpression(node)) {
    const callee = unwrapExpression(node.expression)
    if (ts.isIdentifier(callee)) {
      if (COPY_HELPER_NAMES.has(callee.text) && node.arguments.length > 0) {
        return true
      }
      if (!visited.has(callee.text)) {
        const resolved = resolveConstInitInScope(callee.text, scope)
        if (resolved !== undefined) {
          const fn = unwrapCallbackFunction(resolved.init)
          if (fn !== undefined && !ts.isBlock(fn.body)) {
            const nextVisited = new Set(visited)
            nextVisited.add(callee.text)
            return isAlwaysPresentConfirmExpr(fn.body, resolved.scope, nextVisited)
          }
        }
      }
    }
    return false
  }
  if (ts.isIdentifier(node) && !visited.has(node.text)) {
    const resolved = resolveConstInitInScope(node.text, scope)
    if (resolved !== undefined) {
      const nextVisited = new Set(visited)
      nextVisited.add(node.text)
      return isAlwaysPresentConfirmExpr(resolved.init, resolved.scope, nextVisited)
    }
  }
  return false
}

function isUnconditionallyMarkedAttr(
  attr: ts.JsxAttribute,
  name: 'agentResponsibility' | 'data-agent-responsibility' | 'data-agent-confirm',
  relPath: string,
  scope: WriteScope,
): boolean {
  const init = attr.initializer
  if (init === undefined) return true
  if (ts.isStringLiteral(init)) {
    return name === 'data-agent-responsibility' || name === 'data-agent-confirm'
  }
  if (!ts.isJsxExpression(init) || init.expression === undefined) return false
  const expr = unwrapExpression(init.expression)
  if (name === 'agentResponsibility') {
    if (
      AGENT_RESPONSIBILITY_PASSTHROUGH_FILES.has(relPath)
      && ts.isIdentifier(expr)
      && expr.text === 'agentResponsibility'
    ) {
      return true
    }
    return isAlwaysTrueBooleanExpr(expr)
  }
  if (name === 'data-agent-responsibility') {
    return isAlwaysPresentDataAttrExpr(expr)
  }
  return isAlwaysPresentConfirmExpr(expr, scope)
}

export function scanUiConsistencySource(relPath: string, raw: string): UiConsistencyViolation[] {
  const violations: UiConsistencyViolation[] = []
  const cleaned = stripCommentsPreserveLines(raw)
  const lines = cleaned.split(/\r?\n/)
  const isTsx = relPath.endsWith('.tsx')

  lines.forEach((line, index) => {
    const lineNumber = index + 1
    if ((INPATIENT_DOCTOR_COPY_FILES.has(relPath) || CLINICAL_WORKSPACE_PREFIXES.some(prefix => relPath.startsWith(prefix) && (prefix !== 'apps/web/src/features/assistant/' || isTsx))) && !/\.test\.tsx?$/.test(relPath)) {
      for (const phrase of CLINICAL_INTERNAL_COPY) {
        if (line.includes(phrase)) violations.push({ file: relPath, line: lineNumber, rule: 'no-clinical-internal-copy', detail: `临床工作面含内部用语「${phrase}」。` })
      }
    }

    if (isTsx) {
      for (const match of line.matchAll(BARE_CONTROL_RE)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: 'no-bare-html-control',
          detail: `Bare <${match[1]}> element; use @clinmesh/ui component instead.`,
        })
      }
    }

    for (const match of line.matchAll(DIRECT_UI_SDK_IMPORT_RE)) {
      const specifier = match[1] ?? ''
      if (!ALLOWED_UI_SDK_IMPORTS.has(specifier)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: 'no-direct-ui-sdk-import',
          detail: `Direct import '${specifier}' is disallowed in apps/web; import from @clinmesh/ui instead.`,
        })
      }
    }

    for (const match of line.matchAll(RAW_TW_COLOR_RE)) {
      violations.push({
        file: relPath,
        line: lineNumber,
        rule: 'no-hardcoded-color',
        detail: `Raw Tailwind palette class '${match[0]}'; use semantic theme tokens instead.`,
      })
    }

    if (isTsx) {
      for (const match of line.matchAll(MAGIC_HEX_RE)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: 'no-hardcoded-color',
          detail: `Hardcoded hex color '${match[0].trim()}'; use semantic CSS tokens instead.`,
        })
      }
    }
  })

  if (isTsx && !/\.test\.tsx?$/.test(relPath)) {
    const source = ts.createSourceFile(relPath, cleaned, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const { root: rootScope, scopeByNode } = buildWriteScopeIndex(source)
    const visit = (node: ts.Node, scope: WriteScope): void => {
      const currentScope = scopeByNode.get(node) ?? scope
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node
        const tag = opening.tagName.getText(source)
        const attrs = opening.attributes.properties.filter(ts.isJsxAttribute)

        const singleTrackAttr = attrs.find(attr => attr.name.getText(source) === 'data-agent-single-track')
        if (singleTrackAttr !== undefined) {
          const singleTrackVal = singleTrackAttr.initializer?.getText(source) ?? ''
          if (!/^["']true["']$|^\{\s*["']true["']\s*\}$/.test(singleTrackVal)) {
            violations.push({
              file: relPath,
              line: source.getLineAndCharacterOfPosition(opening.getStart(source)).line + 1,
              rule: 'invalid-single-track-attr',
              detail: 'data-agent-single-track 必须固定设为 "true"，与 ui-agent-bridge 选择器保持一致。',
            })
          }
        }

        const isToggleControl = tag === 'Switch' || tag === 'Checkbox'
        if (isToggleControl || ['Button', 'HoldButton', 'DropdownMenuItem', 'AlertDialogAction', 'OrderCatalogCandidate', 'InpatientOrderPicker'].includes(tag)) {
          const has = (name: string) => attrs.some(attr => attr.name.getText(source) === name)
          const marked = (name: 'agentResponsibility' | 'data-agent-responsibility' | 'data-agent-confirm') => {
            if (isToggleControl && name === 'agentResponsibility') return false
            return attrs.some(attr => attr.name.getText(source) === name && isUnconditionallyMarkedAttr(attr, name, relPath, currentScope))
          }
          const text = (ts.isJsxElement(node) ? node.children.map(child => child.getText(source)).join(' ') : '')
            + attrs.filter(attr => ['aria-label', 'title', 'label'].includes(attr.name.getText(source))).map(attr => attr.initializer?.getText(source) ?? '').join(' ')
          const autoMarked = tag === 'Button' && attrs.some(attr => (attr.name.getText(source) === 'type' && attr.initializer?.getText(source) === '"submit"')
            || (attr.name.getText(source) === 'variant' && attr.initializer?.getText(source) === '"destructive"'))
          const handlerNames = isToggleControl ? ['onCheckedChange'] : ['onClick', 'onSelect', 'onPick']
          const handlerAttrs = attrs.filter(attr => handlerNames.includes(attr.name.getText(source)))
          const handlerText = handlerAttrs.map(attr => attr.initializer?.getText(source) ?? '').join(' ')
          const callsLocalWriteHelper = handlerAttrs.some(attr => nodeReferencesWriteHelper(attr.initializer, currentScope, scopeByNode))
          const writesState = callsLocalWriteHelper
            || /\.mutate(?:Async)?\s*\(|\bact\s*\([^)]*,\s*['"](?:recheck|in-progress|dismiss)['"]/.test(handlerText)
            || /\b(?:enqueueEdit|migrate|clearOutpatientLegacyDrafts|handleDiscardNoteGroup|addExaminationToChangeset|removeEntry|removeMedicationRow|onRemoveAdoptedRow|reestimate|savePci)\s*\(/.test(handlerText)
            || PROP_WRITE_CALLBACK_RE.test(handlerText)
            || (relPath === 'apps/web/src/features/pharmacy/inpatient-order-picker.tsx' && /\bpick\s*\(/.test(handlerText))
            || (relPath.startsWith('apps/web/src/features/clinical-proposal/')
              && /\b(?:handleRejectOne|onRejectActionProposal|rejectActionProposalMutation|onResubmit|resubmissionEdit)\b/.test(handlerText))
            || (relPath === 'apps/web/src/features/clinical-proposal/inline-draft-controls.tsx' && /\bonDismiss\b/.test(handlerText))
          const responsibilityCopy = !isToggleControl && tag !== 'InpatientOrderPicker' && (
            /提交|签署|签批|确认|作废|发送|批准|采纳|开立|停嘱|取消申请|重试|批量执行|开始首诊|开始复诊|迁入|套用专病组套|取消本次预计|重新预计，保留耗材清单|准备一次预计|预览收款|预览退款|预览后续|预览更正医保|预览医保待遇|预览合并收费|保存选型参数|保存耗材清单|清空未签草稿|放弃修订草稿|加入本类可开项目|加入检验|加入放射检查|加入病理会诊|添加功能检查|换回原耗材|换成这个/.test(text)
            || /\bmessages\.(?:confirmClinicalSign|previewClinicalSign|startFirstVisit|startRevisit|previewPayment|issueLaboratoryOrder|confirmDiagnosis|updateDiagnosis|confirmMedication|updateMedication|save)\b/.test(text)
          )
          const auxiliary = !writesState && (/多选|全选|选择签批|去签署|去确认|先处理未完成签批|待批准/.test(text)
            || (/setAttempt\(|setShowUnavailable\(|onSelectCall|onNavigateSection|onOpenStage|setOpen\(true\)/.test(handlerText) && !/mutate|submit|execute|confirm|approve|\.run\(/i.test(handlerText))
            || (/refetch|\.reload|search\.onSearch|\bonReload(?:Catalog|Scores|SurgeryRecords)\b|resolvedReferences\.retry/.test(handlerText) && !/mutate|\.run\(|save|submit/i.test(handlerText)))
          const hasTrigger = isToggleControl
            ? has('onCheckedChange')
            : has('onClick') || has('onSelect') || (tag === 'InpatientOrderPicker' && has('onPick'))
          if (!auxiliary && hasTrigger && (writesState || responsibilityCopy)
            && !marked('agentResponsibility') && !marked('data-agent-responsibility') && !marked('data-agent-confirm')
            && !(has('aria-haspopup') && !writesState && !/mutate|submit|execute|confirm|approve|\.run\(/i.test(handlerText)) && !autoMarked) {
            violations.push({
              file: relPath,
              line: source.getLineAndCharacterOfPosition(opening.getStart(source)).line + 1,
              rule: 'missing-agent-responsibility',
              detail: isToggleControl
                ? '写型表单控件须声明 data-agent-responsibility 或 data-agent-confirm，供桥接层强制拒绝。'
                : '责任控件须声明 agentResponsibility 或 data-agent-responsibility，供桥接层强制拒绝。',
            })
          }
        }
      }
      ts.forEachChild(node, child => visit(child, currentScope))
    }
    visit(source, rootScope)
  }
  return violations
}

export function scanUiConsistencyFile(filePath: string, repoRoot = REPO_ROOT): UiConsistencyViolation[] {
  const relPath = relative(repoRoot, filePath).replaceAll('\\', '/')
  const raw = readFileSync(filePath, 'utf8')
  return scanUiConsistencySource(relPath, raw)
}

export function lintUiConsistency(
  scanRoot = SCAN_ROOT,
  repoRoot = REPO_ROOT,
): { readonly checkedFiles: number; readonly violations: readonly UiConsistencyViolation[] } {
  const files = walkUiSourceFiles(scanRoot)
  const violations = files.flatMap(file => scanUiConsistencyFile(file, repoRoot))
  return { checkedFiles: files.length, violations }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checkedFiles, violations } = lintUiConsistency()

  if (violations.length > 0) {
    console.error(`UI consistency lint failed with ${violations.length} violation(s):`)
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.detail}`)
    }
    process.exitCode = 1
  } else {
    console.log(`UI consistency lint passed (${checkedFiles} files checked).`)
  }
}
