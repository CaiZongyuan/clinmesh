import {
  activeHisOperationsResponseSchema,
  getHisOperation,
  type ActiveHisOperationsResponse,
  type HisOperationDefinition,
  listHisOperations,
} from '@clinmesh/contracts/his-operations'
import { PRACTITIONER_ROLE_HEADER, sessionContextResponseSchema, type WorldMode } from '@clinmesh/contracts/his'
import {
  agentCapabilityContextSchema,
  agentCapabilityGrantPurposeSchema,
  type AgentCapabilityGrantPurpose,
  agentCapabilityGrantSchema,
  agentCapabilityGrantListSchema,
  agentCapabilityGrantViewSchema,
  agentClientListSchema,
  agentClientSchema,
  createAgentCapabilityGrantInputSchema,
  createAgentClientInputSchema,
  revokedAgentCapabilityGrantSchema,
} from '@clinmesh/contracts/agent'
import { Command, CommanderError, Option } from 'commander'
import { DISEASE_PACK_ARCHIVE_LIMITS } from '@clinmesh/contracts/disease-pack'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { ProfileStore } from './profile-store.ts'
import {
  HttpOperationError,
  invalidResponseError,
  parseHttpResponse,
  transportError,
} from './http-executor.ts'
import { registerDataCommands } from './data-commands.ts'
import { CliProblem, assertCliOperationPolicy } from './operation-policy.ts'

export { assertCliOperationPolicy }

interface WritableStream {
  write(chunk: string): unknown
}

export interface CliIO {
  stderr: WritableStream
  stdout: WritableStream
}

export interface CliContextReadOptions {
  operationId?: string
  profile?: string
}

export interface CliDependencies {
  authMode?: 'agent' | 'human'
  cwd?: string
  defaultProfile?: string
  execute?: (
    operationId: string,
    input: unknown,
    context?: {
      idempotencyKey?: string
      profile?: string
    },
  ) => Promise<unknown>
  fetch?: typeof globalThis.fetch
  profiles?: ProfileStore
  readActiveOperations?: (options?: { profile?: string }) => Promise<ActiveHisOperationsResponse>
  readContext?: (options?: CliContextReadOptions) => Promise<unknown>
  readStdin?: () => Promise<string>
}

function configProblem(code: string, message: string): CliProblem {
  return new CliProblem(3, {
    code,
    message,
    outcome: 'definitely_not_sent',
    retryable: false,
    type: 'config',
  })
}

function inputSourceProblem(message: string): CliProblem {
  return new CliProblem(2, {
    code: 'invalid_input_source',
    message,
    outcome: 'definitely_not_sent',
    retryable: false,
    type: 'validation',
  })
}

function humanProfileForbiddenProblem(message = 'Agent execution context cannot use a human profile'): CliProblem {
  return new CliProblem(3, {
    code: 'human_profile_forbidden',
    message,
    outcome: 'definitely_not_sent',
    retryable: false,
    type: 'authentication',
  })
}

async function readExecutionContext(
  operationId: string,
  profile: string | undefined,
  dependencies: CliDependencies,
): Promise<
  | {
      readonly kind: 'agent'
      readonly operationIds: readonly string[]
      readonly purpose: AgentCapabilityGrantPurpose
      readonly worldMode: WorldMode
    }
  | {
      readonly kind: 'human'
      readonly worldMode: WorldMode
    }
> {
  if (dependencies.authMode === 'agent') {
    if (dependencies.readContext === undefined) {
      throw configProblem('context_reader_unavailable', 'No Agent context reader is configured')
    }
    const raw = await dependencies.readContext({ operationId })
    const parsed = agentCapabilityContextSchema.safeParse(raw)
    if (!parsed.success) {
      throw invalidResponseError(operationId, false, undefined, parsed.error)
    }
    return {
      kind: 'agent',
      operationIds: parsed.data.grant.operationIds,
      purpose: parsed.data.purpose,
      worldMode: parsed.data.worldMode,
    }
  }
  if (dependencies.readContext !== undefined) {
    const raw = await dependencies.readContext({
      operationId,
      ...(profile === undefined ? {} : { profile }),
    })
    const parsed = sessionContextResponseSchema.safeParse(raw)
    if (!parsed.success) {
      throw invalidResponseError(operationId, false, undefined, parsed.error)
    }
    return {
      kind: 'human',
      worldMode: parsed.data.worldMode,
    }
  }
  if (dependencies.profiles !== undefined) {
    const session = await humanQuery(
      profile ?? 'default',
      operationId,
      '/api/auth/context',
      sessionContextResponseSchema,
      dependencies,
    )
    return {
      kind: 'human',
      worldMode: session.worldMode,
    }
  }
  throw configProblem('context_reader_unavailable', 'No human context reader is configured')
}

