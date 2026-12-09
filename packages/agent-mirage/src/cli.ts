import { createHash } from 'node:crypto'
import {
  isHardBlacklistedHisOperation,
  requiresClinicianConfirmation,
} from '@clinmesh/contracts/agent-capabilities'
import {
  hisOperationCatalog,
  hisOperationRiskSchema,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'
import {
  Argument,
  CLI,
  CLIHandler,
  CommandSpec,
  IOResult,
  type CommandFnResult,
  type Context,
} from '@struktoai/mirage-core'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import { FlagView } from '@struktoai/mirage-node'
import { z } from 'zod'

const TEXT_ENCODER = new TextEncoder()

/**
 * Structurally compatible with `apps/server`'s `OperationClient` (`app.fetch`).
 */
export interface MirageOperationClient {
  dispatch(request: Request): Promise<Response>
}

export interface MirageAuthContext {
  readonly origin: string
  readonly actorId: string
  readonly practitionerRoleId?: string | undefined
  readonly roleCode: string
  readonly workspaceId: string
  readonly epoch: string
  readonly sessionId?: string | undefined
  readonly cookie?: string | undefined
  readonly authorization?: string | undefined
}

export interface HighRiskWriteApprovalRequest {
  readonly operation: HisOperationDefinition
  readonly actor: MirageAuthContext
  readonly params: Readonly<Record<string, unknown>>
  readonly query: Readonly<Record<string, unknown>>
  readonly body: Readonly<Record<string, unknown>>
  readonly approvedFlagPassed: boolean
}

export type HighRiskWriteApprovalResult =
  | { readonly approved: true; readonly approvalId?: string | undefined }
  | {
      readonly approved: false
      readonly code?: 'APPROVAL_REQUIRED' | 'APPROVAL_DENIED' | undefined
      readonly reason: string
    }

export interface MirageOperationAttemptEvent {
  readonly operationId: string
  readonly risk: HisOperationDefinition['risk'] | 'unknown'
  readonly outcome: 'executed' | 'approval-blocked' | 'read-only-blocked' | 'blacklisted' | 'invalid-input' | 'http-error'
  readonly status?: number | undefined
  readonly idempotencyKey?: string | undefined
  readonly approvalId?: string | undefined
}

export interface CreateClinMeshVirtualCliOptions {
  readonly operationClient: MirageOperationClient
  readonly auth: MirageAuthContext
  readonly allowOpsRun?: boolean | undefined
  readonly approveHighRiskWrite?: (
    request: HighRiskWriteApprovalRequest,
  ) => Promise<HighRiskWriteApprovalResult> | HighRiskWriteApprovalResult
  readonly catalog?: readonly HisOperationDefinition[]
  readonly onOperationAttempt?: (event: MirageOperationAttemptEvent) => void
}

const jsonPlainObjectSchema = z.record(z.string(), z.unknown())
const idempotencyKeySchema = z
  .string()
  .min(8, 'Idempotency key must be at least 8 characters')
  .max(128, 'Idempotency key must be at most 128 characters')
  .refine(
    value => !/[\r\n\0]/.test(value),
    'Idempotency key must not contain control characters',
  )

const FORBIDDEN_ENCODED_PATH_SEQUENCES = /%(?:2f|2e|5c|00)/i

function jsonStdout(payload: unknown): CommandFnResult {
  const bytes = TEXT_ENCODER.encode(`${JSON.stringify(payload, null, 2)}\n`)
  return [bytes, new IOResult({ exitCode: 0 })]
}

function jsonErrorResult(
  code: string,
  message: string,
  extra: Readonly<Record<string, unknown>> = {},
): CommandFnResult {
  const stderr = TEXT_ENCODER.encode(
    `${JSON.stringify({ error: { code, message, ...extra } })}\n`,
  )
  return [null, new IOResult({ stderr, exitCode: 1 })]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonObjectFlag(
  flagName: string,
  raw: string | undefined,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  if (raw === undefined) {
    return { ok: true, value: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: `Flag "${flagName}" must be valid JSON` }
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, error: `Flag "${flagName}" must be a JSON object` }
  }
  const checked = jsonPlainObjectSchema.safeParse(parsed)
  if (!checked.success) {
    return { ok: false, error: `Flag "${flagName}" must be a JSON object` }
  }
  return { ok: true, value: checked.data }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
  return `{${entries.join(',')}}`
}

/**
 * Computes a deterministic SHA-256 digest over an operation's exact target ID,
 * path parameters, query parameters, and request body using code-unit-sorted
 * canonical JSON so CLI and server high-risk approval checks agree byte-for-byte.
 */
export function computeMirageOperationPayloadDigest(input: {
  readonly operationId: string
  readonly params?: Readonly<Record<string, unknown>> | undefined
  readonly query?: Readonly<Record<string, unknown>> | undefined
  readonly body?: Readonly<Record<string, unknown>> | undefined
}): string {
  const material = canonicalJson({
    operationId: input.operationId,
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body ?? {},
  })
  return createHash('sha256').update(material).digest('hex')
}

export function deriveMirageIdempotencyKey(input: {
  readonly auth: MirageAuthContext
  readonly operationId: string
  readonly params: Readonly<Record<string, unknown>>
  readonly query: Readonly<Record<string, unknown>>
  readonly body: Readonly<Record<string, unknown>>
}): string {
  const material = canonicalJson({
    actorId: input.auth.actorId,
    roleCode: input.auth.roleCode,
    workspaceId: input.auth.workspaceId,
    epoch: input.auth.epoch,
    sessionId: input.auth.sessionId ?? '',
    operationId: input.operationId,
    params: input.params,
    query: input.query,
    body: input.body,
  })
  const digest = createHash('sha256').update(material).digest('hex').slice(0, 32)
  const slug = input.operationId.replaceAll(/[^A-Za-z0-9.-]/g, '-').slice(0, 48)
  return `mirage-${slug}-${digest}`.slice(0, 128)
}

function extractPathParamNames(pathTemplate: string): string[] {
  const names: string[] = []
  for (const match of pathTemplate.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)) {
    if (match[1] !== undefined) names.push(match[1])
  }
  return names
}

