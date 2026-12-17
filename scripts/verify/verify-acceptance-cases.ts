import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { z } from 'zod'

export const FROZEN_ACCEPTANCE_CASES_SHA256 =
  '416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78'

export const ACCEPTANCE_CASES_RELATIVE_PATH = 'data/manifests/acceptance-cases.json'
export const PENDING_ACCEPTANCE_CASES_RELATIVE_PATH = 'data/manifests/acceptance-cases-pending.json'

/**
 * 初始待交付确定性用例编号集合（T11 冻结基线，只允许删减、禁止新增）。
 * 随着各执行票交付确定性测试并从 data/manifests/acceptance-cases-pending.json 删除对应编号，
 * 任何已覆盖编号均不能被重新加入待交付清单。
 */
export const INITIAL_PENDING_DETERMINISTIC_CASE_IDS: ReadonlySet<string> = new Set([
  'PF-03',
  'PF-04',
  'PF-05',
  'PF-06',
  'PF-07',
  'PF-10',
  'PF-11',
  'PF-13',
  'PF-14',
  'DR-05',
  'DR-06',
  'DR-07',
  'DR-08',
  'DR-09',
  'DR-10',
  'DR-12',
  'DR-14',
])

const caseSummarySchema = z.object({
  id: z.string().min(1),
  group: z.string().min(1),
  mode: z.enum(['model', 'deterministic', 'manual']),
  title: z.string().min(1),
  tickets: z.array(z.string().min(1)).optional(),
})

const casesEnvelopeSchema = z.object({
  schema: z.literal('clinmesh.acceptance-cases/v1'),
  status: z.literal('frozen'),
  cases: z.array(caseSummarySchema).min(1),
})

const pendingListSchema = z.strictObject({
  schema: z.literal('clinmesh.acceptance-cases-pending/v1'),
  note: z.string().min(1),
  pending: z.array(z.strictObject({
    id: z.string().min(1),
    tickets: z.array(z.string().min(1)).min(1),
  })),
})

export interface FrozenHashVerificationResult {
  readonly ok: boolean
  readonly expectedSha256: string
  readonly actualSha256: string | null
  readonly caseCount: number
  readonly deterministicCaseIds: readonly string[]
  readonly errors: readonly string[]
}

export interface ActiveTestTitle {
  readonly title: string
  readonly line: number
}

export interface CoverageMatch {
  readonly file: string
  readonly line: number
  readonly title: string
}