function assertHumanMode(dependencies: CliDependencies | undefined): void {
  if (dependencies?.authMode === 'agent') throw humanProfileForbiddenProblem()
}

function profileStore(dependencies: CliDependencies | undefined): ProfileStore {
  if (dependencies?.profiles === undefined) {
    throw configProblem('profile_store_unavailable', 'No human profile store is configured')
  }
  return dependencies.profiles
}

interface JsonSchemaProperty {
  default?: unknown
  description?: string
  type?: string
}

interface JsonObjectSchema {
  properties?: Record<string, JsonSchemaProperty>
  required?: string[]
}

type SuccessWriter = (data: unknown, metadata?: Record<string, unknown>) => void
const maximumInputBytes = 1_048_576

function writeJson(stream: WritableStream, value: unknown): void {
  stream.write(`${JSON.stringify(value, null, 2)}\n`)
}

function tableCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).replaceAll(/\s+/g, ' ')
  }
  if (Array.isArray(value) && value.every(item => (
    typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
  ))) {
    return value.join(', ')
  }
  return JSON.stringify(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tableRows(data: unknown): Array<Record<string, unknown>> {
  let values: unknown[]
  if (Array.isArray(data)) {
    values = data
  } else if (isRecord(data)) {
    const entries = Object.values(data)
    const nestedRows = entries.find(
      (value): value is unknown[] => Array.isArray(value) && (
        value.length === 0
          ? Object.keys(data).length === 1
          : value.every(isRecord)
      ),
    )
    values = nestedRows ?? [data]
  } else {
    values = [data]
  }
  return values.map(value => (isRecord(value) ? value : { value }))
}

function writeTable(stream: WritableStream, data: unknown): void {
  const rows = tableRows(data)
  if (rows.length === 0) {
    stream.write('(no rows)\n')
    return
  }
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))].toSorted()
  const renderedRows = rows.map(row => columns.map(column => tableCell(row[column])))
  const widths = columns.map((column, index) => Math.max(
    column.length,
    ...renderedRows.map(row => row[index]?.length ?? 0),
  ))
  const render = (cells: string[]) => cells
    .map((cell, index) => cell.padEnd(widths[index] ?? cell.length))
    .join(' | ')
  stream.write(`${render(columns)}\n`)
  stream.write(`${widths.map(width => '-'.repeat(width)).join('-+-')}\n`)
  for (const row of renderedRows) stream.write(`${render(row)}\n`)
}

function writeError(
  stream: WritableStream,
  error: {
    code: string
    correlationId?: string
    idempotencyKey?: string
    message: string
    operationId?: string
    outcome: 'ambiguous' | 'definitely_not_sent'
    param?: string
    retryable: boolean
    type: string
  },
): void {
  writeJson(stream, {
    error,
    ok: false,
    schemaVersion: 1,
  })
}

function serializableOperation(operation: ReturnType<typeof listHisOperations>[number]) {
  return {
    cliPath: operation.cliPath,
    handlerOwner: operation.handlerOwner,
    id: operation.id,
    identities: operation.identities,
    mode: operation.mode,
    previewToken: operation.previewToken,
    risk: operation.risk,
    roles: operation.roles,
    skill: operation.skill,
    summary: operation.summary,
    version: operation.version,
    worlds: operation.worlds,
  }
}

function operationSchema(operation: ReturnType<typeof getHisOperation>) {
  return {
    ...serializableOperation(operation),
    errorSchema: z.toJSONSchema(operation.error),
    inputSchema: z.toJSONSchema(operation.input),
    outputSchema: z.toJSONSchema(operation.output),
    requirements: operation.requirements,
  }
}

function kebabCase(value: string): string {
  return value.replace(/[A-Z]/g, character => `-${character.toLowerCase()}`)
}

function parseNumber(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw new CommanderError(1, 'clinmesh.invalidNumber', `Invalid number: ${value}`)
  return parsed
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) throw new Error(`Missing ${name} command context`)
  return command
}

function optionForProperty(name: string, property: JsonSchemaProperty): Option | undefined {
  const flag = `--${kebabCase(name)}`
  const description = property.description ?? name
  let option: Option
  if (property.type === 'boolean') {
    option = new Option(flag, description)
  } else if (property.type === 'integer' || property.type === 'number') {
    option = new Option(`${flag} <number>`, description).argParser(parseNumber)
  } else if (property.type === 'string') {
    option = new Option(`${flag} <value>`, description)
  } else {
    return undefined
  }
  return option
}