/**
 * Validates and URL-encodes a single route path parameter, blocking path
 * traversal (`..`), slash injection (`/`, `\`), NUL bytes, and pre-encoded
 * traversal/delimiter sequences (`%2f`, `%2e`, `%5c`, `%00`).
 */
export function validateSafePathParam(
  name: string,
  value: unknown,
): { readonly ok: true; readonly encoded: string } | { readonly ok: false; readonly error: string } {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    return { ok: false, error: `Path parameter "${name}" must be a non-empty string (<= 256 chars)` }
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) {
    return { ok: false, error: `Path parameter "${name}" contains forbidden path characters` }
  }
  if (value === '.' || value === '..' || value.includes('..')) {
    return { ok: false, error: `Path parameter "${name}" must not contain path traversal segments` }
  }
  if (FORBIDDEN_ENCODED_PATH_SEQUENCES.test(value)) {
    return { ok: false, error: `Path parameter "${name}" contains forbidden encoded delimiter sequences` }
  }
  return { ok: true, encoded: encodeURIComponent(value) }
}

function resolveOperationPath(
  pathTemplate: string,
  params: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  const expectedNames = extractPathParamNames(pathTemplate)
  const expectedSet = new Set(expectedNames)
  for (const key of Object.keys(params)) {
    if (!expectedSet.has(key)) {
      return { ok: false, error: `Unexpected path parameter "${key}" for path "${pathTemplate}"` }
    }
  }

  let resolved = pathTemplate
  for (const name of expectedNames) {
    const validated = validateSafePathParam(name, params[name])
    if (!validated.ok) return validated
    resolved = resolved.replace(`:${name}`, validated.encoded)
  }
  return { ok: true, path: resolved }
}

function encodeQueryParams(input: Readonly<Record<string, unknown>>): URLSearchParams {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        search.append(key, String(item))
      }
    } else if (typeof value === 'object') {
      search.set(key, JSON.stringify(value))
    } else {
      search.set(key, String(value))
    }
  }
  return search
}

function operationCategory(op: HisOperationDefinition): string {
  return op.id.split('.')[0] ?? op.cliPath[0]
}

function matchesCategoryFilter(op: HisOperationDefinition, filter: string): boolean {
  const normalized = filter.trim().toLowerCase()
  if (normalized.length === 0) return true
  const prefix = operationCategory(op).toLowerCase()
  const cliRoot = op.cliPath[0].toLowerCase()
  const skill = op.skill.toLowerCase()
  const shortSkill = skill.startsWith('clinmesh-') ? skill.slice('clinmesh-'.length) : skill
  return (
    prefix === normalized
    || cliRoot === normalized
    || skill === normalized
    || shortSkill === normalized
  )
}

