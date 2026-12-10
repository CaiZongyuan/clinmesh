import type { ClinicalFact, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import {
  MANDATORY_FORBIDDEN_PACK_ACTIONS,
  diseasePackSchema,
  diseasePackSigningPayloadSchema,
  diseasePackTriggerAnchorsSchema,
  effectiveDiseasePackSchema,
  hospitalOverlaySchema,
  type DiseasePack,
  type DiseasePackFactTriggerNode,
  type DiseasePackFileChecksum,
  type DiseasePackManifest,
  type DiseasePackReadinessItem,
  type DiseasePackSigningPayload,
  type DiseasePackStageState,
  type DiseasePackStatus,
  type DiseasePackTaskReadinessResult,
  type DiseasePackTimestampField,
  type DiseasePackTriggerAnchor,
  type DiseasePackTriggerNode,
  type DiseasePackTrustLevel,
  type DeduplicatedQuestionnaireItem,
  type EffectiveDiseasePack,
  type FollowUpLdlSummary,
  type HospitalOverlay,
} from '@clinmesh/contracts/disease-pack'
import {
  formatShanghaiDateBucket,
  parseIsoTimestampMs,
  toShanghaiCalendarDate,
} from './as-of-cutoff.ts'
import {
  PUBLIC_VALIDITY_DAYS_BY_ITEM_CODE,
  getPublicValidityDays,
  resolveCanonicalItemCode,
} from './clinical-fact-ledger.ts'
import {
  PUBLIC_CONCEPT_VOCABULARY,
  evaluateConceptMappingEligibility,
  getConceptAncestors,
  resolveEffectiveConceptVocabulary,
} from './concept-vocabulary.ts'

export type DiseasePackErrorCode =
  | 'PACK_ARCHIVE_REJECTED'
  | 'PACK_CODE_FORBIDDEN'
  | 'PACK_SCHEMA_INVALID'
  | 'PACK_SIGNATURE_INVALID'
  | 'PACK_UNVERIFIED_PUBLICATION'
  | 'PACK_FORMULA_VERSION_NOT_FOUND'
  | 'HOSPITAL_OVERLAY_PACK_MISMATCH'
  | 'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN'
  | 'TASK_NOT_FOUND_IN_PACK'

export class DiseasePackValidationError extends Error {
  readonly status: 400 | 422

  constructor(
    readonly code: DiseasePackErrorCode,
    message: string,
    status?: 400 | 422,
  ) {
    super(message)
    this.name = 'DiseasePackValidationError'
    this.status = status ?? (
      code === 'PACK_ARCHIVE_REJECTED' || code === 'PACK_SIGNATURE_INVALID' ? 422 : 400
    )
  }
}

export interface PlatformFormulaDefinition {
  readonly formulaId: string
  readonly version: number
  readonly titleZh: string
  readonly titleEn: string
  readonly category: 'renal' | 'cardiovascular-risk' | 'lipid'
}

const PLATFORM_FORMULAS: readonly PlatformFormulaDefinition[] = [
  {
    category: 'renal',
    formulaId: 'ckd-epi-2021',
    titleEn: 'CKD-EPI 2021 eGFR',
    titleZh: 'CKD-EPI 2021 估算肾小球滤过率',
    version: 1,
  },
  {
    category: 'renal',
    formulaId: 'cockcroft-gault',
    titleEn: 'Cockcroft-Gault Creatinine Clearance',
    titleZh: 'Cockcroft-Gault 肌酐清除率',
    version: 1,
  },
  {
    category: 'cardiovascular-risk',
    formulaId: 'grace-acs',
    titleEn: 'GRACE ACS Risk Score',
    titleZh: 'GRACE 急性冠脉综合征评分',
    version: 1,
  },
  {
    category: 'cardiovascular-risk',
    formulaId: 'timi-ua-nstemi',
    titleEn: 'TIMI UA/NSTEMI Risk Score',
    titleZh: 'TIMI UA/NSTEMI 危险评分',
    version: 1,
  },
  {
    category: 'cardiovascular-risk',
    formulaId: 'precise-dapt',
    titleEn: 'PRECISE-DAPT Bleeding Score',
    titleZh: 'PRECISE-DAPT 出血风险评分',
    version: 1,
  },
  {
    category: 'lipid',
    formulaId: 'ascvd-ldl-target',
    titleEn: 'ASCVD Risk & LDL-C Goal',
    titleZh: 'ASCVD 危险分层与 LDL-C 目标值',
    version: 1,
  },
]

export const PLATFORM_FORMULA_REGISTRY: ReadonlyMap<string, PlatformFormulaDefinition> = new Map(
  PLATFORM_FORMULAS.map(item => [`${item.formulaId}@${item.version}`, item]),
)

export function hasPlatformFormulaVersion(formulaId: string, version: number): boolean {
  return PLATFORM_FORMULA_REGISTRY.has(`${formulaId}@${version}`)
}

export function listPlatformFormulas(): readonly PlatformFormulaDefinition[] {
  return PLATFORM_FORMULAS
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue)
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => [key, canonicalizeJsonValue(entry)] as const)
  return Object.fromEntries(entries)
}

/** 规范化 JSON 序列化（按 UTF-16 码点确定性排序对象键，忽略 undefined 字段，跨平台可复现）。 */
export function canonicalizeDiseasePackJson(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value))
}

/** 构造并规范化专病包 v2 签名／内容哈希载荷：`{ manifest, files: [{ path, sha256 }] }`。 */
export function serializeDiseasePackSigningPayload(payload: {
  readonly manifest: DiseasePackManifest
  readonly files: readonly DiseasePackFileChecksum[]
}): string {
  const sortedFiles = [...payload.files].toSorted((left, right) => (
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  ))
  const validated: DiseasePackSigningPayload = diseasePackSigningPayloadSchema.parse({
    files: sortedFiles,
    manifest: payload.manifest,
  })
  return canonicalizeDiseasePackJson(validated)
}

function assertJsonValuesOnly(value: unknown, path: string, seen: Set<object>): void {
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new DiseasePackValidationError(
      'PACK_CODE_FORBIDDEN',
      `Disease pack must contain JSON values only; found ${typeof value} at ${path}`,
    )
  }
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValuesOnly(item, `${path}[${index}]`, seen))
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    assertJsonValuesOnly(entry, `${path}.${key}`, seen)
  }
}

function splitTopLevelAlternatives(expression: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inBracket = false
  let escaped = false
  let current = ''
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (inBracket) {
      current += ch
      if (ch === ']') inBracket = false
      continue
    }
    if (ch === '[') {
      inBracket = true
      current += ch
      continue
    }
    if (ch === '(') {
      depth += 1
      current += ch
      continue
    }
    if (ch === ')') {
      depth -= 1
      current += ch
      continue
    }
    if (ch === '|' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function findClosingBracket(expr: string, openIndex: number): number {
  let escaped = false
  for (let i = openIndex + 1; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === ']') return i
  }
  return -1
}

function isFollowedByZeroMinQuantifier(expr: string, nextIndex: number): boolean {
  const next = expr[nextIndex]
  if (next === '?' || next === '*') return true
  if (next === '{') {
    return /^\{0+(?:,\d*)?\}/.test(expr.slice(nextIndex))
  }
  return false
}

function decodeAnchoredEscape(
  branch: string,
  backslashIndex: number,
): { kind: 'literal'; char: string; nextIndex: number } | { kind: 'stop' } | { kind: 'unsupported' } {
  const next = branch[backslashIndex + 1]
  if (next === undefined) return { kind: 'unsupported' }

  // 字符类、词边界与数字反向引用：终止前缀提取于此之前（若此前已有确定前缀则安全保留，否则返回 null）
  if (/^[dDwWsSbB0-9]$/.test(next)) {
    return { kind: 'stop' }
  }

  // 十六进制编码字符 `\xHH`
  if (next === 'x') {
    const hex = branch.slice(backslashIndex + 2, backslashIndex + 4)
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { kind: 'unsupported' }
    }
    const codePoint = Number.parseInt(hex, 16)
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return { kind: 'unsupported' }
    }
    return { kind: 'literal', char: String.fromCharCode(codePoint), nextIndex: backslashIndex + 4 }
  }

  // Unicode 编码字符 `\uHHHH`（非 u 模式下 `\u{...}` 或残缺转义语义不可靠，保守拒绝）
  if (next === 'u') {
    const hex = branch.slice(backslashIndex + 2, backslashIndex + 6)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
      return { kind: 'unsupported' }
    }
    const codePoint = Number.parseInt(hex, 16)
    if (codePoint <= 0x1f || codePoint === 0x7f || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return { kind: 'unsupported' }
    }
    return { kind: 'literal', char: String.fromCharCode(codePoint), nextIndex: backslashIndex + 6 }
  }

  // 仅放行非词字符的字面标点转义（如 `\.`、`\-`、`\/`、`\\`）；其余字母转义（`\c`、`\k`、`\p`、`\t` 等）保守拒绝
  if (/^[A-Za-z0-9_]$/.test(next)) {
    return { kind: 'unsupported' }
  }
  const code = next.charCodeAt(0)
  if (code <= 0x1f || code === 0x7f) {
    return { kind: 'unsupported' }
  }
  return { kind: 'literal', char: next, nextIndex: backslashIndex + 2 }
}