function commandForPath(program: Command, path: readonly string[]): Command {
  let parent = program
  for (const segment of path) {
    let child = parent.commands.find(command => command.name() === segment)
    if (child === undefined) {
      child = parent.command(segment)
    }
    parent = child
  }
  return parent
}

async function readStdin(inputLimit = maximumInputBytes): Promise<string> {
  let content = ''
  let bytes = 0
  for await (const chunk of process.stdin) {
    const text = String(chunk)
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > inputLimit) throw inputSourceProblem(`--input exceeds the ${inputLimit} byte limit`)
    content += text
  }
  return content
}

async function readStructuredInput(source: string, dependencies: CliDependencies, inputLimit = maximumInputBytes): Promise<unknown> {
  let content: string
  try {
    if (source === '-') {
      content = await (dependencies.readStdin ?? (() => readStdin(inputLimit)))()
    } else {
      if (!source.startsWith('@')) throw inputSourceProblem('--input must be @<workspace-path> or -')
      const cwd = dependencies.cwd ?? process.cwd()
      const path = resolve(cwd, source.slice(1))
      const fromWorkspace = relative(cwd, path)
      if (fromWorkspace === '' || fromWorkspace.startsWith('..') || isAbsolute(fromWorkspace)) {
        throw inputSourceProblem('--input path must resolve to a file inside the current workspace')
      }
      const [realWorkspace, realPath] = await Promise.all([realpath(cwd), realpath(path)])
      const fromRealWorkspace = relative(realWorkspace, realPath)
      if (
        fromRealWorkspace === ''
        || fromRealWorkspace.startsWith('..')
        || isAbsolute(fromRealWorkspace)
      ) {
        throw inputSourceProblem('--input path must resolve to a file inside the current workspace')
      }
      const metadata = await stat(realPath)
      if (!metadata.isFile()) throw inputSourceProblem('--input must resolve to a regular file')
      if (metadata.size > inputLimit) {
        throw inputSourceProblem(`--input exceeds the ${inputLimit} byte limit`)
      }
      content = await readFile(realPath, 'utf8')
    }
  } catch (error) {
    if (error instanceof CliProblem) throw error
    throw inputSourceProblem('The structured input could not be read')
  }
  if (Buffer.byteLength(content, 'utf8') > inputLimit) {
    throw inputSourceProblem(`--input exceeds the ${inputLimit} byte limit`)
  }
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw inputSourceProblem('--input must contain valid JSON')
  }
}

async function showHumanContext(
  profileName: string,
  writeSuccess: SuccessWriter,
  dependencies: CliDependencies | undefined,
): Promise<void> {
  writeSuccess(await humanQuery(
    profileName,
    'auth.context.read',
    '/api/auth/context',
    sessionContextResponseSchema,
    dependencies,
  ))
}

const HUMAN_PRACTITIONER_ROLE_EXEMPT_PATHS = new Set([
  '/api/auth/sign-in/email',
  '/api/auth/sign-out',
  '/api/auth/staff-activation/complete',
])

async function resolveHumanMutationPractitionerRoleId(
  profileName: string,
  dependencies: CliDependencies | undefined,
): Promise<string | undefined> {
  const session = dependencies?.readContext !== undefined
    ? sessionContextResponseSchema.parse(await dependencies.readContext({
        operationId: 'auth.context.read',
        profile: profileName,
      }))
    : await humanQuery(
        profileName,
        'auth.context.read',
        '/api/auth/context',
        sessionContextResponseSchema,
        dependencies,
      )
  const roleId = session.actor.practitionerRoleId?.trim()
  return roleId !== undefined && roleId.length > 0 ? roleId : undefined
}