function describeOperationSummary(op: HisOperationDefinition) {
  return {
    id: op.id,
    category: operationCategory(op),
    cliPath: [...op.cliPath],
    method: op.http.method,
    path: op.http.path,
    mode: op.mode,
    risk: op.risk,
    requiresConfirmation: requiresClinicianConfirmation(op),
    supportsIdempotency: op.requirements.idempotency === 'required' || op.http.method !== 'GET',
    requiresExpectedVersions: op.requirements.expectedVersions,
    previewToken: op.previewToken,
    roles: [...op.roles],
    skill: op.skill,
    handlerOwner: op.handlerOwner,
    pathParams: extractPathParamNames(op.http.path),
    summary: op.summary,
  }
}

function buildClinMeshCliSpec(): CommandSpec {
  const opsListSpec = new CommandSpec({
    name: 'list',
    description: 'List allowed ClinMesh HIS operations from hisOperationCatalog',
    arguments: [
      new Argument('--category', { help: 'Filter by operation category (e.g. doctor, encounter, inpatient, catalog, reference)' }),
      new Argument('--risk', { help: 'Filter by clinical risk tier (read | write | high-risk-write)' }),
    ],
  })

  const opsDescribeSpec = new CommandSpec({
    name: 'describe',
    description: 'Describe a single allowed HIS operation',
    arguments: [
      new Argument('texts', { metavar: 'OPERATION_ID', nargs: '*' }),
    ],
  })

  const opsRunSpec = new CommandSpec({
    name: 'run',
    description: 'Execute an allowed HIS operation through OperationClient -> CommandExecutor',
    arguments: [
      new Argument('texts', { metavar: 'OPERATION_ID', nargs: '*' }),
      new Argument('--params', { help: 'JSON object of path parameters' }),
      new Argument('--query', { help: 'JSON object of query parameters' }),
      new Argument('--body', { help: 'JSON object of request payload' }),
      new Argument('--idempotency-key', { help: 'Explicit idempotency key (8..128 chars)' }),
      new Argument('--approved', { action: 'store_true', help: 'Indicate caller acknowledges high-risk confirmation check' }),
    ],
  })

  return new CommandSpec({
    name: 'clinmesh',
    description: 'Controlled ClinMesh virtual CLI backed by hisOperationCatalog and OperationClient',
    subcommands: [
      new CommandSpec({
        name: 'ops',
        description: 'Inspect and execute cataloged ClinMesh HIS operations',
        subcommands: [opsListSpec, opsDescribeSpec, opsRunSpec],
      }),
    ],
  })
}

/**
 * Builds the controlled Mirage virtual `clinmesh` CLI (`workspace.registerCli('clinmesh', cli)`).
 *
 * All execution strictly validates operations against `hisOperationCatalog`,
 * blocks `isHardBlacklistedHisOperation`, enforces `high-risk-write`
 * confirmation strictly from `requiresClinicianConfirmation(op)`, attaches
 * deterministic `Idempotency-Key` headers for mutations, binds trusted auth
 * headers from the session, and dispatches ONLY via `OperationClient`.
 */
