import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  LLM_RUNTIME_HEADERS, llmModeSchema, llmProviderKindSchema, llmReasoningEffortSchema, llmThinkingModeSchema,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'
import { isInMemorySqlitePath } from '../sqlite/database.ts'
import type { ParsedLlmHeaders } from './byok-provider-resolver.ts'

const selectionSchema = z.strictObject({
  mode: llmModeSchema.optional(),
  provider: llmProviderKindSchema.optional(),
  localProviderId: z.string().min(1).max(256).optional(),
  baseUrl: z.string().min(1).max(2048).optional(),
  modelId: z.string().min(1).max(256).optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  reasoningEffort: llmReasoningEffortSchema.optional(),
  thinkingMode: llmThinkingModeSchema.optional(),
})
const scope = z.string().min(1).max(256)
const stateSchema = z.strictObject({
  version: z.literal(1),
  // A null selection remembers an explicit clear, so a stale tab cannot restore the previous model.
  workspaces: z.array(z.strictObject({ workspaceId: scope, selection: selectionSchema.nullable() })),
  sessions: z.array(z.strictObject({
    workspaceId: scope, sessionId: scope, expiresAtMs: z.int().positive(), selection: selectionSchema,
  })),
})
type State = z.infer<typeof stateSchema>
type Selection = z.infer<typeof selectionSchema>

function selectionFrom(parsed: ParsedLlmHeaders): Selection {
  // Only retain the user-supplied model fields. Never serialize a resolved CLI runtime or server credential.
  const fields = { ...parsed }
  if (fields.mode === 'local' || fields.mode === 'mock' || fields.provider === 'mock') {
    delete fields.apiKey
    delete fields.baseUrl
  }
  const checked = selectionSchema.safeParse(fields)
  if (!checked.success) {
    throw Object.assign(new Error('预问诊模型配置格式不正确'), { code: 'INVALID_INPUT' })
  }
  return checked.data
}

export interface PrevisitModelStorage {
  readonly databasePath: string
  readonly authSecret: string
}

export class PrevisitModelBindings {
  readonly #file?: string
  readonly #key?: Buffer
  #state: State = { version: 1, workspaces: [], sessions: [] }

  constructor(storage?: PrevisitModelStorage) {
    if (!storage || isInMemorySqlitePath(storage.databasePath)) return
    const database = resolve(storage.databasePath)
    this.#file = database + '.previsit-models.enc'
    this.#key = Buffer.from(hkdfSync('sha256', storage.authSecret, database, 'clinmesh/previsit-models/v1', 32))
    if (!existsSync(this.#file)) return
    try {
      const encrypted = readFileSync(this.#file)
      const decipher = createDecipheriv('aes-256-gcm', this.#key, encrypted.subarray(0, 12))
      decipher.setAuthTag(encrypted.subarray(12, 28))
      const bytes = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()])
      this.#state = stateSchema.parse(JSON.parse(bytes.toString('utf8')))
    } catch {
      throw new Error('预问诊模型配置无法解密或校验，请检查数据库路径和 CLINMESH_AUTH_SECRET，或移走 .previsit-models.enc 后重新配置')
    }
    this.#prune()
  }

  #commit(state: State) {
    if (this.#file && this.#key) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.#key, nonce)
      const body = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()])
      const temp = this.#file + '.' + randomUUID()
      try {
        writeFileSync(temp, Buffer.concat([nonce, cipher.getAuthTag(), body]), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, this.#file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    this.#state = state
  }

  #prune() {
    const now = Date.now()
    const sessions = this.#state.sessions.filter(item => item.expiresAtMs > now)
    if (sessions.length !== this.#state.sessions.length) this.#commit({ ...this.#state, sessions })
  }

  hasWorkspace(workspaceId: string) {
    return this.#state.workspaces.some(item => item.workspaceId === workspaceId)
  }

  setWorkspace(workspaceId: string, parsed: ParsedLlmHeaders | null, restore = false) {
    const selection = parsed ? selectionFrom(parsed) : null
    // A manual change supersedes every older QR binding in that workspace. Background recovery never does.
    this.#commit({
      version: 1,
      workspaces: [...this.#state.workspaces.filter(item => item.workspaceId !== workspaceId), { workspaceId, selection }],
      sessions: this.#state.sessions.filter(item => (restore || item.workspaceId !== workspaceId) && item.expiresAtMs > Date.now()),
    })
  }

  setSession(workspaceId: string, sessionId: string, expiresAtMs: number, parsed: ParsedLlmHeaders) {
    const sessions = this.#state.sessions.filter(item => item.sessionId !== sessionId && item.expiresAtMs > Date.now())
    sessions.push({ workspaceId, sessionId, expiresAtMs, selection: selectionFrom(parsed) })
    this.#commit({ ...this.#state, sessions })
  }

  clearSession(sessionId: string) {
    const sessions = this.#state.sessions.filter(item => item.sessionId !== sessionId)
    if (sessions.length !== this.#state.sessions.length) this.#commit({ ...this.#state, sessions })
  }

  resolve(workspaceId: string, sessionId?: string): Headers | null {
    this.#prune()
    const session = this.#state.sessions.find(item => item.workspaceId === workspaceId && item.sessionId === sessionId)
    const selection = session?.selection ?? this.#state.workspaces.find(item => item.workspaceId === workspaceId)?.selection
    if (!selection) return null
    const headers = new Headers()
    for (const key of Object.keys(selection) as Array<keyof Selection>) {
      const value = selection[key]
      if (value !== undefined) headers.set(LLM_RUNTIME_HEADERS[key === 'localProviderId' ? 'localProvider' : key], value)
    }
    return headers
  }

  collectSecrets(secrets: Set<string>) {
    for (const { selection } of [...this.#state.workspaces, ...this.#state.sessions]) {
      const key = selection?.apiKey
      if (key && key.length >= 4) secrets.add(key)
    }
  }

  close() {
    this.#state = { version: 1, workspaces: [], sessions: [] }
    this.#key?.fill(0)
  }
}
