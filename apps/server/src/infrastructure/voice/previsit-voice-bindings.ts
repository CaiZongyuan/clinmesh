import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { isInMemorySqlitePath } from '../sqlite/database.ts'
import type { VoiceCredentialOverrides } from './bailian-voice-config.ts'

const voiceOverrideSchema = z.strictObject({
  apiKey: z.string().min(1).max(512),
  workspace: z.string().min(1).max(128).optional(),
})

const scope = z.string().min(1).max(256)

const stateSchema = z.strictObject({
  version: z.literal(1),
  // A null entry remembers an explicit clear, so a stale workbench tab cannot re-enable the previous key.
  workspaces: z.array(z.strictObject({ workspaceId: scope, overrides: voiceOverrideSchema.nullable() })),
  sessions: z.array(z.strictObject({
    workspaceId: scope,
    sessionId: scope,
    expiresAtMs: z.int().positive(),
    overrides: voiceOverrideSchema,
  })),
})

type State = z.infer<typeof stateSchema>
type StoredVoiceOverride = z.infer<typeof voiceOverrideSchema>

function overrideFrom(raw: VoiceCredentialOverrides): StoredVoiceOverride | null {
  const apiKey = raw.apiKey?.trim() ?? ''
  if (apiKey.length === 0) return null
  const workspace = raw.workspace?.trim() ?? ''
  return voiceOverrideSchema.parse({
    apiKey,
    ...(workspace.length > 0 ? { workspace } : {}),
  })
}

export interface PrevisitVoiceStorage {
  readonly databasePath: string
  readonly authSecret: string
}

/**
 * Encrypts active workspace and QR-issued previsit Bailian voice BYOK bindings into a sidecar
 * file (`<databasePath>.previsit-voice.enc`) so server reloads preserve active voice config
 * without storing credentials inside SQLite, logs, or patient-facing responses.
 */
export class PrevisitVoiceBindings {
  readonly #file?: string
  readonly #key?: Buffer
  readonly #now: () => number
  #state: State = { version: 1, workspaces: [], sessions: [] }

  constructor(storage?: PrevisitVoiceStorage, now: () => number = () => Date.now()) {
    this.#now = now
    if (!storage || isInMemorySqlitePath(storage.databasePath)) return
    const database = resolve(storage.databasePath)
    this.#file = `${database}.previsit-voice.enc`
    this.#key = Buffer.from(hkdfSync('sha256', storage.authSecret, database, 'clinmesh/previsit-voice/v1', 32))
    if (!existsSync(this.#file)) return
    try {
      const encrypted = readFileSync(this.#file)
      const decipher = createDecipheriv('aes-256-gcm', this.#key, encrypted.subarray(0, 12))
      decipher.setAuthTag(encrypted.subarray(12, 28))
      const bytes = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()])
      this.#state = stateSchema.parse(JSON.parse(bytes.toString('utf8')))
    } catch {
      throw new Error('预问诊语音配置无法解密或校验，请检查数据库路径和 CLINMESH_AUTH_SECRET，或移走 .previsit-voice.enc 后重新配置')
    }
    this.#prune()
  }

  #commit(state: State): void {
    if (this.#file && this.#key) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.#key, nonce)
      const body = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()])
      const temp = `${this.#file}.${randomUUID()}`
      try {
        writeFileSync(temp, Buffer.concat([nonce, cipher.getAuthTag(), body]), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, this.#file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    this.#state = state
  }

  #prune(): void {
    const nowMs = this.#now()
    const sessions = this.#state.sessions.filter(item => item.expiresAtMs > nowMs)
    if (sessions.length !== this.#state.sessions.length) {
      this.#commit({ ...this.#state, sessions })
    }
  }

  hasWorkspace(workspaceId: string): boolean {
    return this.#state.workspaces.some(item => item.workspaceId === workspaceId)
  }

  setWorkspace(workspaceId: string, overrides: VoiceCredentialOverrides | null, restore = false): void {
    const stored = overrides === null ? null : overrideFrom(overrides)
    const nowMs = this.#now()
    // Manual changes supersede every older QR binding in that workspace; background restore never does.
    this.#commit({
      version: 1,
      workspaces: [
        ...this.#state.workspaces.filter(item => item.workspaceId !== workspaceId),
        { workspaceId, overrides: stored },
      ],
      sessions: this.#state.sessions.filter(item => (restore || item.workspaceId !== workspaceId) && item.expiresAtMs > nowMs),
    })
  }

  setSession(workspaceId: string, sessionId: string, expiresAtMs: number, overrides: VoiceCredentialOverrides): boolean {
    const stored = overrideFrom(overrides)
    const nowMs = this.#now()
    if (stored === null || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return false
    }
    const sessions = this.#state.sessions.filter(item => item.sessionId !== sessionId && item.expiresAtMs > nowMs)
    sessions.push({ workspaceId, sessionId, expiresAtMs, overrides: stored })
    this.#commit({ ...this.#state, sessions })
    return true
  }

  clearSession(sessionId: string): void {
    const sessions = this.#state.sessions.filter(item => item.sessionId !== sessionId)
    if (sessions.length !== this.#state.sessions.length) {
      this.#commit({ ...this.#state, sessions })
    }
  }

  resolve(workspaceId: string, sessionId?: string): VoiceCredentialOverrides | undefined {
    this.#prune()
    const session = sessionId === undefined
      ? undefined
      : this.#state.sessions.find(item => item.workspaceId === workspaceId && item.sessionId === sessionId)
    const stored = session?.overrides ?? this.#state.workspaces.find(item => item.workspaceId === workspaceId)?.overrides
    if (!stored) return undefined
    return {
      apiKey: stored.apiKey,
      ...(stored.workspace !== undefined ? { workspace: stored.workspace } : {}),
    }
  }

  close(): void {
    this.#state = { version: 1, workspaces: [], sessions: [] }
    this.#key?.fill(0)
  }
}
