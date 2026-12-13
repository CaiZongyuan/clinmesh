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
  /\.mutate(?:Async)?\s*\(|\benqueueEdit\s*\(|\bclearOutpatientLegacyDrafts\s*\(|\bonMigrate\s*\(/

function nodeReferencesIdentifier(root: ts.Node | undefined, names: ReadonlySet<string>): boolean {
  if (root === undefined || names.size === 0) return false
  let found = false
  const walk = (node: ts.Node): void => {
    if (found) return
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const parent = node.parent
      const isPropertyName = parent !== undefined && (
        (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || (ts.isPropertyAssignment(parent) && parent.name === node)
      )
      if (!isPropertyName) {
        found = true
        return
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

function collectLocalWriteHelpers(source: ts.SourceFile): Set<string> {
  const bodies = new Map<string, ts.Node>()
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      bodies.set(node.name.text, node.body)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      let init: ts.Expression = node.initializer
      if (ts.isCallExpression(init) && init.expression.getText(source) === 'useCallback' && init.arguments[0] !== undefined) {
        init = init.arguments[0]
      }
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        bodies.set(node.name.text, init.body)
      }
    }
    ts.forEachChild(node, collect)
  }
  collect(source)

  const helpers = new Set<string>()
  for (const [name, body] of bodies) {
    if (DIRECT_WRITE_HELPER_RE.test(body.getText(source))) helpers.add(name)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const [name, body] of bodies) {
      if (helpers.has(name)) continue
      if (nodeReferencesIdentifier(body, helpers)) {
        helpers.add(name)
        changed = true
      }
    }
  }
  return helpers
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
    const localWriteHelpers = collectLocalWriteHelpers(source)
    const visit = (node: ts.Node): void => {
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

        if (['Button', 'HoldButton', 'DropdownMenuItem', 'AlertDialogAction', 'OrderCatalogCandidate', 'InpatientOrderPicker'].includes(tag)) {
          const has = (name: string) => attrs.some(attr => attr.name.getText(source) === name)
          const marked = (name: string) => attrs.some(attr => {
            if (attr.name.getText(source) !== name) return false
            const init = attr.initializer?.getText(source) ?? ''
            return !/^\{\s*(?:false|null|undefined)\s*\}$/.test(init)
              && !/:\s*(?:false|null|undefined)\s*\}$/.test(init)
              && !/\?\s*(?:false|null|undefined)\s*:/.test(init)
          })
          const text = (ts.isJsxElement(node) ? node.children.map(child => child.getText(source)).join(' ') : '')
            + attrs.filter(attr => ['aria-label', 'title', 'label'].includes(attr.name.getText(source))).map(attr => attr.initializer?.getText(source) ?? '').join(' ')
          const autoMarked = tag === 'Button' && attrs.some(attr => (attr.name.getText(source) === 'type' && attr.initializer?.getText(source) === '"submit"')
            || (attr.name.getText(source) === 'variant' && attr.initializer?.getText(source) === '"destructive"'))
          const handlerAttrs = attrs.filter(attr => ['onClick', 'onSelect', 'onPick'].includes(attr.name.getText(source)))
          const handlerText = handlerAttrs.map(attr => attr.initializer?.getText(source) ?? '').join(' ')
          const callsLocalWriteHelper = handlerAttrs.some(attr => nodeReferencesIdentifier(attr.initializer, localWriteHelpers))
          const writesState = callsLocalWriteHelper
            || /\.mutate(?:Async)?\s*\(|\bact\s*\([^)]*,\s*['"](?:recheck|in-progress|dismiss)['"]/.test(handlerText)
            || /\b(?:enqueueEdit|migrate|clearOutpatientLegacyDrafts|handleDiscardNoteGroup|addExaminationToChangeset|removeEntry|removeMedicationRow|onRemoveAdoptedRow|reestimate|savePci)\s*\(/.test(handlerText)
            || /\bon(?:Adopt(?:All|Fill)?|UndoTurn|ReplaceWithSuggestion|AppendSuggestion|DismissDraft|Sign|PreviewSign|IssueLegacyOrder|Migrate|RemoveAdoptedRow)\b/.test(handlerText)
            || (relPath === 'apps/web/src/features/pharmacy/inpatient-order-picker.tsx' && /\bpick\s*\(/.test(handlerText))
            || (relPath.startsWith('apps/web/src/features/clinical-proposal/')
              && /\b(?:handleRejectOne|onRejectActionProposal|rejectActionProposalMutation|onResubmit|resubmissionEdit)\b/.test(handlerText))
            || (relPath === 'apps/web/src/features/clinical-proposal/inline-draft-controls.tsx' && /\bonDismiss\b/.test(handlerText))
          const responsibilityCopy = tag !== 'InpatientOrderPicker' && (
            /提交|签署|签批|确认|作废|发送|批准|采纳|开立|停嘱|取消申请|重试|批量执行|开始首诊|开始复诊|迁入|套用专病组套|取消本次预计|重新预计，保留耗材清单|准备一次预计|预览收款|预览退款|预览后续|预览更正医保|预览医保待遇|预览合并收费|保存选型参数|保存耗材清单|清空未签草稿|放弃修订草稿|加入本类可开项目|加入检验|加入放射检查|加入病理会诊|添加功能检查|换回原耗材|换成这个/.test(text)
            || /\bmessages\.(?:confirmClinicalSign|previewClinicalSign|startFirstVisit|startRevisit|previewPayment|issueLaboratoryOrder|confirmDiagnosis|updateDiagnosis|confirmMedication|updateMedication)\b/.test(text)
          )
          const auxiliary = !writesState && (/多选|全选|选择签批|去签署|去确认|先处理未完成签批|待批准/.test(text)
            || (/setAttempt\(|setShowUnavailable\(|onSelectCall|onNavigateSection|onOpenStage|setOpen\(true\)/.test(handlerText) && !/mutate|submit|execute|confirm|approve|\.run\(/i.test(handlerText))
            || (/refetch|\.reload|search\.onSearch|\bonReload(?:Catalog|Scores|SurgeryRecords)\b|resolvedReferences\.retry/.test(handlerText) && !/mutate|\.run\(|save|submit/i.test(handlerText)))
          if (!auxiliary && (has('onClick') || has('onSelect') || (tag === 'InpatientOrderPicker' && has('onPick'))) && (writesState || responsibilityCopy)
            && !marked('agentResponsibility') && !marked('data-agent-responsibility') && !marked('data-agent-confirm') && !(has('aria-haspopup') && !writesState && !/mutate|submit|execute|confirm|approve|\.run\(/i.test(handlerText)) && !autoMarked) {
            violations.push({ file: relPath, line: source.getLineAndCharacterOfPosition(opening.getStart(source)).line + 1,
              rule: 'missing-agent-responsibility', detail: '责任控件须声明 agentResponsibility 或 data-agent-responsibility，供桥接层强制拒绝。' })
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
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