async function humanRequest<Schema extends z.ZodType>(
  profileName: string,
  operationId: string,
  path: string,
  schema: Schema,
  dependencies: CliDependencies | undefined,
  options: { body?: unknown; idempotencyKey?: string; method: 'GET' | 'POST'; practitionerRoleId?: string },
): Promise<z.infer<Schema>> {
  assertHumanMode(dependencies)
  const profile = await profileStore(dependencies).load(profileName)
  if (profile === undefined) {
    throw configProblem('profile_not_found', `Human profile not found: ${profileName}`)
  }
  const request = dependencies?.fetch ?? globalThis.fetch
  const mutation = options.method === 'POST'
  const pathname = path.split('?', 1)[0] ?? path
  const practitionerRoleId = options.practitionerRoleId
    ?? (mutation && !HUMAN_PRACTITIONER_ROLE_EXEMPT_PATHS.has(pathname)
      ? await resolveHumanMutationPractitionerRoleId(profileName, dependencies)
      : undefined)
  const execution = options.idempotencyKey === undefined
    ? undefined
    : { idempotencyKey: options.idempotencyKey }
  let response: Response
  try {
    response = await request(new URL(path, profile.serverUrl), {
      ...(mutation ? { body: JSON.stringify(options.body) } : {}),
      headers: {
        accept: 'application/json',
        ...(mutation ? { 'content-type': 'application/json' } : {}),
        cookie: profile.cookie,
        ...(options.idempotencyKey === undefined
          ? {}
          : { 'idempotency-key': options.idempotencyKey }),
        ...(mutation ? { origin: new URL(profile.serverUrl).origin } : {}),
        ...(practitionerRoleId === undefined
          ? {}
          : { [PRACTITIONER_ROLE_HEADER]: practitionerRoleId }),
      },
      method: options.method,
    })
  } catch (cause) {
    throw transportError(operationId, mutation, execution, cause)
  }
  return parseHttpResponse(response, schema, operationId, mutation, execution)
}

async function humanMutation<Schema extends z.ZodType>(
  profileName: string,
  operationId: string,
  path: string,
  body: unknown,
  schema: Schema,
  dependencies: CliDependencies | undefined,
  idempotencyKey?: string,
  practitionerRoleId?: string,
): Promise<z.infer<Schema>> {
  return humanRequest(profileName, operationId, path, schema, dependencies, {
    body,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    method: 'POST',
    ...(practitionerRoleId === undefined ? {} : { practitionerRoleId }),
  })
}

async function humanQuery<Schema extends z.ZodType>(
  profileName: string,
  operationId: string,
  path: string,
  schema: Schema,
  dependencies: CliDependencies | undefined,
): Promise<z.infer<Schema>> {
  return humanRequest(profileName, operationId, path, schema, dependencies, { method: 'GET' })
}

function registerOperation(
  program: Command,
  operation: HisOperationDefinition,
  writeSuccess: SuccessWriter,
  dependencies: CliDependencies | undefined,
): void {
  const command = commandForPath(program, operation.cliPath).description(operation.summary)
  const inputSchema = z.toJSONSchema(operation.input) as JsonObjectSchema
  for (const [name, property] of Object.entries(inputSchema.properties ?? {})) {
    const option = optionForProperty(name, property)
    if (option !== undefined) command.addOption(option)
  }
  command.addOption(new Option('--input <source>', 'Read strict JSON input from @file or stdin (-)'))
  command.addOption(new Option('--profile <name>', 'Human authentication profile'))
  if (operation.requirements.idempotency === 'required') {
    command.addOption(
      new Option('--idempotency-key <key>', 'Stable key for this business intent').makeOptionMandatory(),
    )
  }
  if (operation.risk === 'high-risk-write') {
    command.addOption(new Option('--yes', 'Confirm this high-risk human operation'))
  }
  command.action(async (...args: unknown[]) => {
    const invoked = actionCommand(args, operation.id)
    if (dependencies?.execute === undefined) throw new Error(`No operation executor configured for ${operation.id}`)
    const options = invoked.opts<Record<string, unknown>>()
    if (
      operation.risk === 'high-risk-write'
      && dependencies.authMode !== 'agent'
      && options.yes !== true
    ) {
      throw new CliProblem(10, {
        code: 'confirmation_required',
        message: `Pass --yes to confirm ${operation.cliPath.join(' ')}`,
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'confirmation',
      })
    }
    const inputSource = typeof options.input === 'string' ? options.input : undefined
    const inputKeys = Object.keys(inputSchema.properties ?? {})
    const typedInput = Object.fromEntries(inputKeys
      .filter(key => options[key] !== undefined)
      .map(key => [key, options[key]]))
    if (inputSource !== undefined && Object.keys(typedInput).length > 0) {
      throw new CliProblem(2, {
        code: 'input_source_conflict',
        message: '--input cannot be combined with typed operation flags',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      })
    }
    const input = operation.input.parse(inputSource === undefined
      ? typedInput
      : await readStructuredInput(inputSource, dependencies, operation.id === 'admin.disease-packs.install'
        ? 4 * Math.ceil(DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes / 3) + 128 : maximumInputBytes))
    const idempotencyKey = typeof options.idempotencyKey === 'string'
      ? options.idempotencyKey
      : undefined
    const profile = typeof options.profile === 'string' ? options.profile : undefined
    if (dependencies.authMode === 'agent' && profile !== undefined) {
      throw humanProfileForbiddenProblem()
    }
    const trustedContext = await readExecutionContext(operation.id, profile, dependencies)
    assertCliOperationPolicy({
      authMode: trustedContext.kind,
      ...(trustedContext.kind === 'agent'
        ? {
            grantOperationIds: trustedContext.operationIds,
            grantPurpose: trustedContext.purpose,
          }
        : {}),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      operation,
      worldMode: trustedContext.worldMode,
    })
    const executionContext = {
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(profile === undefined ? {} : { profile }),
    }
    const rawResult = Object.keys(executionContext).length === 0
      ? await dependencies.execute(operation.id, input)
      : await dependencies.execute(operation.id, input, executionContext)
    const data = operation.output.parse(rawResult)
    writeSuccess(data, {
      operation: {
        id: operation.id,
        mode: operation.mode,
        version: operation.version,
      },
    })
  })
}

