import { createHash } from 'node:crypto'
import type { StagedDraftFieldDiff } from '@clinmesh/contracts/clinical-trajectory'

const COT_KEYS = new Set([
  'thinking',
  'reasoning',
  'reasoningcontent',
  'reasoningtext',
  'chainofthought',
  'cot',
  'thought',
  'thoughts',
  'internalmonologue',
  'scratchpad',
  'redactedthinking',
  'thinkingsignature',
  'reasoningdetails',
  'reasoningsummary',
])

const COT_BLOCK_TYPES = new Set([
  'think',
  'thinking',
  'reasoning',
  'redacted_thinking',
  'redacted-thinking',
  'thought',
  'thoughts',
  'chain_of_thought',
  'chain-of-thought',
  'internal_monologue',
  'internal-monologue',
  'scratchpad',
])

const CASE_TRUTH_AND_PRIVATE_KEYS = new Set([
  'casetruth',
  'hiddenfact',
  'hiddenfacts',
  'scenariohiddenfact',
  'syntheticcasetruth',
  'groundtruth',
  'unrevealedfact',
  'unrevealedfacts',
  'secrettruth',
  'imagingbinding',
  'imagingcasebinding',
  'pathologybinding',
  'pathologycasebinding',
  'pixeldata',
  'rawpixels',
  'dicombytes',
  'imagebase64',
  'filebase64',
  'wsibytes',
])

const CREDENTIAL_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'apikey',
  'secret',
  'clientsecret',
  'password',
  'passwd',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'authtoken',
  'privatekey',
  'bearer',
  'xapikey',
  'xclinmeshllmapikey',
  'xclinmeshvoiceapikey',
  'xdashscopeapikey',
])

const INLINE_COT_TAG_RE = /<(?:think|thinking|reasoning|thought|chain_of_thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|reasoning|thought|chain_of_thought)>/gi
const UNCLOSED_COT_TAG_RE = /<(?:think|thinking|reasoning|thought|chain_of_thought)\b[^>]*>[\s\S]*$/gi

const JSON_CREDENTIAL_KEY_PATTERN =
  '(?:(?:[A-Za-z0-9_.-]+_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret)|authorization|proxy-authorization|cookie|set-cookie|token|bearer)'

const JSON_QUOTED_CREDENTIAL_RE = new RegExp(
  `"(${JSON_CREDENTIAL_KEY_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`,
  'gi',
)

const HEADER_CREDENTIAL_RE =
  /\b((?:set-)?cookie|(?:proxy-)?authorization|x-(?:clinmesh-(?:llm|voice)-api-key|dashscope-api-key|api-key|auth-token|access-token|session-token))[ \t]*:[ \t]*[^\r\n]+/gi

const STANDALONE_AUTH_SCHEME_RE = /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._+/=-]{6,}/gi
const JWT_RE = /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g
const SK_PK_KEY_RE = /(?<![A-Za-z0-9])(?:sk|pk)-[A-Za-z0-9._-]{6,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/g
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g
const GITHUB_TOKEN_RE = /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])/g
const AWS_KEY_RE = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g
const KEY_VALUE_CREDENTIAL_RE =
  /(?<![A-Za-z0-9_])((?:better-auth\.)?(?:(?:[A-Za-z0-9_.-]+_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret)|(?:bailian|dashscope)[_-]?token))[ \t]*([=:])[ \t]*(?!\[REDACTED\b)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,)}\]'"<>]+)/gi

const CN_NATIONAL_ID_RE = /(?<![0-9])\d{17}[\dXx](?![0-9])/g
const CN_MOBILE_PHONE_RE = /(?<![0-9])1[3-9]\d{9}(?![0-9])/g
const EMAIL_PII_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const MRN_TOKEN_RE = /\bMRN[-_:]?[A-Za-z0-9]{3,}\b/gi

export interface RedactionStats {
  strippedCoTFieldCount: number
  strippedCaseTruthCount: number
  redactedSecretCount: number
}

export interface ScrubResult<T> {
  readonly value: T
  readonly stats: RedactionStats
}

