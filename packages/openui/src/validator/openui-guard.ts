import { utf8ByteLength, type ArtifactSource } from '@clinmesh/contracts/artifacts'
import {
  CLINMESH_OPENUI_ALLOWED_ACTION_SET,
  CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET,
  CLINMESH_OPENUI_ALLOWED_FUNCTION_SET,
  CLINMESH_OPENUI_FORBIDDEN_CALL_SET,
  CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES,
  CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS,
  CLINMESH_OPENUI_FORBIDDEN_RAW_RULES,
  CLINMESH_OPENUI_FORBIDDEN_STRING_RULES,
  CLINMESH_OPENUI_SAFE_ACTION_COMPONENT_SET,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_VERSION,
  SUPPORTED_OPENUI_LIBRARY_VERSIONS,
  getOpenUiAllowedComponentsForVersion,
  isSafeOpenUiNavPath,
  isSupportedOpenUiLibraryVersion,
  type OpenUiProfile,
} from '@clinmesh/contracts/openui'
import {
  autoClose,
  parseExpression,
  split,
  tokenize,
  type ASTNode,
  type ActionPlan,
} from '@openuidev/lang-core'

export interface OpenUiClientGuardIssue {
  readonly code: string
  readonly message: string
  readonly statementId?: string
}

export interface OpenUiClientGuardResult {
  readonly ok: boolean
  readonly unsupportedVersion: boolean
  readonly issues: readonly OpenUiClientGuardIssue[]
}

const ALLOWED_LOCAL_ACTION_STEP_TYPES = new Set(['set', 'reset'])

interface GuardCounters {
  astNodeCount: number
  eachCallCount: number
  safeActionCount: number
}

function validateButtonActionNode(
  actionNode: ASTNode,
  statementId: string,
  issues: OpenUiClientGuardIssue[],
): void {
  if (actionNode.k !== 'Comp' || !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(actionNode.name)) {
    issues.push({
      code: 'forbidden-action-object',
      message: 'Button 动作仅允许使用 Action([...])、@Set(...) 或 @Reset(...)，禁止传入对象字面量或其它动作。',
      statementId,
    })
    return
  }
  if (actionNode.name === 'Action') {
    const stepsArg = actionNode.args[0]
    if (!stepsArg || stepsArg.k !== 'Arr') {
      issues.push({
        code: 'forbidden-action-object',
        message: 'Action(...) 仅允许传入由 @Set / @Reset 组成的步骤数组。',
        statementId,
      })
      return
    }
    for (const step of stepsArg.els) {
      if (step.k !== 'Comp' || !CLINMESH_OPENUI_ALLOWED_ACTION_STEP_SET.has(step.name)) {
        issues.push({
          code: 'forbidden-action-object',
          message: 'Action([...]) 中仅允许包含 @Set 或 @Reset 局部只读动作步骤。',
          statementId,
        })
      }
    }
  }
}

function validateNavPathNode(
  pathNode: ASTNode | undefined,
  statementId: string,
  issues: OpenUiClientGuardIssue[],
): void {
  if (!pathNode) {
    issues.push({
      code: 'invalid-nav-path',
      message: 'NavButton 缺少安全站内路径参数。',
      statementId,
    })
    return
  }
  if (pathNode.k === 'Str') {
    if (!isSafeOpenUiNavPath(pathNode.v)) {
      issues.push({
        code: 'invalid-nav-path',
        message: `NavButton 路径 "${pathNode.v}" 不在站内安全白名单内。`,
        statementId,
      })
    }
    return
  }
  if (pathNode.k === 'Ternary') {
    validateNavPathNode(pathNode.then, statementId, issues)
    validateNavPathNode(pathNode.else, statementId, issues)
    return
  }
  issues.push({
    code: 'invalid-nav-path',
    message: 'NavButton 路径必须为静态安全站内路径字符串。',
    statementId,
  })
}