export function createCliProgram(
  io: CliIO,
  dependencies?: CliDependencies,
): Command {
  const program = new Command()
    .name('clinmesh')
    .description('Agent-native command line interface for ClinMesh')
    .addOption(
      new Option('--output <format>', 'Success output format')
        .choices(['json', 'table'])
        .default('json'),
    )
    .exitOverride()
    .configureOutput({
      outputError: () => undefined,
      writeErr: value => io.stderr.write(value),
      writeOut: value => io.stdout.write(value),
    })

  const writeSuccess: SuccessWriter = (data, metadata = {}) => {
    if (program.opts().output === 'table') {
      writeTable(io.stdout, data)
      return
    }
    writeJson(io.stdout, {
      data,
      ok: true,
      ...metadata,
      schemaVersion: 1,
    })
  }

  program.hook('preAction', () => {
    if (dependencies?.authMode === 'agent' && program.opts().output === 'table') {
      throw new CliProblem(2, {
        code: 'invalid_output_mode',
        message: 'Agent execution context requires JSON output',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      })
    }
  })

  const resolveActiveOperations = async (
    profile: string | undefined,
  ): Promise<ActiveHisOperationsResponse | undefined> => {
    if (dependencies?.authMode === 'agent') {
      if (profile !== undefined) {
        throw humanProfileForbiddenProblem()
      }
      if (dependencies.readActiveOperations !== undefined) {
        return dependencies.readActiveOperations()
      }
      return undefined
    }
    const effectiveProfile = profile ?? dependencies?.defaultProfile
    if (effectiveProfile !== undefined) {
      if (dependencies?.readActiveOperations !== undefined) {
        return dependencies.readActiveOperations({ profile: effectiveProfile })
      }
      return humanQuery(
        effectiveProfile,
        'operations.list',
        '/api/his/v1/operations',
        activeHisOperationsResponseSchema,
        dependencies,
      )
    }
    return undefined
  }

  const operations = program.command('operations').description('Inspect the HIS operation catalog')
  operations
    .command('list')
    .description('List available HIS operations')
    .option('--profile <name>', 'Query active callable operations from a connected server profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'operations list')
      const rawProfile = invoked.opts().profile
      const profile = typeof rawProfile === 'string' ? z.string().min(1).parse(rawProfile) : undefined
      const liveDiscovery = await resolveActiveOperations(profile)
      if (liveDiscovery !== undefined) {
        const activeIds = new Set(liveDiscovery.operations.map(op => op.id))
        const filtered = listHisOperations()
          .filter(op => activeIds.has(op.id))
          .map(serializableOperation)
        writeSuccess({
          bootedModules: liveDiscovery.bootedModules,
          operations: filtered,
          worldMode: liveDiscovery.worldMode,
        })
        return
      }
      writeSuccess({ operations: listHisOperations().map(serializableOperation) })
    })

  const auth = program.command('auth').description('Manage ClinMesh authentication')
  auth
    .command('login')
    .description('Sign a human profile in with Better Auth')
    .requiredOption('--profile <name>', 'Profile name')
    .requiredOption('--server-url <url>', 'ClinMesh Server URL')
    .requiredOption('--email <email>', 'Human account email')
    .option('--password-stdin', 'Read the password from stdin')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'auth login')
      if (dependencies?.authMode === 'agent') {
        throw humanProfileForbiddenProblem('Agent execution context cannot create a human profile')
      }
      const profiles = profileStore(dependencies)
      if (invoked.opts().passwordStdin !== true) {
        throw new CliProblem(2, {
          code: 'invalid_input',
          message: 'Use --password-stdin to provide the password',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'validation',
        })
      }
      const options = z.object({
        email: z.email(),
        passwordStdin: z.literal(true),
        profile: z.string().min(1),
        serverUrl: z.url(),
      }).parse(invoked.opts())
      const baseUrl = new URL(options.serverUrl)
      if (!['http:', 'https:'].includes(baseUrl.protocol)) {
        throw new Error('ClinMesh Server URL must use HTTP or HTTPS')
      }
      const password = await (dependencies?.readStdin ?? readStdin)()
      const normalizedPassword = password.replace(/\r?\n$/, '')
      if (normalizedPassword.length === 0) {
        throw new CliProblem(2, {
          code: 'invalid_input',
          message: 'The stdin password is empty',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'validation',
        })
      }
      const request = dependencies?.fetch ?? globalThis.fetch
      let response: Response
      try {
        response = await request(new URL('/api/auth/sign-in/email', baseUrl), {
          body: JSON.stringify({ email: options.email, password: normalizedPassword }),
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            origin: baseUrl.origin,
          },
          method: 'POST',
        })
      } catch (cause) {
        throw transportError('auth.login', true, undefined, cause)
      }
      await parseHttpResponse(response, z.unknown(), 'auth.login', true)
      const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
      if (cookie === undefined || cookie === '') {
        throw invalidResponseError(
          'auth.login',
          true,
          undefined,
          new Error('ClinMesh login returned no session cookie'),
        )
      }
      await profiles.save(options.profile, {
        cookie,
        serverUrl: baseUrl.origin,
      })
      writeSuccess({
        authMode: 'human',
        profile: options.profile,
        serverUrl: baseUrl.origin,
      })
    })
  auth
    .command('status')
    .description('Read and validate the current human session context')
    .requiredOption('--profile <name>', 'Profile name')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'auth status')
      await showHumanContext(String(invoked.opts().profile), writeSuccess, dependencies)
    })
  auth
    .command('logout')
    .description('End the Better Auth session and remove its human profile')
    .requiredOption('--profile <name>', 'Human profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'auth logout')
      const profile = z.string().min(1).parse(invoked.opts().profile)
      await humanMutation(
        profile,
        'auth.logout',
        '/api/auth/sign-out',
        {},
        z.object({}).loose(),
        dependencies,
      )
      await profileStore(dependencies).remove(profile)
      writeSuccess({ profile, status: 'signed-out' })
    })
  const authRole = auth.command('role').description('Select the acting Practitioner Role')
  authRole
    .command('use')
    .description('Switch one human session to a granted Practitioner Role')
    .requiredOption('--profile <name>', 'Human profile')
    .requiredOption('--practitioner-role-id <id>', 'Practitioner Role ID')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'auth role use')
      const options = z.object({
        practitionerRoleId: z.string().min(1),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const data = await humanMutation(
        options.profile,
        'auth.role.use',
        '/api/auth/role',
        { practitionerRoleId: options.practitionerRoleId },
        sessionContextResponseSchema,
        dependencies,
        undefined,
        options.practitionerRoleId,
      )
      writeSuccess(data)
    })

  const context = program.command('context').description('Inspect the trusted ClinMesh context')
  context
    .command('show')
    .description('Show the current Actor, Workspace, Epoch, Scenario Run, and Practitioner Role')
    .option('--profile <name>', 'Human profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'context show')
      const profile = invoked.opts().profile
      if (dependencies?.authMode === 'agent') {
        if (profile !== undefined) {
          throw new CliProblem(2, {
            code: 'invalid_input',
            message: 'Agent context cannot use a human profile',
            outcome: 'definitely_not_sent',
            retryable: false,
            type: 'validation',
          })
        }
        if (dependencies.readContext === undefined) throw new Error('No Agent context reader configured')
        const raw = await dependencies.readContext({
          operationId: 'agent.context.read',
        })
        const parsed = agentCapabilityContextSchema.safeParse(raw)
        if (!parsed.success) {
          throw invalidResponseError('agent.context.read', false, undefined, parsed.error)
        }
        writeSuccess(parsed.data)
        return
      }
      if (typeof profile !== 'string') {
        throw new CliProblem(2, {
          code: 'invalid_input',
          message: 'Human context requires --profile',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'validation',
        })
      }
      await showHumanContext(profile, writeSuccess, dependencies)
    })

  const agent = program.command('agent').description('Manage Agent Clients and Capability Grants')
  const agentClient = agent.command('client').description('Manage Agent Clients')
  agentClient
    .command('list')
    .description('List Agent Clients as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Client list')
      const profile = z.string().min(1).parse(invoked.opts().profile)
      const data = await humanQuery(
        profile,
        'agent.client.list',
        '/api/agent/v1/clients',
        agentClientListSchema,
        dependencies,
      )
      writeSuccess(data)
    })
  agentClient
    .command('get')
    .description('View one Agent Client as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--agent-client-id <id>', 'Agent Client ID')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Client get')
      const options = z.object({
        agentClientId: z.uuid(),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const data = await humanQuery(
        options.profile,
        'agent.client.get',
        `/api/agent/v1/clients/${encodeURIComponent(options.agentClientId)}`,
        agentClientSchema,
        dependencies,
      )
      writeSuccess(data)
    })
  agentClient
    .command('create')
    .description('Create an Agent Client as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--name <name>', 'Agent Client name')
    .requiredOption('--idempotency-key <key>', 'Stable key for this control-plane intent')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Client create')
      const options = z.object({
        idempotencyKey: z.string().min(8).max(128),
        name: z.string(),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const input = createAgentClientInputSchema.parse({ name: options.name })
      const data = await humanMutation(
        options.profile,
        'agent.client.create',
        '/api/agent/v1/clients',
        input,
        agentClientSchema,
        dependencies,
        options.idempotencyKey,
      )
      writeSuccess(data)
    })
  agentClient
    .command('disable')
    .description('Disable an Agent Client as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--agent-client-id <id>', 'Agent Client ID')
    .requiredOption('--idempotency-key <key>', 'Stable key for this control-plane intent')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Client disable')
      const options = z.object({
        agentClientId: z.uuid(),
        idempotencyKey: z.string().min(8).max(128),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const data = await humanMutation(
        options.profile,
        'agent.client.disable',
        `/api/agent/v1/clients/${encodeURIComponent(options.agentClientId)}/actions/disable`,
        {},
        agentClientSchema,
        dependencies,
        options.idempotencyKey,
      )
      writeSuccess(data)
    })
  const agentGrant = agent.command('grant').description('Manage Agent Capability Grants')
  agentGrant
    .command('list')
    .description('List Agent Capability Grants as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Grant list')
      const profile = z.string().min(1).parse(invoked.opts().profile)
      const data = await humanQuery(
        profile,
        'agent.grant.list',
        '/api/agent/v1/grants',
        agentCapabilityGrantListSchema,
        dependencies,
      )
      writeSuccess(data)
    })
  agentGrant
    .command('get')
    .description('View one Agent Capability Grant as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--grant-id <id>', 'Agent Capability Grant ID')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Grant get')
      const options = z.object({
        grantId: z.uuid(),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const data = await humanQuery(
        options.profile,
        'agent.grant.get',
        `/api/agent/v1/grants/${encodeURIComponent(options.grantId)}`,
        agentCapabilityGrantViewSchema,
        dependencies,
      )
      writeSuccess(data)
    })
  agentGrant
    .command('create')
    .description('Mint a role-bound task token as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--agent-client-id <id>', 'Agent Client ID')
    .requiredOption('--practitioner-role-id <id>', 'Practitioner Role ID')
    .requiredOption('--idempotency-key <key>', 'Stable key for this control-plane intent')
    .addOption(
      new Option('--purpose <purpose>', 'Grant purpose')
        .choices([...agentCapabilityGrantPurposeSchema.options])
        .default('assist'),
    )
    .addOption(
      new Option('--operation <id>', 'Allowed HIS operation (repeatable)')
        .argParser(collect)
        .default([])
        .makeOptionMandatory(),
    )
    .addOption(
      new Option('--propose-operation <id>', 'Allowed Tier-2 HIS operation for agent-action.propose (repeatable)')
        .argParser(collect)
        .default([]),
    )
    .addOption(
      new Option('--ttl-seconds <seconds>', 'Grant lifetime in seconds')
        .argParser(parseNumber)
        .makeOptionMandatory(),
    )
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Grant create')
      const options = z.object({
        agentClientId: z.string(),
        idempotencyKey: z.string().min(8).max(128),
        operation: z.array(z.string()),
        practitionerRoleId: z.string(),
        profile: z.string().min(1),
        proposeOperation: z.array(z.string()),
        purpose: agentCapabilityGrantPurposeSchema,
        ttlSeconds: z.number(),
      }).parse(invoked.opts())
      for (const operationId of options.operation) getHisOperation(operationId)
      for (const operationId of options.proposeOperation) getHisOperation(operationId)
      const input = createAgentCapabilityGrantInputSchema.parse({
        agentClientId: options.agentClientId,
        operationIds: options.operation,
        ...(options.proposeOperation.length > 0
          ? { proposeOperationIds: options.proposeOperation }
          : {}),
        practitionerRoleId: options.practitionerRoleId,
        purpose: options.purpose,
        ttlSeconds: options.ttlSeconds,
      })
      const data = await humanMutation(
        options.profile,
        'agent.grant.create',
        '/api/agent/v1/grants',
        input,
        agentCapabilityGrantSchema,
        dependencies,
        options.idempotencyKey,
      )
      writeSuccess(data)
    })
  agentGrant
    .command('revoke')
    .description('Revoke an Agent Capability Grant as a human administrator')
    .requiredOption('--profile <name>', 'Human administrator profile')
    .requiredOption('--grant-id <id>', 'Agent Capability Grant ID')
    .requiredOption('--idempotency-key <key>', 'Stable key for this control-plane intent')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'Agent Grant revoke')
      const options = z.object({
        grantId: z.uuid(),
        idempotencyKey: z.string().min(8).max(128),
        profile: z.string().min(1),
      }).parse(invoked.opts())
      const data = await humanMutation(
        options.profile,
        'agent.grant.revoke',
        `/api/agent/v1/grants/${encodeURIComponent(options.grantId)}/actions/revoke`,
        {},
        revokedAgentCapabilityGrantSchema,
        dependencies,
        options.idempotencyKey,
      )
      writeSuccess(data)
    })
  operations
    .command('schema')
    .description('Show the machine-readable contract for one HIS operation')
    .argument('<operation-id>')
    .option('--profile <name>', 'Validate operation availability against a connected server profile')
    .action(async (...args: unknown[]) => {
      const operationId = String(args[0])
      const invoked = actionCommand(args, 'operations schema')
      const rawProfile = invoked.opts().profile
      const profile = typeof rawProfile === 'string' ? z.string().min(1).parse(rawProfile) : undefined
      const operation = getHisOperation(operationId)
      const liveDiscovery = await resolveActiveOperations(profile)
      if (liveDiscovery !== undefined && !liveDiscovery.operations.some(item => item.id === operation.id)) {
        if (operation.ownerModule !== 'kernel' && !liveDiscovery.bootedModules.includes(operation.ownerModule)) {
          throw new CliProblem(3, {
            code: 'MODULE_DISABLED',
            message: `Operation ${operation.id} is unavailable because its owning module "${operation.ownerModule}" is disabled`,
            operationId: operation.id,
            outcome: 'definitely_not_sent',
            retryable: false,
            type: 'authorization',
          })
        }
        if (!(operation.worlds as readonly string[]).includes(liveDiscovery.worldMode)) {
          throw new CliProblem(3, {
            code: 'OPERATION_WORLD_NOT_ALLOWED',
            message: `Operation ${operation.id} is not allowed in world "${liveDiscovery.worldMode}"`,
            operationId: operation.id,
            outcome: 'definitely_not_sent',
            retryable: false,
            type: 'authorization',
          })
        }
        throw new CliProblem(3, {
          code: 'OPERATION_NOT_ALLOWED',
          message: `Operation ${operation.id} is not allowed for the active caller`,
          operationId: operation.id,
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'authorization',
        })
      }
      writeSuccess({ operation: operationSchema(operation) })
    })

  registerDataCommands(program, {
    humanQuery: (profileName, operationId, path, schema) => humanQuery(
      profileName,
      operationId,
      path,
      schema,
      dependencies,
    ),
    humanMutation: (profileName, operationId, path, body, schema) => humanMutation(
      profileName,
      operationId,
      path,
      body,
      schema,
      dependencies,
    ),
    writeSuccess,
  })

  for (const operation of listHisOperations()) {
    registerOperation(program, operation, writeSuccess, dependencies)
  }

  return program
}

export async function runCli(
  argv: readonly string[],
  io: CliIO,
  dependencies?: CliDependencies,
): Promise<number> {
  const program = createCliProgram(io, dependencies)
  try {
    await program.parseAsync([...argv], { from: 'user' })
    return 0
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
        return 0
      }
      writeError(io.stderr, {
        code: 'invalid_command',
        message: error.message,
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      })
      return 2
    }
    if (error instanceof CliProblem) {
      writeError(io.stderr, error.problem)
      return error.exitCode
    }
    if (error instanceof HttpOperationError) {
      writeError(io.stderr, error.problem)
      return error.exitCode
    }
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]
      writeError(io.stderr, {
        code: 'invalid_input',
        message: issue?.message ?? 'The operation input is invalid',
        outcome: 'definitely_not_sent',
        ...(issue === undefined || issue.path.length === 0
          ? {}
          : { param: issue.path.join('.') }),
        retryable: false,
        type: 'validation',
      })
      return 2
    }
    writeError(io.stderr, {
      code: 'cli_failure',
      message: 'ClinMesh CLI could not complete the request',
      outcome: 'definitely_not_sent',
      retryable: false,
      type: 'internal',
    })
    return 1
  }
}