export interface StagedDraftDiffSummary {
  readonly fieldDiffs: StagedDraftFieldDiff[]
  readonly totalProposedFields: number
  readonly changedFieldCount: number
  readonly editDiffRatio: number
}

export interface DirectIdentifierCorpus {
  readonly names: readonly string[]
  readonly identifiers: readonly string[]
  readonly birthDates: readonly string[]
  readonly contacts: readonly string[]
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replaceAll(/[^a-z0-9]/g, '')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function scrubStringInternal(
  raw: string,
  stats: RedactionStats,
  stripCoT: boolean,
): string {
  let text = raw
  if (stripCoT) {
    const withoutClosedTags = text.replaceAll(INLINE_COT_TAG_RE, () => {
      stats.strippedCoTFieldCount += 1
      return ''
    })
    if (withoutClosedTags !== text) {
      text = withoutClosedTags.trim()
    }
    const withoutUnclosedTags = text.replaceAll(UNCLOSED_COT_TAG_RE, () => {
      stats.strippedCoTFieldCount += 1
      return ''
    })
    if (withoutUnclosedTags !== text) {
      text = withoutUnclosedTags.trim()
    }
  }

  text = text.replaceAll(JSON_QUOTED_CREDENTIAL_RE, (_match, key: string) => {
    stats.redactedSecretCount += 1
    return `"${key}": "[REDACTED]"`
  })
  text = text.replaceAll(HEADER_CREDENTIAL_RE, (_match, key: string) => {
    stats.redactedSecretCount += 1
    return `${key}: [REDACTED]`
  })
  text = text.replaceAll(STANDALONE_AUTH_SCHEME_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(JWT_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_JWT]'
  })
  text = text.replaceAll(SK_PK_KEY_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(GOOGLE_API_KEY_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(GITHUB_TOKEN_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(AWS_KEY_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(SLACK_TOKEN_RE, () => {
    stats.redactedSecretCount += 1
    return '[REDACTED_CREDENTIAL]'
  })
  text = text.replaceAll(KEY_VALUE_CREDENTIAL_RE, (_match, key: string, sep: string) => {
    stats.redactedSecretCount += 1
    return `${key}${sep === ':' ? ': ' : '='}[REDACTED]`
  })

  return text
}

function scrubRecordInternal(
  input: Readonly<Record<string, unknown>>,
  stats: RedactionStats,
  stripCoT: boolean,
): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  for (const [key, rawValue] of Object.entries(input)) {
    if (rawValue === undefined) continue
    const norm = normalizeKey(key)
    if (stripCoT && COT_KEYS.has(norm)) {
      stats.strippedCoTFieldCount += 1
      continue
    }
    if (CASE_TRUTH_AND_PRIVATE_KEYS.has(norm)) {
      stats.strippedCaseTruthCount += 1
      continue
    }
    if (CREDENTIAL_KEYS.has(norm)) {
      stats.redactedSecretCount += 1
      continue
    }
    output[key] = scrubRecursive(rawValue, stats, stripCoT)
  }
  return output
}

function scrubRecursive(
  input: unknown,
  stats: RedactionStats,
  stripCoT: boolean,
): unknown {
  if (typeof input === 'string') {
    return scrubStringInternal(input, stats, stripCoT)
  }
  if (
    input === null
    || input === undefined
    || typeof input === 'number'
    || typeof input === 'boolean'
  ) {
    return input
  }
  if (Array.isArray(input)) {
    const result: unknown[] = []
    for (const item of input) {
      if (isPlainObject(item) && typeof item.type === 'string') {
        const lowerType = item.type.trim().toLowerCase()
        const normType = normalizeKey(lowerType)
        if (stripCoT && (COT_BLOCK_TYPES.has(lowerType) || COT_KEYS.has(normType))) {
          stats.strippedCoTFieldCount += 1
          continue
        }
        if (CASE_TRUTH_AND_PRIVATE_KEYS.has(normType)) {
          stats.strippedCaseTruthCount += 1
          continue
        }
      }
      result.push(scrubRecursive(item, stats, stripCoT))
    }
    return result
  }
  if (isPlainObject(input)) {
    return scrubRecordInternal(input, stats, stripCoT)
  }
  return String(input)
}

export function createEmptyRedactionStats(): RedactionStats {
  return {
    strippedCoTFieldCount: 0,
    strippedCaseTruthCount: 0,
    redactedSecretCount: 0,
  }
}

export function mergeRedactionStats(
  target: RedactionStats,
  delta: Readonly<RedactionStats>,
): void {
  target.strippedCoTFieldCount += delta.strippedCoTFieldCount
  target.strippedCaseTruthCount += delta.strippedCaseTruthCount
  target.redactedSecretCount += delta.redactedSecretCount
}

/**
 * Recursively strips private CoT/thinking fields, Case Truth / Hidden Fact / private media bindings,
 * and credentials/tokens from any exported clinical payload. Returns `unknown` so callers validate
 * with Zod schemas at the boundary without type assertions.
 */
export function scrubClinicalPayload(
  input: unknown,
  options: { readonly stripCoT?: boolean } = {},
): ScrubResult<unknown> {
  const stats = createEmptyRedactionStats()
  const value = scrubRecursive(input, stats, options.stripCoT ?? true)
  return { value, stats }
}

/**
 * Type-safe record variant of `scrubClinicalPayload` that preserves the top-level plain-object
 * structure without type assertions.
 */
export function scrubClinicalRecord(
  input: Readonly<Record<string, unknown>>,
  options: { readonly stripCoT?: boolean } = {},
): ScrubResult<Record<string, unknown>> {
  const stats = createEmptyRedactionStats()
  const value = scrubRecordInternal(input, stats, options.stripCoT ?? true)
  return { value, stats }
}

/**
 * Type-safe string variant of `scrubClinicalPayload`.
 */
export function scrubClinicalString(
  input: string,
  options: { readonly stripCoT?: boolean } = {},
): ScrubResult<string> {
  const stats = createEmptyRedactionStats()
  const value = scrubStringInternal(input, stats, options.stripCoT ?? true)
  return { value, stats }
}

export function createEmptyDirectIdentifierCorpus(): DirectIdentifierCorpus {
  return {
    names: [],
    identifiers: [],
    birthDates: [],
    contacts: [],
  }
}

export function mergeDirectIdentifierCorpora(
  corpora: readonly DirectIdentifierCorpus[],
): DirectIdentifierCorpus {
  const names = new Set<string>()
  const identifiers = new Set<string>()
  const birthDates = new Set<string>()
  const contacts = new Set<string>()

  for (const corpus of corpora) {
    for (const v of corpus.names) if (v.length >= 2) names.add(v)
    for (const v of corpus.identifiers) if (v.length >= 3) identifiers.add(v)
    for (const v of corpus.birthDates) if (v.length >= 8) birthDates.add(v)
    for (const v of corpus.contacts) if (v.length >= 4) contacts.add(v)
  }

  const byLengthDesc = (a: string, b: string) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0)
  return {
    names: [...names].toSorted(byLengthDesc),
    identifiers: [...identifiers].toSorted(byLengthDesc),
    birthDates: [...birthDates].toSorted(byLengthDesc),
    contacts: [...contacts].toSorted(byLengthDesc),
  }
}

export function truncateBirthDateToYear(birthDate: string | undefined): string | undefined {
  if (birthDate === undefined) return undefined
  const match = /^(\d{4})/.exec(birthDate.trim())
  return match?.[1]
}

export function pseudonymizeDirectIdentifier(
  rawValue: string,
  system: string | undefined,
  salt: string,
): string {
  const digest = createHash('sha256')
    .update(`${salt}:${system ?? 'id'}:${rawValue}`, 'utf8')
    .digest('hex')
    .slice(0, 16)
  return `PSEUDO-${digest}`
}

export function extractDirectIdentifiersFromFhirPatient(
  content: Readonly<Record<string, unknown>>,
): DirectIdentifierCorpus {
  const names: string[] = []
  const identifiers: string[] = []
  const birthDates: string[] = []
  const contacts: string[] = []

  if (Array.isArray(content.name)) {
    for (const rawName of content.name) {
      if (!isPlainObject(rawName)) continue
      const text = nonEmptyString(rawName.text)
      if (text !== undefined) names.push(text)
      const family = nonEmptyString(rawName.family)
      const given = Array.isArray(rawName.given)
        ? rawName.given.filter((g): g is string => typeof g === 'string' && g.trim().length > 0).map(g => g.trim())
        : []
      if (family !== undefined && given.length > 0) {
        names.push(`${family}${given.join('')}`)
        names.push(`${family} ${given.join(' ')}`)
      }
      if (family !== undefined && family.length >= 2) names.push(family)
      for (const part of given) {
        if (part.length >= 2) names.push(part)
      }
    }
  }

  if (Array.isArray(content.identifier)) {
    for (const rawId of content.identifier) {
      if (!isPlainObject(rawId)) continue
      const value = nonEmptyString(rawId.value)
      if (value !== undefined) identifiers.push(value)
    }
  }

  const birthDate = nonEmptyString(content.birthDate)
  if (birthDate !== undefined && birthDate.length >= 8) {
    birthDates.push(birthDate)
  }

  if (Array.isArray(content.telecom)) {
    for (const rawTelecom of content.telecom) {
      if (!isPlainObject(rawTelecom)) continue
      const value = nonEmptyString(rawTelecom.value)
      if (value !== undefined) contacts.push(value)
    }
  }

  if (Array.isArray(content.address)) {
    for (const rawAddr of content.address) {
      if (!isPlainObject(rawAddr)) continue
      const text = nonEmptyString(rawAddr.text)
      if (text !== undefined) contacts.push(text)
      if (Array.isArray(rawAddr.line)) {
        for (const line of rawAddr.line) {
          const lineStr = nonEmptyString(line)
          if (lineStr !== undefined) contacts.push(lineStr)
        }
      }
    }
  }

  return mergeDirectIdentifierCorpora([{ names, identifiers, birthDates, contacts }])
}

export function deidentifyFhirPatientResource(
  content: Readonly<Record<string, unknown>>,
  salt: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(content)) {
    if (key === 'telecom' || key === 'address' || key === 'contact' || key === 'photo') {
      continue
    }
    if (key === 'name') {
      result.name = [{ text: 'De-identified Patient' }]
      continue
    }
    if (key === 'birthDate') {
      const year = truncateBirthDateToYear(nonEmptyString(value))
      if (year !== undefined) result.birthDate = year
      continue
    }
    if (key === 'identifier' && Array.isArray(value)) {
      const nextIdentifiers: Record<string, unknown>[] = []
      for (const rawId of value) {
        if (!isPlainObject(rawId)) continue
        const rawVal = nonEmptyString(rawId.value)
        if (rawVal === undefined) continue
        const system = nonEmptyString(rawId.system)
        const use = nonEmptyString(rawId.use)
        nextIdentifiers.push({
          ...(system !== undefined ? { system } : {}),
          value: pseudonymizeDirectIdentifier(rawVal, system, salt),
          ...(use !== undefined ? { use } : {}),
        })
      }
      result.identifier = nextIdentifiers
      continue
    }
    result[key] = value
  }
  if (!('name' in result)) {
    result.name = [{ text: 'De-identified Patient' }]
  }
  return result
}

export function deidentifyText(raw: string, corpus: DirectIdentifierCorpus): string {
  let text = raw
  for (const name of corpus.names) {
    if (name.length >= 2 && text.includes(name)) {
      text = text.replaceAll(name, '[DEIDENTIFIED_NAME]')
    }
  }
  for (const identifier of corpus.identifiers) {
    if (identifier.length >= 3 && text.includes(identifier)) {
      text = text.replaceAll(identifier, '[DEIDENTIFIED_ID]')
    }
  }
  for (const contact of corpus.contacts) {
    if (contact.length >= 4 && text.includes(contact)) {
      text = text.replaceAll(contact, '[DEIDENTIFIED_CONTACT]')
    }
  }
  for (const birthDate of corpus.birthDates) {
    if (birthDate.length >= 8 && text.includes(birthDate)) {
      text = text.replaceAll(birthDate, truncateBirthDateToYear(birthDate) ?? '[DEIDENTIFIED_DOB]')
    }
  }
  text = text.replaceAll(CN_NATIONAL_ID_RE, '[DEIDENTIFIED_ID]')
  text = text.replaceAll(CN_MOBILE_PHONE_RE, '[DEIDENTIFIED_PHONE]')
  text = text.replaceAll(EMAIL_PII_RE, '[DEIDENTIFIED_EMAIL]')
  text = text.replaceAll(MRN_TOKEN_RE, '[DEIDENTIFIED_ID]')
  return text
}

export function deidentifyClinicalValue(value: unknown, corpus: DirectIdentifierCorpus): unknown {
  if (typeof value === 'string') {
    return deidentifyText(value, corpus)
  }
  if (Array.isArray(value)) {
    return value.map(item => deidentifyClinicalValue(item, corpus))
  }
  if (isPlainObject(value)) {
    return deidentifyClinicalRecord(value, corpus)
  }
  return value
}

export function deidentifyClinicalRecord(
  record: Readonly<Record<string, unknown>>,
  corpus: DirectIdentifierCorpus,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue
    result[key] = deidentifyClinicalValue(value, corpus)
  }
  return result
}