function validateAssistantPromptNode(
  promptNode: ASTNode | undefined,
  statementId: string,
  issues: OpenUiClientGuardIssue[],
): void {
  if (!promptNode) {
    issues.push({
      code: 'invalid-assistant-prompt',
      message: 'AskAssistantButton 缺少提示文本参数。',
      statementId,
    })
    return
  }
  if (promptNode.k === 'Str') {
    const text = promptNode.v.trim()
    if (text.length === 0 || text.length > OPENUI_BUDGETS.maxAssistantPromptChars) {
      issues.push({
        code: 'invalid-assistant-prompt',
        message: `AskAssistantButton 提示词长度需在 1–${OPENUI_BUDGETS.maxAssistantPromptChars} 字符内。`,
        statementId,
      })
    }
    return
  }
  if (promptNode.k === 'Ternary') {
    validateAssistantPromptNode(promptNode.then, statementId, issues)
    validateAssistantPromptNode(promptNode.else, statementId, issues)
  }
}

function inspectNode(
  node: ASTNode,
  statementId: string,
  allowedComponents: ReadonlySet<string>,
  depth: number,
  eachDepth: number,
  counters: GuardCounters,
  issues: OpenUiClientGuardIssue[],
): void {
  counters.astNodeCount += 1
  if (counters.astNodeCount > OPENUI_BUDGETS.maxAstNodes) {
    if (!issues.some(i => i.code === 'ast-node-budget-exceeded')) {
      issues.push({
        code: 'ast-node-budget-exceeded',
        message: `智能视图结构节点数量超过上限（${OPENUI_BUDGETS.maxAstNodes}）。`,
        statementId,
      })
    }
    return
  }
  if (depth > OPENUI_BUDGETS.maxNestingDepth) {
    if (!issues.some(i => i.code === 'ast-depth-budget-exceeded')) {
      issues.push({
        code: 'ast-depth-budget-exceeded',
        message: `智能视图嵌套深度超过上限（${OPENUI_BUDGETS.maxNestingDepth}）。`,
        statementId,
      })
    }
    return
  }

  switch (node.k) {
    case 'Str': {
      if (node.v.length > OPENUI_BUDGETS.maxStringLength) {
        issues.push({
          code: 'string-length-exceeded',
          message: `字符串长度超过上限（${OPENUI_BUDGETS.maxStringLength}）。`,
          statementId,
        })
      }
      for (const rule of CLINMESH_OPENUI_FORBIDDEN_STRING_RULES) {
        if (rule.regex.test(node.v)) {
          issues.push({
            code: rule.code,
            message: `检测到受禁内容：${rule.label}。`,
            statementId,
          })
        }
      }
      break
    }
    case 'Num': {
      if (!Number.isFinite(node.v)) {
        issues.push({
          code: 'non-finite-number',
          message: '包含非有限数值（NaN/Infinity）。',
          statementId,
        })
      }
      break
    }
    case 'Arr': {
      if (node.els.length > OPENUI_BUDGETS.maxArrayItems) {
        issues.push({
          code: 'array-size-exceeded',
          message: `数组长度超过上限（${OPENUI_BUDGETS.maxArrayItems}）。`,
          statementId,
        })
      }
      for (const el of node.els) {
        inspectNode(el, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      }
      break
    }
    case 'Obj': {
      for (const [key, val] of node.entries) {
        if (
          key === 'type'
          && val.k === 'Str'
          && CLINMESH_OPENUI_FORBIDDEN_LEGACY_ACTION_TYPES.has(val.v.trim().toLowerCase())
        ) {
          issues.push({
            code: 'forbidden-action-object',
            message: `禁止执行受限动作类型 "${val.v}"。`,
            statementId,
          })
        }
        inspectNode(val, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      }
      break
    }
    case 'RuntimeRef': {
      issues.push({
        code: 'forbidden-runtime-ref',
        message: `只读智能视图禁止引用 Query/Mutation "${node.n}"。`,
        statementId,
      })
      break
    }
    case 'Comp': {
      const name = node.name
      let nextEachDepth = eachDepth
      if (CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(name)) {
        issues.push({
          code: 'forbidden-call',
          message: `禁止调用受限组件或动作 "${name}"。`,
          statementId,
        })
      } else if (CLINMESH_OPENUI_ALLOWED_FUNCTION_SET.has(name)) {
        if (name === 'Each') {
          if (eachDepth >= 1) {
            issues.push({
              code: 'nested-each-forbidden',
              message: '禁止嵌套调用 @Each，以防止组合级渲染膨胀。',
              statementId,
            })
          }
          nextEachDepth = eachDepth + 1
          counters.eachCallCount += 1
          if (counters.eachCallCount > OPENUI_BUDGETS.maxEachCalls) {
            issues.push({
              code: 'each-budget-exceeded',
              message: `@Each 调用次数超过上限（${OPENUI_BUDGETS.maxEachCalls}）。`,
              statementId,
            })
          }
        }
      } else if (
        !allowedComponents.has(name)
        && !CLINMESH_OPENUI_ALLOWED_ACTION_SET.has(name)
      ) {
        issues.push({
          code: node.fn ? 'disallowed-function' : 'unknown-component',
          message: `未在当前智能视图白名单中注册的调用 "${name}"。`,
          statementId,
        })
      }
      if (name === 'Button' && node.args.length >= 2 && node.args[1] !== undefined) {
        validateButtonActionNode(node.args[1], statementId, issues)
      }
      if (CLINMESH_OPENUI_SAFE_ACTION_COMPONENT_SET.has(name) && allowedComponents.has(name)) {
        counters.safeActionCount += 1
        if (counters.safeActionCount > OPENUI_BUDGETS.maxSafeActionButtons) {
          if (!issues.some(i => i.code === 'safe-action-budget-exceeded')) {
            issues.push({
              code: 'safe-action-budget-exceeded',
              message: `NavButton 与 AskAssistantButton 总数超过上限（${OPENUI_BUDGETS.maxSafeActionButtons}）。`,
              statementId,
            })
          }
        }
        if (name === 'NavButton') {
          validateNavPathNode(node.args[1], statementId, issues)
        } else if (name === 'AskAssistantButton') {
          validateAssistantPromptNode(node.args[1], statementId, issues)
        }
      }
      for (const arg of node.args) {
        inspectNode(arg, statementId, allowedComponents, depth + 1, nextEachDepth, counters, issues)
      }
      break
    }
    case 'BinOp':
      inspectNode(node.left, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      inspectNode(node.right, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'UnaryOp':
      inspectNode(node.operand, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'Ternary':
      inspectNode(node.cond, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      inspectNode(node.then, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      inspectNode(node.else, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'Member':
      if (CLINMESH_OPENUI_FORBIDDEN_MEMBER_FIELDS.has(node.field)) {
        issues.push({
          code: 'forbidden-member-access',
          message: `禁止访问原型链属性 "${node.field}"。`,
          statementId,
        })
      }
      inspectNode(node.obj, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'Index':
      inspectNode(node.obj, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      inspectNode(node.index, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'Assign':
      inspectNode(node.value, statementId, allowedComponents, depth + 1, eachDepth, counters, issues)
      break
    case 'Ref':
      if (CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(node.n)) {
        issues.push({
          code: 'forbidden-call',
          message: `禁止调用受限组件或动作 "${node.n}"。`,
          statementId,
        })
      }
      break
    case 'Bool':
    case 'Null':
    case 'Ph':
    case 'StateRef':
      break
  }
}

/**
 * Defense-in-depth client-side AST/allowlist/budget guard before mounting `@openuidev/react-lang`.
 * Enforces version-scoped component allowlists, safe NavButton/AskAssistantButton bounds,
 * and rejects disallowed network actions, HTML/URI payloads, or oversized AST trees.
 */
export function checkOpenUiClientGuard(
  program: string,
  options: {
    readonly mode?: 'partial' | 'final'
    readonly libraryVersion?: string | undefined
    readonly profile?: OpenUiProfile | undefined
  } = {},
): OpenUiClientGuardResult {
  const mode = options.mode ?? 'final'
  const libraryVersion = options.libraryVersion ?? OPENUI_LIBRARY_VERSION
  const profile: OpenUiProfile = options.profile ?? 'clinical'
  const issues: OpenUiClientGuardIssue[] = []

  if (!isSupportedOpenUiLibraryVersion(libraryVersion)) {
    return {
      ok: false,
      unsupportedVersion: true,
      issues: [
        {
          code: 'unsupported-library-version',
          message: `不支持的智能视图组件库版本 "${libraryVersion}"（当前支持：${SUPPORTED_OPENUI_LIBRARY_VERSIONS.join(', ')}）。`,
        },
      ],
    }
  }

  if (program.trim().length === 0) {
    return {
      ok: false,
      unsupportedVersion: false,
      issues: [{ code: 'empty-program', message: '智能视图程序正文为空。' }],
    }
  }

  const contentBytes = utf8ByteLength(program)
  if (contentBytes > OPENUI_BUDGETS.maxProgramBytes) {
    return {
      ok: false,
      unsupportedVersion: false,
      issues: [
        {
          code: 'program-bytes-exceeded',
          message: `智能视图程序体积（${contentBytes} B）超过 ${OPENUI_BUDGETS.maxProgramBytes} B 上限。`,
        },
      ],
    }
  }

  for (const rule of CLINMESH_OPENUI_FORBIDDEN_RAW_RULES) {
    if (rule.regex.test(program)) {
      issues.push({
        code: rule.code,
        message: `检测到受禁语法边界：${rule.label}。`,
      })
    }
  }
  if (issues.length > 0) {
    return {
      ok: false,
      unsupportedVersion: false,
      issues,
    }
  }

  const allowedComponents = getOpenUiAllowedComponentsForVersion(libraryVersion, profile)
  const source = mode === 'partial' ? autoClose(program).text : program
  const counters: GuardCounters = { astNodeCount: 0, eachCallCount: 0, safeActionCount: 0 }
  try {
    const tokens = tokenize(source)
    const statements = split(tokens)
    if (statements.length > OPENUI_BUDGETS.maxStatements) {
      issues.push({
        code: 'statement-budget-exceeded',
        message: `智能视图语句数量（${statements.length}）超过上限（${OPENUI_BUDGETS.maxStatements}）。`,
      })
    } else {
      const astById = new Map<string, ASTNode>()
      for (const stmt of statements) {
        for (const tok of stmt.tokens) {
          if (typeof tok.v !== 'string') continue
          if ((tok.t === 17 || tok.t === 35) && CLINMESH_OPENUI_FORBIDDEN_CALL_SET.has(tok.v)) {
            issues.push({
              code: 'forbidden-call',
              message: `禁止调用受限组件或动作 "${tok.v}"。`,
              statementId: stmt.id,
            })
          } else if (tok.t === 14) {
            for (const rule of CLINMESH_OPENUI_FORBIDDEN_STRING_RULES) {
              if (rule.regex.test(tok.v)) {
                issues.push({
                  code: rule.code,
                  message: `检测到受禁内容：${rule.label}。`,
                  statementId: stmt.id,
                })
              }
            }
          }
        }
        const ast = parseExpression(stmt.tokens)
        astById.set(stmt.id, ast)
        inspectNode(ast, stmt.id, allowedComponents, 1, 0, counters, issues)
      }
      if (mode === 'final') {
        const rootStmt = statements.find(s => s.id === 'root') ?? statements.find(s => !s.id.startsWith('$'))
        let rootAst: ASTNode | undefined = rootStmt ? astById.get(rootStmt.id) : undefined
        const visited = new Set<string>()
        while (rootAst && (rootAst.k === 'Assign' || (rootAst.k === 'Ref' && !visited.has(rootAst.n)))) {
          if (rootAst.k === 'Assign') {
            rootAst = rootAst.value
          } else {
            visited.add(rootAst.n)
            rootAst = astById.get(rootAst.n)
          }
        }
        if (!rootAst || rootAst.k !== 'Comp' || rootAst.fn || rootAst.name !== 'Col') {
          issues.push({
            code: 'invalid-root-component',
            message: '智能视图根节点必须为 Col 组件。',
            ...(rootStmt ? { statementId: rootStmt.id } : {}),
          })
        }
      }
    }
  } catch (error) {
    issues.push({
      code: mode === 'partial' ? 'partial-parse-incomplete' : 'parse-exception',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  return {
    ok: issues.length === 0,
    unsupportedVersion: false,
    issues,
  }
}

/**
 * Verifies that an evaluated button ActionPlan strictly contains local read-only state steps
 * (`set` or `reset`) and never executes external URLs, assistant triggers, or tool mutations.
 */
export function isSafeOpenUiActionPlan(value: unknown): value is ActionPlan {
  if (typeof value !== 'object' || value === null || !('steps' in value)) {
    return false
  }
  const candidate = value as { steps?: unknown }
  if (!Array.isArray(candidate.steps) || candidate.steps.length === 0) {
    return false
  }
  return candidate.steps.every((step) => {
    if (typeof step !== 'object' || step === null) return false
    const record = step as { type?: unknown; target?: unknown; targets?: unknown }
    if (typeof record.type !== 'string' || !ALLOWED_LOCAL_ACTION_STEP_TYPES.has(record.type)) {
      return false
    }
    if (record.type === 'set') {
      return typeof record.target === 'string' && record.target.startsWith('$')
    }
    return Array.isArray(record.targets) && record.targets.every(t => typeof t === 'string')
  })
}

export function isSafeOpenUiAssistantPrompt(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (text.length === 0 || text.length > OPENUI_BUDGETS.maxAssistantPromptChars) return false
  return !CLINMESH_OPENUI_FORBIDDEN_STRING_RULES.some(rule => rule.regex.test(text))
}

function readAstString(node: ASTNode | undefined): string | null {
  if (!node) return null
  if (node.k === 'Str') return node.v
  if (node.k === 'Num') return String(node.v)
  return null
}

function collectSummaryLines(
  node: ASTNode,
  lines: string[],
  depth: number,
  budget: { nodes: number },
): void {
  if (lines.length >= 48 || depth > OPENUI_BUDGETS.maxNestingDepth) return
  budget.nodes += 1
  if (budget.nodes > OPENUI_BUDGETS.maxAstNodes) return
  if (node.k === 'Comp') {
    const name = node.name
    if (name === 'Title' || name === 'Text' || name === 'Caption') {
      const text = readAstString(node.args[0])
      if (text) lines.push(text)
    } else if (name === 'Callout') {
      const heading = readAstString(node.args[0])
      const body = readAstString(node.args[1])
      if (heading || body) {
        lines.push(`[提示] ${[heading, body].filter(Boolean).join('：')}`)
      }
    } else if (name === 'Metric') {
      const label = readAstString(node.args[0])
      const value = readAstString(node.args[1])
      const unit = readAstString(node.args[2])
      if (label && value) {
        lines.push(`${label}: ${value}${unit ? ` ${unit}` : ''}`)
      }
    } else if (name === 'Progress') {
      const label = readAstString(node.args[0])
      const value = readAstString(node.args[1])
      const display = readAstString(node.args[3])
      if (label) {
        lines.push(`[进度] ${label}: ${display ?? value ?? ''}`)
      }
    } else if (name === 'EvidenceCard') {
      const title = readAstString(node.args[0])
      const source = readAstString(node.args[1])
      const summary = readAstString(node.args[2])
      if (title) {
        lines.push(`[循证证据] ${title}${source ? ` (${source})` : ''}${summary ? ` — ${summary}` : ''}`)
      }
    } else if (name === 'TabItem' || name === 'AccordionItem') {
      const label = readAstString(node.args[1])
      if (label) lines.push(`## ${label}`)
    } else if (name === 'KeyValue') {
      const itemsNode = node.args[0]
      if (itemsNode?.k === 'Arr') {
        for (const item of itemsNode.els.slice(0, 12)) {
          if (item.k !== 'Obj') continue
          const lbl = readAstString(item.entries.find(([k]) => k === 'label')?.[1])
          const valNode = item.entries.find(([k]) => k === 'value')?.[1]
          const val = valNode?.k === 'Null' ? '暂无记录' : readAstString(valNode)
          if (lbl) lines.push(`${lbl}: ${val ?? '暂无记录'}`)
        }
      }
    } else if (name === 'List') {
      const itemsNode = node.args[0]
      if (itemsNode?.k === 'Arr') {
        for (const item of itemsNode.els.slice(0, 12)) {
          if (item.k !== 'Obj') continue
          const ttl = readAstString(item.entries.find(([k]) => k === 'title')?.[1])
          if (ttl) lines.push(`- ${ttl}`)
        }
      }
    } else if (name === 'Chart') {
      const title = readAstString(node.args[0])
      const unit = readAstString(node.args[4])
      if (title) {
        lines.push(`[图表] ${title}${unit ? ` (${unit})` : ''}`)
      }
    } else if (name === 'Table') {
      const rowsNode = node.args[1]
      const rowCount = rowsNode?.k === 'Arr' ? rowsNode.els.length : null
      lines.push(rowCount !== null ? `[表格] 共 ${rowCount} 行记录` : '[表格] 结构化检验/临床数据表')
    } else if (name === 'Timeline') {
      const itemsNode = node.args[0]
      if (itemsNode?.k === 'Arr') {
        for (const item of itemsNode.els.slice(0, 8)) {
          if (item.k !== 'Obj') continue
          const timeEntry = item.entries.find(([k]) => k === 'time')?.[1]
          const titleEntry = item.entries.find(([k]) => k === 'title')?.[1]
          const t = readAstString(timeEntry)
          const ttl = readAstString(titleEntry)
          if (t || ttl) {
            lines.push(`- ${[t, ttl].filter(Boolean).join(' ')}`)
          }
        }
      }
    }
    for (const arg of node.args) {
      collectSummaryLines(arg, lines, depth + 1, budget)
    }
    return
  }
  if (node.k === 'Arr') {
    for (const el of node.els.slice(0, OPENUI_BUDGETS.maxArrayItems)) {
      collectSummaryLines(el, lines, depth + 1, budget)
    }
  } else if (node.k === 'Ternary') {
    collectSummaryLines(node.then, lines, depth + 1, budget)
    collectSummaryLines(node.else, lines, depth + 1, budget)
  }
}

/**
 * Extracts a clean, honest plain-text clinical summary from an OpenUI program AST
 * for clipboard copy or unsupported-version downgrade display (never disguised as HTML).
 * Enforces strict byte, statement, AST node, and depth budgets before parsing.
 */
export function extractOpenUiTextSummary(
  program: string,
  title: string,
  sources: readonly ArtifactSource[],
  zh: boolean,
): string {
  const extracted: string[] = []
  const withinBytes = utf8ByteLength(program) <= OPENUI_BUDGETS.maxProgramBytes
  const hasForbiddenRaw = CLINMESH_OPENUI_FORBIDDEN_RAW_RULES.some(rule => rule.regex.test(program))
  if (withinBytes && !hasForbiddenRaw) {
    try {
      const tokens = tokenize(autoClose(program).text)
      const statements = split(tokens)
      if (statements.length <= OPENUI_BUDGETS.maxStatements) {
        const budget = { nodes: 0 }
        for (const stmt of statements) {
          if (budget.nodes > OPENUI_BUDGETS.maxAstNodes) break
          const ast = parseExpression(stmt.tokens)
          collectSummaryLines(ast, extracted, 1, budget)
        }
      }
    } catch {
      // Fall back to title + sources if AST cannot be parsed cleanly
    }
  }

  const deduped = Array.from(new Set(extracted.map(s => s.trim()).filter(s => s.length > 0)))
  const output: string[] = [
    `${zh ? '【临床只读视图摘要】' : '[Read-Only Clinical View Summary]'} ${title}`,
  ]
  if (deduped.length > 0) {
    output.push(...deduped)
  }
  if (sources.length > 0) {
    output.push('')
    output.push(zh ? '数据来源与假设标注：' : 'Clinical Sources & Assumptions:')
    for (const src of sources) {
      const meta = [src.kind, src.observedAt, src.refId, src.note].filter(Boolean).join(' · ')
      output.push(`- ${src.label}${meta ? ` (${meta})` : ''}`)
    }
  }
  output.push('')
  output.push(
    zh
      ? '说明：以上为对话内智能视图只读摘要，仅供临床辅助分析，非正式医嘱或处方。'
      : 'Note: Read-only Intelligence UI summary for clinical decision support only; not a formal order.',
  )
  return output.join('\n')
}