function expandSimpleAnchoredBranch(branch: string, maxExpansions = 32): string[] | null {
  let prefixes: string[] = ['']
  let i = 0
  while (i < branch.length) {
    const ch = branch[i]!
    if (ch === '\\') {
      const decoded = decodeAnchoredEscape(branch, i)
      if (decoded.kind === 'unsupported') return null
      if (decoded.kind === 'stop') break
      // 若转义字面量后紧跟 `?`、`*`、`{0,…}` 等可选量词，前缀只取到它之前
      if (isFollowedByZeroMinQuantifier(branch, decoded.nextIndex)) {
        break
      }
      prefixes = prefixes.map(p => `${p}${decoded.char}`)
      i = decoded.nextIndex
      continue
    }
    if (ch === '[') {
      const closeIdx = findClosingBracket(branch, i)
      if (closeIdx === -1) return null
      const body = branch.slice(i + 1, closeIdx)
      if (body.startsWith('^') || body.length === 0) break
      // 若字符类后紧跟 `*`、`?`、`{0,…}` 等可选量词，停止于当前已提取的公共前缀
      if (isFollowedByZeroMinQuantifier(branch, closeIdx + 1)) {
        break
      }
      // 展开简单显式字符集合（如 `[67]`、`[56]`），遇到范围、转义或过大集合则截断在已有字面量前缀
      if (body.includes('-') || body.includes('\\')) {
        break
      }
      const chars = [...body]
      if (prefixes.length * chars.length > maxExpansions) {
        break
      }
      prefixes = prefixes.flatMap(p => chars.map(c => `${p}${c}`))
      i = closeIdx + 1
      continue
    }
    if ('^$.*+?()|{}'.includes(ch)) {
      break
    }
    if (isFollowedByZeroMinQuantifier(branch, i + 1)) {
      break
    }
    prefixes = prefixes.map(p => `${p}${ch}`)
    i += 1
  }
  const cleaned = [...new Set(prefixes.filter(p => p.length > 0))]
  return cleaned.length > 0 ? cleaned : null
}

/** 读取有效专病包的运行态状态投影（优先返回独立投影的 `effectiveStatus`，不修改原制品 `manifest.status`）。 */
export function resolveEffectivePackStatus(effectivePack: EffectiveDiseasePack): DiseasePackStatus {
  return effectivePack.effectiveStatus ?? effectivePack.pack.manifest.status
}

