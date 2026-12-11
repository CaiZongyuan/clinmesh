import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface UiConsistencyViolation {
  readonly file: string
  readonly line: number
  readonly rule: 'no-bare-html-control' | 'no-direct-ui-sdk-import' | 'no-hardcoded-color' | 'no-clinical-internal-copy'
  readonly detail: string
}

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SCAN_ROOT = join(REPO_ROOT, 'apps', 'web', 'src')

const CLINICAL_INTERNAL_COPY = ['核实前不参与评分', '合成价目', '合成门诊价目', 'Synthetic outpatient price', 'FHIR 引用', '内部编号', '仅供仿真', '仅供演示', '不用于真实诊疗', '仿真环境', '免责声明', '免责说明', '免责标签', '仿真用语', '未核实', 'FHIR Reference', 'AI 用量']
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

export function scanUiConsistencySource(relPath: string, raw: string): UiConsistencyViolation[] {
  const violations: UiConsistencyViolation[] = []
  const cleaned = stripCommentsPreserveLines(raw)
  const lines = cleaned.split(/\r?\n/)
  const isTsx = relPath.endsWith('.tsx')

  lines.forEach((line, index) => {
    const lineNumber = index + 1
    if ((INPATIENT_DOCTOR_COPY_FILES.has(relPath) || CLINICAL_WORKSPACE_PREFIXES.some(prefix => relPath.startsWith(prefix))) && !/\.test\.tsx?$/.test(relPath)) {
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