/**
 * Produces a locale-independent, key-sorted, undefined-stripped canonical form
 * suitable for deterministic content hashing.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item))
  }
  if (isPlainObject(value)) {
    const sortedKeys = Object.keys(value).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const result: Record<string, unknown> = {}
    for (const key of sortedKeys) {
      const entry = value[key]
      if (entry === undefined) continue
      result[key] = canonicalizeValue(entry)
    }
    return result
  }
  return value
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(value), 'utf8')
    .digest('hex')
}

export function calculateStagedDraftDiffMetrics(
  agentProposed: Readonly<Record<string, unknown>>,
  fieldDiffs: readonly StagedDraftFieldDiff[],
): {
  readonly totalProposedFields: number
  readonly changedFieldCount: number
  readonly editDiffRatio: number
} {
  const totalProposedFields = Object.keys(agentProposed).length
  const changedFieldCount = fieldDiffs.length
  const editDiffRatio = totalProposedFields === 0
    ? 0
    : Math.min(1, Number((changedFieldCount / totalProposedFields).toFixed(4)))
  return {
    totalProposedFields,
    changedFieldCount,
    editDiffRatio,
  }
}

export function computeStagedDraftFieldDiffs(
  agentProposed: Readonly<Record<string, unknown>>,
  humanEdited: Readonly<Record<string, unknown>>,
  finalCommitted?: Readonly<Record<string, unknown>>,
): StagedDraftDiffSummary {
  const keys = new Set<string>([
    ...Object.keys(agentProposed),
    ...Object.keys(humanEdited),
    ...(finalCommitted ? Object.keys(finalCommitted) : []),
  ])
  const sortedKeys = [...keys].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const diffs: StagedDraftFieldDiff[] = []

  for (const field of sortedKeys) {
    const proposedVal = agentProposed[field]
    const editedVal = humanEdited[field]
    const committedVal = finalCommitted?.[field]

    const proposedNorm = canonicalJsonStringify(proposedVal ?? null)
    const editedNorm = canonicalJsonStringify(editedVal ?? null)
    const committedNorm = finalCommitted !== undefined
      ? canonicalJsonStringify(committedVal ?? null)
      : undefined

    if (proposedNorm !== editedNorm || (committedNorm !== undefined && proposedNorm !== committedNorm)) {
      diffs.push({
        field,
        agentProposed: proposedVal ?? null,
        humanEdited: editedVal ?? null,
        ...(finalCommitted !== undefined ? { finalCommitted: committedVal ?? null } : {}),
      })
    }
  }

  return {
    fieldDiffs: diffs,
    ...calculateStagedDraftDiffMetrics(agentProposed, diffs),
  }
}

export function sanitizeAssetIdSegment(raw: string, fallback: string, maxLength = 120): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/\.{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}