export function createClinMeshVirtualCli(options: CreateClinMeshVirtualCliOptions): CLI {
  const catalog = options.catalog ?? hisOperationCatalog
  const catalogById = new Map(catalog.map(op => [op.id, op]))

  const baseOrigin = new URL(options.auth.origin).origin

  const handleOpsList = (
    _accessor: unknown,
    _paths: unknown,
    _texts: string[],
    ctx: Context,
  ): CommandFnResult => {
    const flags = new FlagView(ctx.flags, ctx.spec)
    const categoryFilter = flags.asStr('category')
    const rawRisk = flags.asStr('risk')

    let riskFilter: HisOperationDefinition['risk'] | undefined
    if (rawRisk !== undefined) {
      const parsedRisk = hisOperationRiskSchema.safeParse(rawRisk)
      if (!parsedRisk.success) {
        return jsonErrorResult(
          'INVALID_RISK_FILTER',
          `Invalid --risk value "${rawRisk}"; expected one of: read, write, high-risk-write`,
        )
      }
      riskFilter = parsedRisk.data
    }

    const items = catalog
      .filter(op => !isHardBlacklistedHisOperation(op))
      .filter(op => categoryFilter === undefined || matchesCategoryFilter(op, categoryFilter))
      .filter(op => riskFilter === undefined || op.risk === riskFilter)
      .map(describeOperationSummary)

    return jsonStdout({
      total: items.length,
      items,
    })
  }

  const handleOpsDescribe = (
    _accessor: unknown,
    _paths: unknown,
    texts: string[],
    _ctx: Context,
  ): CommandFnResult => {
    const operationId = texts[0]?.trim()
    if (operationId === undefined || operationId.length === 0) {
      return jsonErrorResult('INVALID_ARGUMENT', 'Missing required <operationId> argument')
    }
    if (isHardBlacklistedHisOperation({ id: operationId })) {
      options.onOperationAttempt?.({
        operationId,
        risk: 'unknown',
        outcome: 'blacklisted',
      })
      return jsonErrorResult(
        'OPERATION_BLACKLISTED',
        `Operation "${operationId}" is hard-blacklisted and cannot be described or invoked`,
        { operationId },
      )
    }
    const op = catalogById.get(operationId)
    if (op === undefined) {
      return jsonErrorResult(
        'UNKNOWN_OPERATION',
        `Unknown HIS operation "${operationId}"`,
        { operationId },
      )
    }
    return jsonStdout(describeOperationSummary(op))
  }

  const handleOpsRun = async (
    _accessor: unknown,
    _paths: unknown,
    texts: string[],
    ctx: Context,
  ): Promise<CommandFnResult> => {
    const operationId = texts[0]?.trim()
    if (operationId !== undefined && operationId.length > 0 && isHardBlacklistedHisOperation({ id: operationId })) {
      options.onOperationAttempt?.({
        operationId,
        risk: 'unknown',
        outcome: 'blacklisted',
      })
      return jsonErrorResult(
        'OPERATION_BLACKLISTED',
        `Operation "${operationId}" is hard-blacklisted and cannot be invoked via clinmesh CLI`,
        { operationId },
      )
    }

    if (options.allowOpsRun === false) {
      const targetOpId = operationId && operationId.length > 0 ? operationId : '(unspecified)'
      const op = operationId ? catalogById.get(operationId) : undefined
      options.onOperationAttempt?.({
        operationId: targetOpId,
        risk: op?.risk ?? 'unknown',
        outcome: 'read-only-blocked',
      })
      return jsonErrorResult(
        'READ_ONLY_EXPLORATION_MODE',
        `Executing HIS operation "${targetOpId}" via "clinmesh ops run" is disabled in read-only exploration mode; use scoped native HIS tools instead`,
        {
          operationId: targetOpId,
          ...(op === undefined ? {} : { risk: op.risk }),
        },
      )
    }

    if (operationId === undefined || operationId.length === 0) {
      return jsonErrorResult('INVALID_ARGUMENT', 'Missing required <operationId> argument')
    }

    const op = catalogById.get(operationId)
    if (op === undefined) {
      options.onOperationAttempt?.({
        operationId,
        risk: 'unknown',
        outcome: 'invalid-input',
      })
      return jsonErrorResult(
        'UNKNOWN_OPERATION',
        `Unknown HIS operation "${operationId}"`,
        { operationId },
      )
    }

    const flags = new FlagView(ctx.flags, ctx.spec)
    const parsedParams = parseJsonObjectFlag('--params', flags.asStr('params'))
    if (!parsedParams.ok) {
      options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
      return jsonErrorResult('INVALID_JSON_ARGUMENT', parsedParams.error, { operationId: op.id })
    }
    const parsedQuery = parseJsonObjectFlag('--query', flags.asStr('query'))
    if (!parsedQuery.ok) {
      options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
      return jsonErrorResult('INVALID_JSON_ARGUMENT', parsedQuery.error, { operationId: op.id })
    }
    const parsedBody = parseJsonObjectFlag('--body', flags.asStr('body'))
    if (!parsedBody.ok) {
      options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
      return jsonErrorResult('INVALID_JSON_ARGUMENT', parsedBody.error, { operationId: op.id })
    }

    const pathResult = resolveOperationPath(op.http.path, parsedParams.value)
    if (!pathResult.ok) {
      options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
      return jsonErrorResult('INVALID_PATH_PARAM', pathResult.error, { operationId: op.id })
    }

    // Reject conflicting path-param keys in `--query` or `--body` when they disagree with `--params`.
    for (const paramName of extractPathParamNames(op.http.path)) {
      const authoritativeValue = parsedParams.value[paramName]
      if (
        Object.prototype.hasOwnProperty.call(parsedQuery.value, paramName)
        && parsedQuery.value[paramName] !== undefined
        && parsedQuery.value[paramName] !== authoritativeValue
      ) {
        options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
        return jsonErrorResult(
          'CONFLICTING_PATH_PARAM',
          `Query parameter "${paramName}" conflicts with authoritative --params value`,
          { operationId: op.id, paramName },
        )
      }
      if (
        Object.prototype.hasOwnProperty.call(parsedBody.value, paramName)
        && parsedBody.value[paramName] !== undefined
        && parsedBody.value[paramName] !== authoritativeValue
      ) {
        options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
        return jsonErrorResult(
          'CONFLICTING_PATH_PARAM',
          `Body field "${paramName}" conflicts with authoritative --params value`,
          { operationId: op.id, paramName },
        )
      }
    }

    const explicitIdempotencyKey = flags.asStr('idempotency_key')
    if (explicitIdempotencyKey !== undefined) {
      const checkedKey = idempotencyKeySchema.safeParse(explicitIdempotencyKey)
      if (!checkedKey.success) {
        options.onOperationAttempt?.({ operationId: op.id, risk: op.risk, outcome: 'invalid-input' })
        return jsonErrorResult(
          'INVALID_IDEMPOTENCY_KEY',
          checkedKey.error.issues[0]?.message ?? 'Invalid --idempotency-key',
          { operationId: op.id },
        )
      }
    }

    const approvedFlagPassed = flags.asBool('approved')
    let grantedApprovalId: string | undefined

    // Enforce high-risk-write confirmation strictly from hisOperationCatalog
    // (`requiresClinicianConfirmation(op)` / `op.risk === 'high-risk-write'`).
    // Never allow `--approved` alone to self-authorize without host policy approval.
    if (requiresClinicianConfirmation(op)) {
      let approvalDecision: HighRiskWriteApprovalResult
      if (options.approveHighRiskWrite !== undefined) {
        approvalDecision = await Promise.resolve(
          options.approveHighRiskWrite({
            operation: op,
            actor: options.auth,
            params: parsedParams.value,
            query: parsedQuery.value,
            body: parsedBody.value,
            approvedFlagPassed,
          }),
        )
      } else {
        approvalDecision = {
          approved: false,
          code: approvedFlagPassed ? 'APPROVAL_DENIED' : 'APPROVAL_REQUIRED',
          reason: `High-risk write operation "${op.id}" requires explicit clinician/host approval before dispatch`,
        }
      }

      if (!approvalDecision.approved) {
        options.onOperationAttempt?.({
          operationId: op.id,
          risk: op.risk,
          outcome: 'approval-blocked',
        })
        return jsonErrorResult(
          approvalDecision.code ?? 'APPROVAL_REQUIRED',
          approvalDecision.reason,
          {
            operationId: op.id,
            risk: op.risk,
            requiresConfirmation: true,
          },
        )
      }
      grantedApprovalId = approvalDecision.approvalId
    }

    const url = new URL(pathResult.path, baseOrigin)
    if (url.origin !== baseOrigin || !url.pathname.startsWith('/')) {
      options.onOperationAttempt?.({
        operationId: op.id,
        risk: op.risk,
        outcome: 'invalid-input',
        ...(grantedApprovalId === undefined ? {} : { approvalId: grantedApprovalId }),
      })
      return jsonErrorResult('INVALID_OPERATION_URL', 'Resolved operation URL escaped trusted origin', {
        operationId: op.id,
      })
    }

    const mergedReadInput = { ...parsedQuery.value, ...parsedParams.value }
    if (op.http.method === 'GET') {
      if (op.http.encodeQuery !== undefined) {
        const parsedInput = op.input.safeParse(mergedReadInput)
        if (!parsedInput.success) {
          options.onOperationAttempt?.({
            operationId: op.id,
            risk: op.risk,
            outcome: 'invalid-input',
            ...(grantedApprovalId === undefined ? {} : { approvalId: grantedApprovalId }),
          })
          return jsonErrorResult(
            'INVALID_OPERATION_INPUT',
            `Query validation failed for operation "${op.id}"`,
            {
              operationId: op.id,
              issues: parsedInput.error.issues.map(issue => ({
                path: issue.path.join('.'),
                message: issue.message,
              })),
            },
          )
        }
        url.search = encodeQueryParams(op.http.encodeQuery(parsedInput.data)).toString()
      } else {
        url.search = encodeQueryParams(parsedQuery.value).toString()
      }
    } else if (Object.keys(parsedQuery.value).length > 0) {
      url.search = encodeQueryParams(parsedQuery.value).toString()
    }

    const headers = new Headers({ accept: 'application/json' })
    if (options.auth.cookie !== undefined && options.auth.cookie.length > 0) {
      headers.set('cookie', options.auth.cookie)
      if (options.auth.practitionerRoleId !== undefined && options.auth.practitionerRoleId.length > 0) {
        headers.set(PRACTITIONER_ROLE_HEADER, options.auth.practitionerRoleId)
      }
    }
    if (options.auth.authorization !== undefined && options.auth.authorization.length > 0) {
      headers.set('authorization', options.auth.authorization)
    }

    const isMutating = op.http.method !== 'GET'
      || op.requirements.idempotency === 'required'
      || op.risk !== 'read'

    let idempotencyKey: string | undefined
    if (isMutating) {
      idempotencyKey = explicitIdempotencyKey ?? deriveMirageIdempotencyKey({
        auth: options.auth,
        operationId: op.id,
        params: parsedParams.value,
        query: parsedQuery.value,
        body: parsedBody.value,
      })
      headers.set('idempotency-key', idempotencyKey)
    }

    let requestBody: string | undefined
    if (op.http.method !== 'GET') {
      headers.set('origin', baseOrigin)
      headers.set('content-type', 'application/json')

      const mergedWriteInput = { ...parsedBody.value, ...parsedParams.value }
      if (op.http.encodeBody !== undefined) {
        const parsedInput = op.input.safeParse(mergedWriteInput)
        if (parsedInput.success) {
          requestBody = JSON.stringify(op.http.encodeBody(parsedInput.data))
        } else if (
          Object.prototype.hasOwnProperty.call(parsedBody.value, 'input')
          || Object.prototype.hasOwnProperty.call(parsedBody.value, 'expectedVersions')
        ) {
          // Caller supplied the raw HTTP command envelope `{ expectedVersions, input }`;
          // server routes validate the wire schema strictly at the HTTP boundary.
          requestBody = JSON.stringify(parsedBody.value)
        } else {
          options.onOperationAttempt?.({
            operationId: op.id,
            risk: op.risk,
            outcome: 'invalid-input',
            ...(grantedApprovalId === undefined ? {} : { approvalId: grantedApprovalId }),
          })
          return jsonErrorResult(
            'INVALID_OPERATION_INPUT',
            `Input validation failed for operation "${op.id}"`,
            {
              operationId: op.id,
              issues: parsedInput.error.issues.map(issue => ({
                path: issue.path.join('.'),
                message: issue.message,
              })),
            },
          )
        }
      } else {
        requestBody = JSON.stringify(parsedBody.value)
      }
    }

    const request = new Request(url.toString(), {
      method: op.http.method,
      headers,
      ...(requestBody === undefined ? {} : { body: requestBody }),
    })

    const response = await options.operationClient.dispatch(request)
    const rawText = await response.text()
    let parsedResponse: unknown = {}
    if (rawText.length > 0) {
      try {
        parsedResponse = JSON.parse(rawText) as unknown
      } catch {
        parsedResponse = { raw: rawText }
      }
    }

    if (!response.ok) {
      options.onOperationAttempt?.({
        operationId: op.id,
        risk: op.risk,
        outcome: 'http-error',
        status: response.status,
        idempotencyKey,
        ...(grantedApprovalId === undefined ? {} : { approvalId: grantedApprovalId }),
      })
      return jsonErrorResult(
        'OPERATION_HTTP_ERROR',
        `HIS operation "${op.id}" returned HTTP ${response.status}`,
        {
          operationId: op.id,
          status: response.status,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          response: parsedResponse,
        },
      )
    }

    options.onOperationAttempt?.({
      operationId: op.id,
      risk: op.risk,
      outcome: 'executed',
      status: response.status,
      idempotencyKey,
      ...(grantedApprovalId === undefined ? {} : { approvalId: grantedApprovalId }),
    })

    return jsonStdout({
      ok: true,
      operationId: op.id,
      status: response.status,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      data: parsedResponse,
    })
  }

  return new CLI({
    spec: buildClinMeshCliSpec(),
    handlers: {
      'ops list': new CLIHandler({ fn: handleOpsList, write: false }),
      'ops describe': new CLIHandler({ fn: handleOpsDescribe, write: false }),
      'ops run': new CLIHandler({ fn: handleOpsRun, write: true }),
    },
  })
}