function findMatchingGroupEnd(expr: string, openIndex: number): number {
  let depth = 0
  let inBracket = false
  let escaped = false
  for (let i = openIndex; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inBracket) {
      if (ch === ']') inBracket = false
      continue
    }
    if (ch === '[') {
      inBracket = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function stripUnescapedTrailingDollar(expr: string): string {
  if (!expr.endsWith('$')) return expr
  let trailingBackslashes = 0
  for (let idx = expr.length - 2; idx >= 0 && expr[idx] === '\\'; idx -= 1) {
    trailingBackslashes += 1
  }
  return trailingBackslashes % 2 === 0 ? expr.slice(0, -1) : expr
}

function extractPrefixesFromAnchoredBody(body: string, depth = 0): string[] | null {
  if (depth > 8 || body.length === 0) return null
  const current = stripUnescapedTrailingDollar(body)
  if (current.length === 0) return null

  const branches = splitTopLevelAlternatives(current)
  if (branches.length > 1) {
    const combined = new Set<string>()
    for (const branch of branches) {
      const sub = extractPrefixesFromAnchoredBody(branch, depth + 1)
      if (sub === null) return null
      for (const prefix of sub) combined.add(prefix)
    }
    return combined.size > 0 ? [...combined] : null
  }

  const single = branches[0] ?? ''
  if (single.length === 0) return null

  if (single.startsWith('(')) {
    const closeIdx = findMatchingGroupEnd(single, 0)
    if (closeIdx === -1) return null
    // 仅允许普通捕获组 `(...)` 与非捕获组 `(?:...)`；前瞻/后瞻断言、命名组与内联修饰组一律保守拒绝
    if (single.startsWith('(?') && !single.startsWith('(?:')) {
      return null
    }
    if (isFollowedByZeroMinQuantifier(single, closeIdx + 1)) {
      return null
    }
    const inner = single.startsWith('(?:')
      ? single.slice(3, closeIdx)
      : single.slice(1, closeIdx)
    return extractPrefixesFromAnchoredBody(inner, depth + 1)
  }

  return expandSimpleAnchoredBranch(single)
}

/**
 * 从锚定正则（如 `^(?:I20|I21|36\.0[67])`、`^I20|^I21`、`^R07`）确定性提取编码前缀；
 * 顶层分支必须全部带行首锚点 `^` 且每个匹配分支都可证明产出非空前缀，否则返回 `null` 要求显式声明 `anchors`。
 */
export function extractAnchoredCodePrefixesFromPattern(pattern: string): string[] | null {
  const trimmed = pattern.trim()
  if (trimmed.length === 0) return null
  const topLevelBranches = splitTopLevelAlternatives(trimmed)
  if (topLevelBranches.length === 0) return null
  const result = new Set<string>()
  for (const rawBranch of topLevelBranches) {
    if (!rawBranch.startsWith('^')) {
      return null
    }
    const anchoredBody = rawBranch.slice(1)
    const expanded = extractPrefixesFromAnchoredBody(anchoredBody)
    if (expanded === null) return null
    for (const prefix of expanded) {
      result.add(prefix)
    }
  }
  return result.size > 0 ? [...result] : null
}

export interface DerivedTriggerAnchorsResult {
  readonly anchors: DiseasePackTriggerAnchor[]
  readonly unextractableReasons: string[]
}

interface AnchorBucket {
  category: DiseasePackFactTriggerNode['category']
  codePrefixes: Set<string>
  conceptCodes: Set<string>
}

interface NodeAnchorEvaluation {
  readonly buckets: Map<string, AnchorBucket>
  readonly covered: boolean
  readonly reasons: string[]
}

function mergeAnchorBuckets(
  target: Map<string, AnchorBucket>,
  source: Map<string, AnchorBucket>,
): void {
  for (const [key, src] of source.entries()) {
    let dst = target.get(key)
    if (dst === undefined) {
      dst = { category: src.category, codePrefixes: new Set(), conceptCodes: new Set() }
      target.set(key, dst)
    }
    for (const code of src.conceptCodes) dst.conceptCodes.add(code)
    for (const prefix of src.codePrefixes) dst.codePrefixes.add(prefix)
  }
}

function evaluateNodeAnchors(current: DiseasePackTriggerNode): NodeAnchorEvaluation {
  switch (current.kind) {
    case 'fact': {
      if (current.presence === 'absent') {
        return {
          buckets: new Map(),
          covered: false,
          reasons: [`absent fact trigger (category=${current.category ?? 'any'}) cannot supply positive recall anchors`],
        }
      }
      const buckets = new Map<string, AnchorBucket>()
      const key = current.category ?? '__any__'
      const bucket: AnchorBucket = { category: current.category, codePrefixes: new Set(), conceptCodes: new Set() }
      let covered = false
      const reasons: string[] = []

      // `matchesFactLeaf` 对 itemCodes 与 itemCodePattern 取交集：存在 itemCodes 时其本身即为完备召回超集。
      if (current.itemCodes !== undefined && current.itemCodes.length > 0) {
        for (const code of current.itemCodes) {
          bucket.conceptCodes.add(code)
        }
        covered = true
      }
      if (current.itemCodePattern !== undefined) {
        const prefixes = extractAnchoredCodePrefixesFromPattern(current.itemCodePattern)
        if (prefixes !== null) {
          for (const prefix of prefixes) {
            bucket.codePrefixes.add(prefix)
          }
          covered = true
        } else if (!covered) {
          reasons.push(
            `itemCodePattern '${current.itemCodePattern}' cannot be deterministically reduced to anchored codePrefixes covering all branches`,
          )
        }
      }
      if (!covered && reasons.length === 0) {
        reasons.push(
          `fact trigger (category=${current.category ?? 'any'}) declares neither itemCodes nor an anchored itemCodePattern`,
        )
      }
      if (covered) {
        buckets.set(key, bucket)
      }
      return { buckets, covered, reasons }
    }
    case 'anyOf': {
      const buckets = new Map<string, AnchorBucket>()
      const reasons: string[] = []
      if (current.nodes.length === 0) {
        return { buckets, covered: false, reasons: ['empty anyOf trigger cannot derive recall anchors'] }
      }
      let allCovered = true
      for (const child of current.nodes) {
        const res = evaluateNodeAnchors(child)
        if (!res.covered) {
          allCovered = false
          reasons.push(...res.reasons)
        } else {
          mergeAnchorBuckets(buckets, res.buckets)
        }
      }
      return { buckets: allCovered ? buckets : new Map(), covered: allCovered, reasons }
    }
    case 'allOf': {
      const buckets = new Map<string, AnchorBucket>()
      const reasons: string[] = []
      let anyCovered = false
      for (const child of current.nodes) {
        const res = evaluateNodeAnchors(child)
        if (res.covered) {
          anyCovered = true
          mergeAnchorBuckets(buckets, res.buckets)
        } else {
          reasons.push(...res.reasons)
        }
      }
      return {
        buckets: anyCovered ? buckets : new Map(),
        covered: anyCovered,
        reasons: anyCovered ? [] : reasons,
      }
    }
    case 'sequence': {
      const firstRes = evaluateNodeAnchors(current.first)
      const thenRes = evaluateNodeAnchors(current.then)
      const buckets = new Map<string, AnchorBucket>()
      if (firstRes.covered) mergeAnchorBuckets(buckets, firstRes.buckets)
      if (thenRes.covered) mergeAnchorBuckets(buckets, thenRes.buckets)
      const covered = firstRes.covered || thenRes.covered
      return {
        buckets: covered ? buckets : new Map(),
        covered,
        reasons: covered ? [] : [...firstRes.reasons, ...thenRes.reasons],
      }
    }
    case 'not':
      return {
        buckets: new Map(),
        covered: false,
        reasons: ['negated trigger (not) cannot supply positive recall anchors'],
      }
  }
}

/**
 * 从触发条件 AST 确定性推导可证明覆盖全部匹配分支的召回索引锚点（概念码或编码前缀）。
 * 无法证明覆盖全部分支时返回空的 `anchors` 并在 `unextractableReasons` 记录原因。
 */
export function deriveTriggerRecallAnchors(node: DiseasePackTriggerNode): DerivedTriggerAnchorsResult {
  const evaluated = evaluateNodeAnchors(node)
  if (!evaluated.covered) {
    return {
      anchors: [],
      unextractableReasons: evaluated.reasons.length > 0
        ? evaluated.reasons
        : ['trigger contains no positive fact condition covering all matching branches'],
    }
  }

  const anchors: DiseasePackTriggerAnchor[] = []
  for (const [, bucket] of [...evaluated.buckets.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const conceptCodes = [...bucket.conceptCodes].toSorted()
    const codePrefixes = [...bucket.codePrefixes].toSorted()
    if (conceptCodes.length === 0 && codePrefixes.length === 0) continue
    anchors.push({
      ...(bucket.category === undefined ? {} : { category: bucket.category }),
      ...(codePrefixes.length > 0 ? { codePrefixes } : {}),
      ...(conceptCodes.length > 0 ? { conceptCodes } : {}),
    })
  }

  if (anchors.length === 0) {
    return {
      anchors: [],
      unextractableReasons: ['trigger contains no positive fact condition with conceptCodes or anchored codePrefixes'],
    }
  }

  return { anchors, unextractableReasons: [] }
}

function collectPositiveTriggerItemMatchers(
  node: DiseasePackTriggerNode,
  codes: Set<string>,
  patterns: RegExp[],
): void {
  switch (node.kind) {
    case 'fact': {
      if (node.presence === 'absent') return
      for (const code of node.itemCodes ?? []) {
        codes.add(code)
      }
      if (node.itemCodePattern !== undefined) {
        patterns.push(new RegExp(node.itemCodePattern))
      }
      return
    }
    case 'allOf':
    case 'anyOf':
      for (const child of node.nodes) {
        collectPositiveTriggerItemMatchers(child, codes, patterns)
      }
      return
    case 'sequence':
      collectPositiveTriggerItemMatchers(node.first, codes, patterns)
      collectPositiveTriggerItemMatchers(node.then, codes, patterns)
      return
    case 'not':
      return
  }
}

/** Validate that every rule-out check item's orderable requiredItemCodes are covered by its evaluation condition. */
export function validateRuleOutCheckItemConsistency(pack: DiseasePack): void {
  for (const ruleOut of pack.ruleOutChecklist ?? []) {
    for (const checkItem of ruleOut.checkItems ?? []) {
      if (checkItem.condition === undefined || !checkItem.requiredItemCodes || checkItem.requiredItemCodes.length === 0) {
        continue
      }
      const codes = new Set<string>()
      const patterns: RegExp[] = []
      collectPositiveTriggerItemMatchers(checkItem.condition, codes, patterns)
      for (const reqCode of checkItem.requiredItemCodes) {
        const covered = codes.has(reqCode) || patterns.some(re => re.test(reqCode))
        if (!covered) {
          throw new DiseasePackValidationError(
            'PACK_SCHEMA_INVALID',
            `Disease pack ${pack.manifest.id} rule-out checkItem '${checkItem.id}' declares requiredItemCode '${reqCode}' which is not covered by its condition.itemCodes`,
          )
        }
      }
    }
  }
}

/** Parse and strictly validate a declarative Disease Pack, its recall anchors, and platform formula references. */
export function validateAndParseDiseasePack(
  rawPack: unknown,
): DiseasePack {
  assertJsonValuesOnly(rawPack, 'pack', new Set())

  const parsed = diseasePackSchema.safeParse(rawPack)
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .slice(0, 5)
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    throw new DiseasePackValidationError(
      'PACK_SCHEMA_INVALID',
      `Disease pack schema validation failed: ${issueSummary}`,
    )
  }

  const pack = parsed.data
  const triggersWithAnchors = pack.triggers.map(trigger => {
    if (trigger.anchors !== undefined && trigger.anchors.length > 0) {
      return trigger
    }
    const derived = deriveTriggerRecallAnchors(trigger.condition)
    if (derived.anchors.length === 0 || derived.unextractableReasons.length > 0) {
      throw new DiseasePackValidationError(
        'PACK_SCHEMA_INVALID',
        `Disease pack ${pack.manifest.id} trigger '${trigger.id}' cannot deterministically derive recall anchors (${derived.unextractableReasons.join('; ')}); please explicitly declare anchors (conceptCodes or codePrefixes)`,
      )
    }
    const validatedAnchors = diseasePackTriggerAnchorsSchema.safeParse(derived.anchors)
    if (!validatedAnchors.success) {
      const issueSummary = validatedAnchors.error.issues
        .slice(0, 5)
        .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      throw new DiseasePackValidationError(
        'PACK_SCHEMA_INVALID',
        `Disease pack ${pack.manifest.id} trigger '${trigger.id}' derived recall anchors failed schema validation: ${issueSummary}`,
      )
    }
    return {
      ...trigger,
      anchors: validatedAnchors.data,
    }
  })
  const normalizedPack: DiseasePack = {
    ...pack,
    triggers: triggersWithAnchors,
  }

  if (normalizedPack.conceptVocabulary !== undefined) {
    for (const node of normalizedPack.conceptVocabulary.nodes) {
      if (node.packId !== undefined && node.packId !== normalizedPack.manifest.id) {
        throw new DiseasePackValidationError(
          'PACK_SCHEMA_INVALID',
          `Concept node ${node.code} declares packId '${node.packId}', expected '${normalizedPack.manifest.id}'`,
        )
      }
    }
    resolveEffectiveConceptVocabulary({
      packLayer: normalizedPack.conceptVocabulary,
      publicLayer: PUBLIC_CONCEPT_VOCABULARY,
    })
  }
  for (const ref of normalizedPack.formulaRefs) {
    if (!hasPlatformFormulaVersion(ref.formulaId, ref.version)) {
      throw new DiseasePackValidationError(
        'PACK_FORMULA_VERSION_NOT_FOUND',
        `Unknown platform formula version referenced by pack ${normalizedPack.manifest.id}: ${ref.formulaId}@${ref.version}`,
      )
    }
  }
  validateRuleOutCheckItemConsistency(normalizedPack)

  return normalizedPack
}

export interface PublicLayerPolicyInput {
  readonly validityDaysByItemCode?: Readonly<Record<string, number>>
  readonly examPassThreshold?: number
}

export const DEFAULT_PUBLIC_DISEASE_PACK_LAYER: PublicLayerPolicyInput = Object.freeze({
  examPassThreshold: 0.8,
  validityDaysByItemCode: Object.freeze({ ...PUBLIC_VALIDITY_DAYS_BY_ITEM_CODE }),
})

function readOwnNumericRecord(map: Readonly<Record<string, number>> | undefined, key: string): number | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined
}

function readOwnTextRecord(map: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined
}

function applyTightenedValidityOverrides(
  validityMap: Record<string, number>,
  overrides: ReadonlyArray<{ itemCode: string; maxValidityDays: number }>,
  layerLabel: string,
): void {
  for (const item of overrides) {
    const canonical = resolveCanonicalItemCode(item.itemCode)
    const baseVal = readOwnNumericRecord(validityMap, canonical)
      ?? readOwnNumericRecord(validityMap, item.itemCode)
      ?? getPublicValidityDays(canonical)
    if (baseVal !== null && baseVal !== undefined && item.maxValidityDays > baseVal) {
      throw new DiseasePackValidationError(
        'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
        `${layerLabel} cannot loosen validityDays for ${canonical} from ${baseVal}d to ${item.maxValidityDays}d`,
      )
    }
    validityMap[canonical] = baseVal == null
      ? item.maxValidityDays
      : Math.min(baseVal, item.maxValidityDays)
    if (canonical !== item.itemCode) {
      validityMap[item.itemCode] = validityMap[canonical]!
    }
  }
}

/**
 * Merge publicLayer -> diseasePack -> hospitalOverlay.
 * Localizations replace cleanly, while safety rules may only tighten.
 */
export function mergeThreeLayerPack(input: {
  contentHash?: string | undefined
  effectiveStatus?: DiseasePackStatus | undefined
  publicLayer?: PublicLayerPolicyInput | undefined
  diseasePack: DiseasePack
  hospitalOverlay?: unknown
  trustLevel?: DiseasePackTrustLevel | undefined
}): EffectiveDiseasePack {
  const pack = input.diseasePack

  let overlay: HospitalOverlay | undefined
  if (input.hospitalOverlay !== undefined) {
    assertJsonValuesOnly(input.hospitalOverlay, 'hospitalOverlay', new Set())
    const parsedOverlay = hospitalOverlaySchema.safeParse(input.hospitalOverlay)
    if (!parsedOverlay.success) {
      const issueSummary = parsedOverlay.error.issues
        .slice(0, 5)
        .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      throw new DiseasePackValidationError(
        'PACK_SCHEMA_INVALID',
        `Hospital overlay schema validation failed: ${issueSummary}`,
      )
    }
    overlay = parsedOverlay.data
    if (overlay.packId !== pack.manifest.id) {
      throw new DiseasePackValidationError(
        'HOSPITAL_OVERLAY_PACK_MISMATCH',
        `Hospital overlay packId ${overlay.packId} does not match pack ${pack.manifest.id}`,
      )
    }
  }

  if (pack.conceptVocabulary !== undefined || overlay?.conceptVocabulary !== undefined) {
    resolveEffectiveConceptVocabulary({
      ...(overlay?.conceptVocabulary === undefined ? {} : { hospitalLayer: overlay.conceptVocabulary }),
      ...(pack.conceptVocabulary === undefined ? {} : { packLayer: pack.conceptVocabulary }),
      publicLayer: PUBLIC_CONCEPT_VOCABULARY,
    })
  }

  const validityMap: Record<string, number> = {
    ...PUBLIC_VALIDITY_DAYS_BY_ITEM_CODE,
    ...input.publicLayer?.validityDaysByItemCode,
  }

  applyTightenedValidityOverrides(
    validityMap,
    pack.qualityTightenings.validityOverrides,
    `Pack ${pack.manifest.id}`,
  )

  const adjustments = overlay?.safetyAdjustments
  if (adjustments?.redLineRemovals && adjustments.redLineRemovals.length > 0) {
    throw new DiseasePackValidationError(
      'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
      `Hospital overlay ${overlay?.hospitalId} cannot remove red-line rules (${adjustments.redLineRemovals.join(', ')})`,
    )
  }
  if (adjustments?.forbiddenActionRemovals && adjustments.forbiddenActionRemovals.length > 0) {
    throw new DiseasePackValidationError(
      'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
      `Hospital overlay ${overlay?.hospitalId} cannot remove forbidden actions (${adjustments.forbiddenActionRemovals.join(', ')})`,
    )
  }
  if (adjustments?.triggerRemovals && adjustments.triggerRemovals.length > 0) {
    throw new DiseasePackValidationError(
      'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
      `Hospital overlay ${overlay?.hospitalId} cannot remove triggers (${adjustments.triggerRemovals.join(', ')})`,
    )
  }

  if (input.publicLayer?.examPassThreshold !== undefined) {
    const packThreshold = pack.qualityTightenings.examPassThreshold ?? pack.examSuite.passThreshold
    if (packThreshold < input.publicLayer.examPassThreshold || pack.examSuite.passThreshold < input.publicLayer.examPassThreshold) {
      throw new DiseasePackValidationError(
        'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
        `Pack ${pack.manifest.id} cannot lower public examPassThreshold (${input.publicLayer.examPassThreshold})`,
      )
    }
  }

  applyTightenedValidityOverrides(
    validityMap,
    adjustments?.validityOverrides ?? [],
    `Hospital overlay ${overlay?.hospitalId ?? 'unknown'}`,
  )

  const redLineById = new Map(pack.qualityTightenings.redLineRules.map(rule => [rule.id, rule]))
  for (const addition of adjustments?.redLineAdditions ?? []) {
    const existing = redLineById.get(addition.id)
    if (existing !== undefined) {
      if (existing.itemCode !== addition.itemCode || existing.conditionSummary !== addition.conditionSummary) {
        throw new DiseasePackValidationError(
          'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
          `Hospital overlay ${overlay?.hospitalId} cannot weaken or alter existing red-line rule ${addition.id}`,
        )
      }
      continue
    }
    redLineById.set(addition.id, addition)
  }

  const forbiddenActions = [
    ...new Set([
      ...MANDATORY_FORBIDDEN_PACK_ACTIONS,
      ...pack.toolPolicy.forbiddenActions,
      ...(adjustments?.forbiddenActionAdditions ?? []),
    ]),
  ]
  const forbiddenSet = new Set(forbiddenActions)

  const basePassThreshold = Math.max(
    input.publicLayer?.examPassThreshold ?? 0,
    pack.qualityTightenings.examPassThreshold ?? pack.examSuite.passThreshold,
  )
  if (adjustments?.examPassThreshold !== undefined && adjustments.examPassThreshold < basePassThreshold) {
    throw new DiseasePackValidationError(
      'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
      `Hospital overlay ${overlay?.hospitalId} cannot lower examPassThreshold from ${basePassThreshold} to ${adjustments.examPassThreshold}`,
    )
  }
  const effectiveExamPassThreshold = Math.max(basePassThreshold, adjustments?.examPassThreshold ?? 0)

  const effectivePack: DiseasePack = {
    ...pack,
    qualityTightenings: {
      ...(pack.qualityTightenings.examPassThreshold === undefined && adjustments?.examPassThreshold === undefined
        ? {}
        : { examPassThreshold: effectiveExamPassThreshold }),
      redLineRules: [...redLineById.values()],
      validityOverrides: [
        ...pack.qualityTightenings.validityOverrides,
        ...(adjustments?.validityOverrides ?? []),
      ],
    },
    triggers: [...pack.triggers, ...(adjustments?.triggerAdditions ?? [])],
  }

  return effectiveDiseasePackSchema.parse({
    contentHash: input.contentHash ?? '0'.repeat(64),
    effectiveAllowedTools: pack.toolPolicy.allowedTools.filter(tool => !forbiddenSet.has(tool)),
    effectiveExamPassThreshold,
    effectiveForbiddenActions: forbiddenActions,
    effectiveRedLines: [...redLineById.values()],
    ...(input.effectiveStatus === undefined ? {} : { effectiveStatus: input.effectiveStatus }),
    effectiveValidityDaysByItemCode: validityMap,
    ...(overlay === undefined ? {} : { hospitalOverlay: overlay }),
    localizations: overlay?.localizations ?? {},
    pack: effectivePack,
    trustLevel: input.trustLevel ?? 'dev-unsigned',
  })
}

export interface TriggerEvaluationOptions {
  readonly asOf?: string
  readonly encounterIdByFactId?: Readonly<Record<string, string>>
  readonly encounterIdByRecordId?: Readonly<Record<string, string>>
  readonly vocabulary?: ConceptVocabulary
}

export interface TriggerEvaluationResult {
  readonly matched: boolean
  readonly matchedFactIds: string[]
  readonly missingReasons: string[]
}

const MS_PER_DAY = 86_400_000

function parseTimestampMs(iso: string | null | undefined): number | null {
  return parseIsoTimestampMs(iso)
}

function readFactTimestampIso(fact: ClinicalFact, field: DiseasePackTimestampField): string | null {
  if (field === 'effectiveAt') return fact.effectiveAt
  if (field === 'reportedAt') return fact.reportedAt
  return fact.ingestedAt
}

function extractNumericFactValue(fact: ClinicalFact): { value: number; unit: string | null } | null {
  const norm = fact.value.normalizedValue
  if (typeof norm === 'number' && Number.isFinite(norm)) {
    return { unit: null, value: norm }
  }
  if (norm !== null && typeof norm === 'object' && 'value' in norm && typeof norm.value === 'number' && Number.isFinite(norm.value)) {
    return { unit: typeof norm.unit === 'string' ? norm.unit : null, value: norm.value }
  }
  return null
}

function resolveEncounterKey(fact: ClinicalFact, field: DiseasePackTimestampField, options?: TriggerEvaluationOptions): string {
  const explicitByFact = readOwnTextRecord(options?.encounterIdByFactId, fact.factId)
  if (explicitByFact) return `enc:${explicitByFact}`
  const explicitByRecord = readOwnTextRecord(options?.encounterIdByRecordId, fact.provenance.recordId)
  if (explicitByRecord) return `enc:${explicitByRecord}`
  const tsIso = readFactTimestampIso(fact, field) ?? fact.ingestedAt
  const dayBucket = formatShanghaiDateBucket(tsIso)
  return `${fact.provenance.sourceSystemId}::${dayBucket}`
}

export function collectApprovedExactTargets(
  sourceCodes: readonly string[],
  vocabulary: ConceptVocabulary | undefined,
  asOfDate: string | undefined,
): Set<string> {
  const normalized = new Set<string>()
  for (const code of sourceCodes) {
    normalized.add(code)
    normalized.add(resolveCanonicalItemCode(code))
    if (vocabulary === undefined) continue
    for (const mapping of vocabulary.mappings) {
      if (mapping.sourceCode !== code) continue
      const eligibility = evaluateConceptMappingEligibility(
        mapping,
        asOfDate === undefined ? undefined : { asOfDate },
      )
      if (eligibility.eligibleForScoreAndRedLine) {
        normalized.add(mapping.targetConceptCode)
      }
    }
  }
  return normalized
}

function collectEligibleConceptCodesForFact(
  factCode: string,
  vocabulary: ConceptVocabulary | undefined,
  asOfDate: string | undefined,
): string[] {
  const codes = new Set<string>([factCode, resolveCanonicalItemCode(factCode)])
  if (vocabulary === undefined) {
    return [...codes]
  }
  if (vocabulary.nodes.some(node => node.code === factCode)) {
    for (const ancestor of getConceptAncestors(factCode, vocabulary)) {
      codes.add(ancestor)
    }
  }
  for (const mapping of vocabulary.mappings) {
    if (mapping.sourceCode !== factCode) continue
    const eligibility = evaluateConceptMappingEligibility(
      mapping,
      asOfDate === undefined ? undefined : { asOfDate },
    )
    if (!eligibility.eligibleForScoreAndRedLine) continue
    codes.add(mapping.targetConceptCode)
    for (const ancestor of getConceptAncestors(mapping.targetConceptCode, vocabulary)) {
      codes.add(ancestor)
    }
  }
  return [...codes]
}

function matchesFactLeaf(
  node: DiseasePackFactTriggerNode,
  fact: ClinicalFact,
  asOfMs: number | null,
  vocabulary?: ConceptVocabulary,
  asOfDate?: string,
): boolean {
  if (fact.presence !== 'present' && fact.presence !== 'absent') return false
  if (node.category !== undefined && fact.category !== node.category) return false
  if (node.presence !== fact.presence) return false
  if (node.requireEligible && !fact.eligibleForScoringAndRedLine) return false
  if (node.verificationStatus !== undefined && fact.verificationStatus !== node.verificationStatus) return false

  if (node.itemCodes !== undefined || node.itemCodePattern !== undefined) {
    const factConceptCodes = collectEligibleConceptCodesForFact(fact.itemCode.code, vocabulary, asOfDate)
    if (node.itemCodes !== undefined) {
      const normalizedMatches = collectApprovedExactTargets(node.itemCodes, vocabulary, asOfDate)
      if (!factConceptCodes.some(code => normalizedMatches.has(code))) return false
    }
    if (node.itemCodePattern !== undefined) {
      const pattern = new RegExp(node.itemCodePattern)
      if (!factConceptCodes.some(code => pattern.test(code))) return false
    }
  }

  if (node.minValue !== undefined || node.maxValue !== undefined || node.unit !== undefined) {
    const numeric = extractNumericFactValue(fact)
    if (numeric === null) return false
    if (node.unit !== undefined && numeric.unit !== node.unit) return false
    if (node.minValue !== undefined && numeric.value < node.minValue) return false
    if (node.maxValue !== undefined && numeric.value > node.maxValue) return false
  }

  if (node.textPattern !== undefined) {
    const regex = new RegExp(node.textPattern, 'i')
    const candidateText = `${fact.itemCode.display} ${fact.value.rawText}`
    if (!regex.test(candidateText)) return false
  }

  if (node.abnormal !== undefined) {
    if (typeof fact.abnormal !== 'boolean' || fact.abnormal !== node.abnormal) return false
  }

  if (node.withinDays !== undefined && node.timestampField !== undefined) {
    if (asOfMs === null) return false
    const tsMs = parseTimestampMs(readFactTimestampIso(fact, node.timestampField))
    if (tsMs === null || tsMs > asOfMs || (asOfMs - tsMs) > node.withinDays * MS_PER_DAY) {
      return false
    }
  }

  return true
}

/** Pure trigger combinator AST evaluator over ClinicalFactLedger facts. */
export function evaluatePackTrigger(
  node: DiseasePackTriggerNode,
  ledger: ClinicalFactLedger,
  options?: TriggerEvaluationOptions,
): TriggerEvaluationResult {
  const effectiveAsOf = options?.asOf ?? ledger.trace.evaluatedAsOf
  const asOfMs = parseTimestampMs(effectiveAsOf)
  if (asOfMs === null) {
    return {
      matched: false,
      matchedFactIds: [],
      missingReasons: ['invalid-as-of-timestamp'],
    }
  }
  const asOfDate = toShanghaiCalendarDate(effectiveAsOf)

  if (node.kind === 'fact') {
    const matchedFacts = ledger.facts.filter(fact => matchesFactLeaf(node, fact, asOfMs, options?.vocabulary, asOfDate))
    const requiredCount = node.minCount ?? 1
    if (matchedFacts.length >= requiredCount) {
      return {
        matched: true,
        matchedFactIds: matchedFacts.map(fact => fact.factId),
        missingReasons: [],
      }
    }
    const label = node.itemCodes?.join('/') ?? node.itemCodePattern ?? node.category ?? 'fact'
    return {
      matched: false,
      matchedFactIds: [],
      missingReasons: [
        requiredCount > 1 && matchedFacts.length > 0
          ? `insufficient-count:${label}:${matchedFacts.length}/${requiredCount}`
          : `missing:${label}`,
      ],
    }
  }

  if (node.kind === 'sequence') {
    const firstResult = evaluatePackTrigger(node.first, ledger, options)
    const thenResult = evaluatePackTrigger(node.then, ledger, options)
    if (!firstResult.matched || !thenResult.matched) {
      return {
        matched: false,
        matchedFactIds: [],
        missingReasons: [...firstResult.missingReasons, ...thenResult.missingReasons],
      }
    }
    const factsById = new Map(ledger.facts.map(fact => [fact.factId, fact]))
    const firstFacts = firstResult.matchedFactIds
      .map(id => factsById.get(id))
      .filter((fact): fact is ClinicalFact => fact !== undefined)
    const thenFacts = thenResult.matchedFactIds
      .map(id => factsById.get(id))
      .filter((fact): fact is ClinicalFact => fact !== undefined)

    for (const firstFact of firstFacts) {
      const firstMs = parseTimestampMs(readFactTimestampIso(firstFact, node.timestampField))
      if (firstMs === null) continue
      const firstEnc = resolveEncounterKey(firstFact, node.timestampField, options)

      for (const thenFact of thenFacts) {
        if (firstFact.factId === thenFact.factId) continue
        const thenMs = parseTimestampMs(readFactTimestampIso(thenFact, node.timestampField))
        if (thenMs === null) continue
        if (node.requireDistinctEncounters === true) {
          const thenEnc = resolveEncounterKey(thenFact, node.timestampField, options)
          if (firstEnc === thenEnc) continue
          if (thenMs < firstMs) continue
        } else if (thenMs <= firstMs) {
          continue
        }
        if (node.maxGapDays !== undefined && (thenMs - firstMs) > node.maxGapDays * MS_PER_DAY) {
          continue
        }
        return {
          matched: true,
          matchedFactIds: [firstFact.factId, thenFact.factId],
          missingReasons: [],
        }
      }
    }
    return {
      matched: false,
      matchedFactIds: [],
      missingReasons: [`sequence-not-satisfied:${node.timestampField}`],
    }
  }

  if (node.kind === 'allOf') {
    const matchedFactIds: string[] = []
    const missingReasons: string[] = []
    let allMatched = true
    for (const child of node.nodes) {
      const res = evaluatePackTrigger(child, ledger, options)
      if (!res.matched) {
        allMatched = false
        missingReasons.push(...res.missingReasons)
      } else {
        matchedFactIds.push(...res.matchedFactIds)
      }
    }
    return allMatched
      ? { matched: true, matchedFactIds: [...new Set(matchedFactIds)], missingReasons: [] }
      : { matched: false, matchedFactIds: [], missingReasons }
  }

  if (node.kind === 'anyOf') {
    const missingReasons: string[] = []
    for (const child of node.nodes) {
      const res = evaluatePackTrigger(child, ledger, options)
      if (res.matched) {
        return res
      }
      missingReasons.push(...res.missingReasons)
    }
    return { matched: false, matchedFactIds: [], missingReasons }
  }

  const inner = evaluatePackTrigger(node.node, ledger, options)
  return inner.matched
    ? { matched: false, matchedFactIds: [], missingReasons: ['negated-condition-matched'] }
    : { matched: true, matchedFactIds: [], missingReasons: [] }
}

export interface PackActivationEvaluation {
  readonly active: boolean
  readonly activationStatus: 'active' | 'inactive' | 'inapplicable'
  readonly activationReason:
    | 'trigger-matched'
    | 'not-triggered'
    | 'manual-enabled'
    | 'manual-disabled'
    | 'inapplicable-population'
    | 'pack-exited'
    | 'pack-draft'
    | 'pack-retired'
  readonly matchedTriggerIds: string[]
  readonly matchedInapplicableIds: string[]
  readonly matchedTriggers: PackMatchedCondition[]
  readonly matchedInapplicables: PackMatchedCondition[]
}

/** 命中的启用条件或不适用人群，附命中所依据的事实 ID。 */
export interface PackMatchedCondition {
  readonly descriptionZh: string
  readonly id: string
  readonly matchedFactIds: string[]
}

export interface PackExitEvaluation {
  readonly exited: boolean
  readonly matchedCriterionId: string | null
  readonly exitReasonZh: string | null
  readonly matchedFactIds: string[]
}

/** Evaluate pack exit criteria against the clinical fact ledger. */
export function evaluatePackExit(
  effectivePack: EffectiveDiseasePack,
  ledger: ClinicalFactLedger,
  options?: TriggerEvaluationOptions,
): PackExitEvaluation {
  for (const criterion of effectivePack.pack.exitCriteria ?? []) {
    const result = evaluatePackTrigger(criterion.condition, ledger, options)
    if (result.matched) {
      return {
        exited: true,
        exitReasonZh: criterion.descriptionZh,
        matchedCriterionId: criterion.id,
        matchedFactIds: result.matchedFactIds,
      }
    }
  }
  return {
    exited: false,
    exitReasonZh: null,
    matchedCriterionId: null,
    matchedFactIds: [],
  }
}

/** Determine whether an effective disease pack is active, inactive, or excluded for this ledger. */
export function evaluatePackActivation(
  effectivePack: EffectiveDiseasePack,
  ledger: ClinicalFactLedger,
  options?: TriggerEvaluationOptions & { manualOverride?: 'enabled' | 'disabled' | null },
): PackActivationEvaluation {
  const matchedInapplicables = effectivePack.pack.inapplicablePopulations.flatMap((pop): PackMatchedCondition[] => {
    const res = evaluatePackTrigger(pop.condition, ledger, options)
    return res.matched ? [{ descriptionZh: pop.descriptionZh, id: pop.id, matchedFactIds: res.matchedFactIds }] : []
  })
  const matchedTriggers = effectivePack.pack.triggers.flatMap((trigger): PackMatchedCondition[] => {
    const res = evaluatePackTrigger(trigger.condition, ledger, options)
    return res.matched ? [{ descriptionZh: trigger.descriptionZh ?? trigger.id, id: trigger.id, matchedFactIds: res.matchedFactIds }] : []
  })
  const matchedInapplicableIds = matchedInapplicables.map(item => item.id)
  const matchedTriggerIds = matchedTriggers.map(item => item.id)

  const packStatus = resolveEffectivePackStatus(effectivePack)

  if (packStatus === 'retired') {
    return {
      activationReason: 'pack-retired',
      activationStatus: 'inactive',
      active: false,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  if (options?.manualOverride === 'disabled') {
    return {
      activationReason: 'manual-disabled',
      activationStatus: 'inactive',
      active: false,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  if (matchedInapplicableIds.length > 0) {
    return {
      activationReason: 'inapplicable-population',
      activationStatus: 'inapplicable',
      active: false,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  if (options?.manualOverride === 'enabled') {
    return {
      activationReason: 'manual-enabled',
      activationStatus: 'active',
      active: true,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  if (packStatus === 'draft') {
    return {
      activationReason: 'pack-draft',
      activationStatus: 'inactive',
      active: false,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  if (matchedTriggerIds.length > 0) {
    return {
      activationReason: 'trigger-matched',
      activationStatus: 'active',
      active: true,
      matchedInapplicableIds,
      matchedInapplicables,
      matchedTriggerIds,
      matchedTriggers,
    }
  }

  return {
    activationReason: 'not-triggered',
    activationStatus: 'inactive',
    active: false,
    matchedInapplicableIds,
    matchedInapplicables,
    matchedTriggerIds,
    matchedTriggers,
  }
}

/** Evaluate ordered pathway stages for a pack and determine the highest active stageId. */
export function evaluatePackStages(
  effectivePack: EffectiveDiseasePack,
  ledger: ClinicalFactLedger,
  options?: TriggerEvaluationOptions,
): { currentStageId: string | null; stages: DiseasePackStageState[] } {
  const ordered = [...effectivePack.pack.stages].sort((a, b) => a.order - b.order)
  let currentStageId: string | null = null
  const stages: DiseasePackStageState[] = ordered.map(stage => {
    const res = evaluatePackTrigger(stage.entryCondition, ledger, options)
    if (res.matched) {
      currentStageId = stage.id
    }
    return {
      active: res.matched,
      id: stage.id,
      matchedFactIds: res.matchedFactIds,
      order: stage.order,
      orderSetIds: [...stage.orderSetIds],
      questionnaireItemCodes: [...stage.questionnaireItemCodes],
      taskIds: [...stage.taskIds],
      ...(stage.titleEn === undefined ? {} : { titleEn: stage.titleEn }),
      titleZh: stage.titleZh,
      topicIds: [...stage.topicIds],
    }
  })
  return { currentStageId, stages }
}

function effectiveMaxAgeDaysForItem(
  item: DiseasePackReadinessItem,
  effectiveValidityDaysByItemCode: Readonly<Record<string, number>>,
): number | null {
  const candidates = [item.itemCode, resolveCanonicalItemCode(item.itemCode), ...(item.alternateItemCodes ?? [])]
  let tightened: number | null = item.maxAgeDays ?? null
  for (const code of candidates) {
    const fromLayer = readOwnNumericRecord(effectiveValidityDaysByItemCode, code)
      ?? readOwnNumericRecord(effectiveValidityDaysByItemCode, resolveCanonicalItemCode(code))
    if (fromLayer !== undefined) {
      tightened = tightened === null ? fromLayer : Math.min(tightened, fromLayer)
    }
  }
  return tightened
}

function factWithinAge(
  fact: ClinicalFact,
  maxAgeDays: number | null,
  asOfMs: number | null,
): { valid: boolean; reason?: string } {
  if (maxAgeDays === null) return { valid: true }
  if (asOfMs === null) return { reason: 'invalid-as-of-timestamp', valid: false }
  const tsIso = fact.effectiveAt ?? fact.reportedAt ?? fact.ingestedAt
  const tsMs = parseTimestampMs(tsIso)
  if (tsMs === null || tsMs > asOfMs || (asOfMs - tsMs) > maxAgeDays * MS_PER_DAY) {
    return { reason: `expired-beyond-${maxAgeDays}d`, valid: false }
  }
  return { valid: true }
}

function evaluateReadinessItem(
  item: DiseasePackReadinessItem,
  ledger: ClinicalFactLedger,
  effectiveValidityDaysByItemCode: Readonly<Record<string, number>>,
  asOfMs: number | null,
  vocabulary: ConceptVocabulary | undefined,
  asOfDate: string | undefined,
): { satisfied: boolean; matchedFactIds: string[]; ineligibleReasons: string[] } {
  const codeSet = collectApprovedExactTargets(
    [item.itemCode, ...(item.alternateItemCodes ?? [])],
    vocabulary,
    asOfDate,
  )
  const matchingFacts = ledger.facts.filter(fact => {
    if (fact.provenance.recordType === 'ServiceRequest') return false
    if (item.category !== undefined && fact.category !== item.category) return false
    const factConceptCodes = collectEligibleConceptCodesForFact(fact.itemCode.code, vocabulary, asOfDate)
    return factConceptCodes.some(code => codeSet.has(code))
  })
  const maxAgeDays = effectiveMaxAgeDaysForItem(item, effectiveValidityDaysByItemCode)
  const eligibleIds: string[] = []
  const ineligibleReasons: string[] = []

  for (const fact of matchingFacts) {
    if (fact.presence === 'not-asked' || fact.presence === 'unknown') {
      ineligibleReasons.push(fact.presence)
      continue
    }
    if (!fact.eligibleForScoringAndRedLine) {
      ineligibleReasons.push(...(fact.ineligibleReasons.length > 0 ? fact.ineligibleReasons : ['not-eligible']))
      continue
    }
    const ageCheck = factWithinAge(fact, maxAgeDays, asOfMs)
    if (!ageCheck.valid) {
      ineligibleReasons.push(ageCheck.reason!)
      continue
    }
    eligibleIds.push(fact.factId)
  }

  if (eligibleIds.length > 0) {
    return { ineligibleReasons: [], matchedFactIds: eligibleIds, satisfied: true }
  }
  return {
    ineligibleReasons: ineligibleReasons.length > 0 ? [...new Set(ineligibleReasons)] : ['missing'],
    matchedFactIds: [],
    satisfied: false,
  }
}

/** Evaluate 3-tier task readiness (critical vs secondary items; ineligible/unverified facts count as missing). */
export function evaluateTaskReadiness(
  effectivePack: EffectiveDiseasePack,
  taskId: string,
  ledger: ClinicalFactLedger,
  options?: { asOf?: string; vocabulary?: ConceptVocabulary },
): DiseasePackTaskReadinessResult {
  const declaration = effectivePack.pack.readinessTasks.find(task => task.taskId === taskId)
  if (declaration === undefined) {
    throw new DiseasePackValidationError(
      'TASK_NOT_FOUND_IN_PACK',
      `Task ${taskId} is not declared in disease pack ${effectivePack.pack.manifest.id}`,
    )
  }

  const effectiveAsOf = options?.asOf ?? ledger.trace.evaluatedAsOf
  const asOfMs = parseTimestampMs(effectiveAsOf)
  const asOfDate = toShanghaiCalendarDate(effectiveAsOf)
  const matchedFactIds: string[] = []
  const missingCriticalItems: DiseasePackTaskReadinessResult['missingCriticalItems'] = []
  const missingSecondaryItems: DiseasePackTaskReadinessResult['missingSecondaryItems'] = []

  for (const item of declaration.criticalItems) {
    const res = evaluateReadinessItem(
      item,
      ledger,
      effectivePack.effectiveValidityDaysByItemCode,
      asOfMs,
      options?.vocabulary,
      asOfDate,
    )
    if (res.satisfied) {
      matchedFactIds.push(...res.matchedFactIds)
    } else {
      missingCriticalItems.push({
        ineligibleReasons: res.ineligibleReasons,
        itemCode: item.itemCode,
        labelZh: item.labelZh,
        tier: 'critical',
      })
    }
  }

  for (const item of declaration.secondaryItems) {
    const res = evaluateReadinessItem(
      item,
      ledger,
      effectivePack.effectiveValidityDaysByItemCode,
      asOfMs,
      options?.vocabulary,
      asOfDate,
    )
    if (res.satisfied) {
      matchedFactIds.push(...res.matchedFactIds)
    } else {
      missingSecondaryItems.push({
        ineligibleReasons: res.ineligibleReasons,
        itemCode: item.itemCode,
        labelZh: item.labelZh,
        tier: 'secondary',
      })
    }
  }

  const status: DiseasePackTaskReadinessResult['status'] =
    missingCriticalItems.length > 0
      ? 'missing-critical'
      : missingSecondaryItems.length > 0
        ? 'missing-secondary'
        : 'ready'

  const annotations = status === 'missing-secondary'
    ? missingSecondaryItems.map(item => `缺${item.labelZh}`)
    : []

  return {
    annotations,
    canProceed: status !== 'missing-critical',
    matchedFactIds: [...new Set(matchedFactIds)],
    missingCriticalItems,
    missingSecondaryItems,
    packId: effectivePack.pack.manifest.id,
    status,
    taskId: declaration.taskId,
    titleZh: declaration.titleZh,
  }
}

/** Return all explicitly declared item codes (critical, secondary, alternates, relevantItemCodes) for a task. */
export function collectDeclaredTaskItemCodes(
  effectivePack: EffectiveDiseasePack,
  taskId: string,
): string[] {
  const declaration = effectivePack.pack.readinessTasks.find(task => task.taskId === taskId)
  if (declaration === undefined) {
    throw new DiseasePackValidationError(
      'TASK_NOT_FOUND_IN_PACK',
      `Task ${taskId} is not declared in disease pack ${effectivePack.pack.manifest.id}`,
    )
  }
  const declared = new Set<string>()
  const addCode = (code: string) => {
    declared.add(code)
    declared.add(resolveCanonicalItemCode(code))
  }
  for (const item of [...declaration.criticalItems, ...declaration.secondaryItems]) {
    addCode(item.itemCode)
    for (const alt of item.alternateItemCodes ?? []) addCode(alt)
  }
  for (const code of declaration.relevantItemCodes ?? []) addCode(code)
  return [...declared].sort((a, b) => a.localeCompare(b))
}

/**
 * Narrow ClinicalFactLedger to ONLY the facts required by a specific task,
 * recalculating summary counts over the scoped subset.
 */
export function filterLedgerForTaskView(
  effectivePack: EffectiveDiseasePack,
  taskId: string,
  ledger: ClinicalFactLedger,
): ClinicalFactLedger {
  const declaration = effectivePack.pack.readinessTasks.find(task => task.taskId === taskId)
  if (declaration === undefined) {
    throw new DiseasePackValidationError(
      'TASK_NOT_FOUND_IN_PACK',
      `Task ${taskId} is not declared in disease pack ${effectivePack.pack.manifest.id}`,
    )
  }

  const allowedCodes = new Set(collectDeclaredTaskItemCodes(effectivePack, taskId))
  const explicitCategoriesWithItems = new Set<ClinicalFact['category']>()
  for (const item of [...declaration.criticalItems, ...declaration.secondaryItems]) {
    if (item.category !== undefined) {
      explicitCategoriesWithItems.add(item.category)
    }
  }
  const allowedWholeCategories = new Set(
    (declaration.relevantCategories ?? []).filter(cat => !explicitCategoriesWithItems.has(cat)),
  )

  const scopedFacts = ledger.facts.filter(fact => (
    allowedCodes.has(fact.itemCode.code)
    || allowedCodes.has(resolveCanonicalItemCode(fact.itemCode.code))
    || allowedWholeCategories.has(fact.category)
  ))

  return {
    ...ledger,
    facts: scopedFacts,
    summary: {
      conflictCount: scopedFacts.filter(f => f.qualityFlags.includes('conflict')).length,
      eligibleCount: scopedFacts.filter(f => f.eligibleForScoringAndRedLine).length,
      expiredCount: scopedFacts.filter(f => f.isExpiredAtAsOf).length,
      externalUnverifiedCount: scopedFacts.filter(f => f.qualityFlags.includes('external-unverified')).length,
      notAskedCount: scopedFacts.filter(f => f.presence === 'not-asked').length,
      unknownCount: scopedFacts.filter(f => f.presence === 'unknown').length,
      supersededCount: scopedFacts.filter(f => f.relation.supersededByFactId !== null).length,
      suspiciousCount: scopedFacts.filter(f => f.qualityFlags.includes('suspicious')).length,
      totalFacts: scopedFacts.length,
      verifiedExternalCount: scopedFacts.filter(f => f.institutionScope === 'external' && f.clinicianVerification.verified).length,
    },
  }
}

/** Pure declarative point-scale evaluator backed by pack data and TriggerNodes. */
export function evaluatePackPointScale(
  scale: NonNullable<DiseasePack['pointScales']>[number],
  ledger: ClinicalFactLedger,
  options?: TriggerEvaluationOptions,
): {
  id: string
  score: number
  bandLabelZh: string | null
  matchedCriteriaIds: string[]
  guidelineCitation: NonNullable<DiseasePack['pointScales']>[number]['guidelineCitation']
} {
  let score = 0
  const matchedCriteriaIds: string[] = []
  for (const criterion of scale.criteria) {
    if (evaluatePackTrigger(criterion.condition, ledger, options).matched) {
      score += criterion.points
      matchedCriteriaIds.push(criterion.id)
    }
  }
  const band = scale.riskBands.find(item => (
    score >= item.minScore && (item.maxScore === null || score <= item.maxScore)
  ))
  return {
    bandLabelZh: band?.labelZh ?? null,
    guidelineCitation: scale.guidelineCitation,
    id: scale.id,
    matchedCriteriaIds,
    score,
  }
}

/** Deduplicate bedside questionnaire items across active disease packs by item code, recording all contributing packIds. */
export function deduplicateQuestionnaireItems(
  activePacks: readonly EffectiveDiseasePack[],
): DeduplicatedQuestionnaireItem[] {
  const byCode = new Map<string, DeduplicatedQuestionnaireItem>()
  const sortedPacks = [...activePacks].sort((a, b) => a.pack.manifest.id.localeCompare(b.pack.manifest.id))

  for (const effective of sortedPacks) {
    const packId = effective.pack.manifest.id
    for (const item of effective.pack.questionnaireItems ?? []) {
      const code = item.code.trim()
      const existing = byCode.get(code)
      if (existing === undefined) {
        byCode.set(code, {
          ...item,
          code,
          ...(item.options === undefined ? {} : { options: [...item.options] }),
          packIds: [packId],
        })
      } else {
        const packIds = existing.packIds.includes(packId)
          ? existing.packIds
          : [...existing.packIds, packId]
        const mergedOptions = existing.options !== undefined || item.options !== undefined
          ? [...new Set([...(existing.options ?? []), ...(item.options ?? [])])]
          : undefined
        byCode.set(code, {
          ...existing,
          ...(mergedOptions === undefined ? {} : { options: mergedOptions }),
          packIds,
        })
      }
    }
  }

  return [...byCode.values()]
}

/** Compute longitudinal LDL-C comparison (earliest eligible baseline vs latest follow-up measurement in mmol/L). */
export function evaluateLongitudinalLdlComparison(
  ledger: ClinicalFactLedger,
  targetLdlMmolL = 1.4,
): FollowUpLdlSummary | null {
  const ldlFacts: Array<{ factId: string; measuredAt: string; measuredMs: number; valueMmolL: number }> = []
  for (const fact of ledger.facts) {
    if (!fact.eligibleForScoringAndRedLine || fact.presence !== 'present') continue
    if (fact.category !== 'laboratory') continue
    if (resolveCanonicalItemCode(fact.itemCode.code) !== '13457-7') continue
    const rawVal = fact.value.normalizedValue
    if (typeof rawVal !== 'object' || rawVal === null || !('value' in rawVal) || typeof rawVal.value !== 'number') continue
    const unitLower = rawVal.unit.trim().toLowerCase()
    const mmol = unitLower === 'mg/dl' ? rawVal.value / 38.67 : rawVal.value
    if (!Number.isFinite(mmol) || mmol <= 0) continue
    const measuredAt = fact.effectiveAt ?? fact.reportedAt ?? fact.ingestedAt
    const measuredMs = parseTimestampMs(measuredAt) ?? 0
    ldlFacts.push({
      factId: fact.factId,
      measuredAt,
      measuredMs,
      valueMmolL: Math.round(mmol * 100) / 100,
    })
  }

  if (ldlFacts.length < 2) return null
  ldlFacts.sort((a, b) => (a.measuredMs !== b.measuredMs ? a.measuredMs - b.measuredMs : a.factId.localeCompare(b.factId)))

  const baseline = ldlFacts[0]!
  const latest = ldlFacts[ldlFacts.length - 1]!
  const deltaMmolL = Math.round((latest.valueMmolL - baseline.valueMmolL) * 100) / 100
  const atGoal = latest.valueMmolL < targetLdlMmolL
  const changeDesc = deltaMmolL <= 0
    ? `下降 ${Math.abs(deltaMmolL)} mmol/L`
    : `上升 ${deltaMmolL} mmol/L`
  const goalDesc = atGoal ? `已达标 (< ${targetLdlMmolL} mmol/L)` : `未达标 (目标 < ${targetLdlMmolL} mmol/L)`

  return {
    atGoal,
    baselineFactId: baseline.factId,
    baselineLdlMmolL: baseline.valueMmolL,
    baselineMeasuredAt: baseline.measuredAt,
    comparisonTextZh: `LDL-C ${baseline.valueMmolL} -> ${latest.valueMmolL} mmol/L（${changeDesc}，${goalDesc}）`,
    deltaMmolL,
    latestFactId: latest.factId,
    latestLdlMmolL: latest.valueMmolL,
    latestMeasuredAt: latest.measuredAt,
    targetLdlMmolL,
  }
}