export interface DeterministicCoverageVerificationResult {
  readonly ok: boolean
  readonly totalDeterministic: number
  readonly coveredIds: readonly string[]
  readonly pendingIds: readonly string[]
  readonly missingIds: readonly string[]
  readonly stalePendingIds: readonly string[]
  readonly coverage: ReadonlyMap<string, readonly CoverageMatch[]>
  readonly errors: readonly string[]
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..')

export function verifyFrozenCasesHash(repoRoot = DEFAULT_REPO_ROOT): FrozenHashVerificationResult {
  const filePath = resolve(repoRoot, ACCEPTANCE_CASES_RELATIVE_PATH)
  if (!existsSync(filePath)) {
    return {
      ok: false,
      expectedSha256: FROZEN_ACCEPTANCE_CASES_SHA256,
      actualSha256: null,
      caseCount: 0,
      deterministicCaseIds: [],
      errors: [`SYS-04: 缺少冻结用例文件 ${ACCEPTANCE_CASES_RELATIVE_PATH}`],
    }
  }

  const rawBytes = readFileSync(filePath)
  const actualSha256 = createHash('sha256').update(rawBytes).digest('hex')
  const errors: string[] = []

  if (actualSha256 !== FROZEN_ACCEPTANCE_CASES_SHA256) {
    errors.push(
      `SYS-04: 冻结用例文件 ${ACCEPTANCE_CASES_RELATIVE_PATH} 哈希不匹配（期望 ${FROZEN_ACCEPTANCE_CASES_SHA256}，实际 ${actualSha256}）`,
    )
  }

  let caseCount = 0
  let deterministicCaseIds: string[] = []
  try {
    const parsed = casesEnvelopeSchema.safeParse(JSON.parse(rawBytes.toString('utf8')))
    if (!parsed.success) {
      errors.push(`SYS-04: 冻结用例文件结构校验失败：${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    } else {
      caseCount = parsed.data.cases.length
      deterministicCaseIds = parsed.data.cases
        .filter(item => item.mode === 'deterministic')
        .map(item => item.id)
    }
  } catch (error) {
    errors.push(`SYS-04: 冻结用例文件 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }

  return {
    ok: errors.length === 0,
    expectedSha256: FROZEN_ACCEPTANCE_CASES_SHA256,
    actualSha256,
    caseCount,
    deterministicCaseIds,
    errors,
  }
}

const TEST_ROOT_NAMES = new Set(['it', 'test'])
const SKIPPED_MODIFIERS = new Set(['skip', 'todo', 'fixme', 'skipIf'])
const ACTIVE_MODIFIERS = new Set(['concurrent', 'serial', 'sequential', 'fails', 'only', 'runIf'])
const PARAMETERIZED_MODIFIERS = new Set(['each', 'for'])

function unwrapPropertyChain(expr: ts.Expression): { root: string; modifiers: string[] } | null {
  const modifiers: string[] = []
  let current: ts.Expression = expr
  while (ts.isPropertyAccessExpression(current)) {
    modifiers.unshift(current.name.text)
    current = current.expression
  }
  if (!ts.isIdentifier(current)) return null
  return { root: current.text, modifiers }
}

function isActiveTestCall(node: ts.CallExpression): boolean {
  const callee = node.expression
  // Case 1: it(...), test(...), it.concurrent(...), test.only(...)
  const directChain = unwrapPropertyChain(callee)
  if (directChain !== null && TEST_ROOT_NAMES.has(directChain.root)) {
    if (directChain.modifiers.some(mod => SKIPPED_MODIFIERS.has(mod))) return false
    return directChain.modifiers.every(mod => ACTIVE_MODIFIERS.has(mod))
  }

  // Case 2: it.each(...)(...), test.for(...)(...), it.concurrent.each(...)(...)
  if (ts.isCallExpression(callee)) {
    const innerChain = unwrapPropertyChain(callee.expression)
    if (innerChain !== null && TEST_ROOT_NAMES.has(innerChain.root)) {
      if (innerChain.modifiers.some(mod => SKIPPED_MODIFIERS.has(mod))) return false
      const last = innerChain.modifiers.at(-1)
      if (last === undefined || !PARAMETERIZED_MODIFIERS.has(last)) return false
      return innerChain.modifiers.slice(0, -1).every(mod => ACTIVE_MODIFIERS.has(mod))
    }
  }

  // Case 3: it.each`...`(...) / test.each`...`(...)
  if (ts.isTaggedTemplateExpression(callee)) {
    const tagChain = unwrapPropertyChain(callee.tag)
    if (tagChain !== null && TEST_ROOT_NAMES.has(tagChain.root)) {
      if (tagChain.modifiers.some(mod => SKIPPED_MODIFIERS.has(mod))) return false
      const last = tagChain.modifiers.at(-1)
      if (last === undefined || !PARAMETERIZED_MODIFIERS.has(last)) return false
      return tagChain.modifiers.slice(0, -1).every(mod => ACTIVE_MODIFIERS.has(mod))
    }
  }

  return false
}

function extractStringFragments(node: ts.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text]
  }
  if (ts.isTemplateExpression(node)) {
    const parts = [node.head.text]
    for (const span of node.templateSpans) {
      parts.push(...extractStringFragments(span.expression))
      parts.push(span.literal.text)
    }
    return parts
  }
  if (ts.isParenthesizedExpression(node)) {
    return extractStringFragments(node.expression)
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [...extractStringFragments(node.left), ...extractStringFragments(node.right)]
  }
  if (ts.isConditionalExpression(node)) {
    return [...extractStringFragments(node.whenTrue), ...extractStringFragments(node.whenFalse)]
  }
  return []
}

export function extractActiveTestTitles(sourceText: string, fileName: string): ActiveTestTitle[] {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const results: ActiveTestTitle[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isActiveTestCall(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0]!
      const fragments = extractStringFragments(firstArg)
      if (fragments.length > 0) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
        results.push({ title: fragments.join(' '), line: line + 1 })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return results
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function scanDeterministicCaseCoverage(
  repoRoot: string,
  deterministicCaseIds: readonly string[],
): Map<string, CoverageMatch[]> {
  const coverage = new Map<string, CoverageMatch[]>(deterministicCaseIds.map(id => [id, []]))
  const patterns = deterministicCaseIds.map(id => ({
    id,
    regex: new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(id)}(?![A-Za-z0-9-])`),
  }))

  const files = globSync(
    [
      'apps/**/*.{test,spec}.{ts,tsx}',
      'packages/**/*.{test,spec}.{ts,tsx}',
      'scripts/**/*.{test,spec}.{ts,tsx}',
    ],
    {
      cwd: repoRoot,
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/.generated/**',
        '**/coverage/**',
        'references/**',
      ],
    },
  )
    .map(path => path.split(sep).join('/'))
    .sort()

  for (const relPath of files) {
    const sourceText = readFileSync(resolve(repoRoot, relPath), 'utf8')
    const activeTitles = extractActiveTestTitles(sourceText, relPath)
    for (const entry of activeTitles) {
      for (const { id, regex } of patterns) {
        if (regex.test(entry.title)) {
          coverage.get(id)!.push({ file: relPath, line: entry.line, title: entry.title })
        }
      }
    }
  }

  return coverage
}

export function verifyDeterministicCaseCoverage(
  repoRoot = DEFAULT_REPO_ROOT,
): DeterministicCoverageVerificationResult {
  const errors: string[] = []
  const casesPath = resolve(repoRoot, ACCEPTANCE_CASES_RELATIVE_PATH)
  if (!existsSync(casesPath)) {
    return {
      ok: false,
      totalDeterministic: 0,
      coveredIds: [],
      pendingIds: [],
      missingIds: [],
      stalePendingIds: [],
      coverage: new Map(),
      errors: [`SYS-06: 缺少冻结用例文件 ${ACCEPTANCE_CASES_RELATIVE_PATH}`],
    }
  }

  const parsedCases = casesEnvelopeSchema.safeParse(JSON.parse(readFileSync(casesPath, 'utf8')))
  if (!parsedCases.success) {
    return {
      ok: false,
      totalDeterministic: 0,
      coveredIds: [],
      pendingIds: [],
      missingIds: [],
      stalePendingIds: [],
      coverage: new Map(),
      errors: [`SYS-06: 冻结用例文件结构无效：${parsedCases.error.message}`],
    }
  }

  const deterministicCases = parsedCases.data.cases.filter(item => item.mode === 'deterministic')
  const deterministicById = new Map(deterministicCases.map(item => [item.id, item]))
  const deterministicIds = deterministicCases.map(item => item.id)

  const pendingPath = resolve(repoRoot, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH)
  const pendingMap = new Map<string, readonly string[]>()
  if (existsSync(pendingPath)) {
    const parsedPending = pendingListSchema.safeParse(JSON.parse(readFileSync(pendingPath, 'utf8')))
    if (!parsedPending.success) {
      errors.push(
        `SYS-06: 待交付清单 ${PENDING_ACCEPTANCE_CASES_RELATIVE_PATH} 格式错误：${parsedPending.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      )
    } else {
      for (const item of parsedPending.data.pending) {
        if (pendingMap.has(item.id)) {
          errors.push(`SYS-06: 待交付清单存在重复编号 ${item.id}`)
          continue
        }
        if (!deterministicById.has(item.id)) {
          errors.push(`SYS-06: 待交付清单包含非确定性或不存在的编号 ${item.id}`)
          continue
        }
        if (!INITIAL_PENDING_DETERMINISTIC_CASE_IDS.has(item.id)) {
          errors.push(`SYS-06: 待交付清单只允许删减、禁止新增已交付编号 ${item.id}`)
          continue
        }
        pendingMap.set(item.id, item.tickets)
      }
    }
  } else {
    errors.push(`SYS-06: 缺少待交付清单 ${PENDING_ACCEPTANCE_CASES_RELATIVE_PATH}`)
  }

  const coverage = scanDeterministicCaseCoverage(repoRoot, deterministicIds)
  const coveredIds: string[] = []
  const pendingIds: string[] = []
  const missingIds: string[] = []
  const stalePendingIds: string[] = []

  for (const id of deterministicIds) {
    const matches = coverage.get(id) ?? []
    const isPending = pendingMap.has(id)
    if (matches.length > 0) {
      coveredIds.push(id)
      if (isPending) {
        stalePendingIds.push(id)
        const first = matches[0]!
        errors.push(
          `SYS-06: 编号 ${id} 已有测试覆盖（${first.file}:${first.line}），请从 ${PENDING_ACCEPTANCE_CASES_RELATIVE_PATH} 中删除该项`,
        )
      }
    } else if (isPending) {
      pendingIds.push(id)
    } else {
      missingIds.push(id)
      const tickets = deterministicById.get(id)?.tickets?.join('、') ?? '未登记'
      errors.push(`SYS-06: 确定性用例 ${id}（负责票：${tickets}）缺少名称含编号的活跃自动化测试`)
    }
  }

  return {
    ok: errors.length === 0,
    totalDeterministic: deterministicIds.length,
    coveredIds,
    pendingIds,
    missingIds,
    stalePendingIds,
    coverage,
    errors,
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const hashResult = verifyFrozenCasesHash(DEFAULT_REPO_ROOT)
  const coverageResult = verifyDeterministicCaseCoverage(DEFAULT_REPO_ROOT)
  const allErrors = [...hashResult.errors, ...coverageResult.errors]

  if (allErrors.length === 0) {
    console.log(
      `verify-acceptance-cases: SYS-04 通过（sha256=${hashResult.actualSha256}，共 ${hashResult.caseCount} 条用例）；` +
        `SYS-06 通过（确定性用例 ${coverageResult.totalDeterministic} 条：已覆盖 ${coverageResult.coveredIds.length} 条，待交付清单 ${coverageResult.pendingIds.length} 条）。`,
    )
  } else {
    console.error('verify-acceptance-cases: 检测到以下违规：')
    for (const err of allErrors) {
      console.error(`  - ${err}`)
    }
    process.exitCode = 1
  }
}
