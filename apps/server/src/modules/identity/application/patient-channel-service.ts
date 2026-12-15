import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  patientSessionSchema,
  type PatientChannelScope,
  type PatientChannelScopeKind,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryDataSchema } from '@clinmesh/contracts/patient-channel-issue'
import type { ActorContext, UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import { PatientChannelRepository } from '../infra/patient-channel-repository.ts'
import {
  createPatientChannelAuditActor,
  type PatientChannelExchangeResult,
  type PatientChannelPort,
  type PatientChannelResolver,
  type PatientChannelSession,
  type PatientChannelTarget,
} from '../ports.ts'

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')
const randomCredential = (): string => randomBytes(32).toString('base64url')

function isDeceased(patient: Record<string, unknown>): boolean {
  return patient.deceasedBoolean === true || Boolean(patient.deceasedDateTime)
}

function invalid(): never {
  throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
}

function denied(): never {
  throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
}

function limited(): never {
  throw new IdentityError('PATIENT_CHANNEL_RATE_LIMITED', '请求过于频繁或已达到会话上限')
}

export interface PatientChannelServiceOptions {
  readonly unit: UnitOfWork
  readonly publicOrigin?: string | undefined
  readonly now?: () => Date
  readonly virtualTimeForEpoch?: (scope: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }) => string | undefined
}

export class PatientChannelService implements PatientChannelPort {
  readonly #resolvers = new Map<PatientChannelScopeKind, PatientChannelResolver>()
  readonly #repository: PatientChannelRepository
  readonly #unit: UnitOfWork
  readonly #publicOrigin: string | undefined
  readonly #now: () => Date
  readonly #virtualTimeForEpoch: PatientChannelServiceOptions['virtualTimeForEpoch']
  readonly #rates = new Map<string, number>()
  #minute = 0

  constructor(options: PatientChannelServiceOptions) {
    this.#unit = options.unit
    this.#publicOrigin = options.publicOrigin
    this.#now = options.now ?? (() => new Date())
    this.#virtualTimeForEpoch = options.virtualTimeForEpoch
    this.#repository = new PatientChannelRepository(options.unit.database)
  }

  #limit(key: string, maximum: number): void {
    const minute = Math.floor(this.#now().getTime() / 60_000)
    if (minute !== this.#minute) {
      this.#rates.clear()
      this.#minute = minute
    }
    const count = this.#rates.get(key) ?? 0
    if (count >= maximum || (count === 0 && this.#rates.size >= 50_000)) {
      limited()
    }
    this.#rates.set(key, count + 1)
  }

  registerResolver(kind: PatientChannelScopeKind, resolve: PatientChannelResolver): void {
    if (this.#resolvers.has(kind)) {
      throw new Error(`Duplicate patient channel resolver: ${kind}`)
    }
    this.#resolvers.set(kind, resolve)
  }

  unregisterResolver(kind: PatientChannelScopeKind): void {
    this.#resolvers.delete(kind)
  }

  #subject(target: PatientChannelTarget, issuer?: ActorContext) {
    const { workspaceId, epoch, scopeKind } = target
    const ws = this.#unit.workspaces.getWorkspaceState(workspaceId)
    if (ws?.activeEpoch !== epoch) return undefined
    const scenarioRunId = this.#unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
    if (scenarioRunId === undefined) return undefined
    const resolved = this.#resolvers.get(scopeKind)?.(target, issuer)
    if (resolved === undefined || (issuer !== undefined && !resolved.canIssue)) return undefined
    const patient = this.#unit.fhir.tryRead({ workspaceId, epoch }, 'Patient', resolved.patientId)
    if (patient === undefined || patient.active === false || isDeceased(patient)) return undefined
    const nowIso = this.#virtualTimeForEpoch?.({ workspaceId, epoch, scenarioRunId }) ?? this.#now().toISOString()
    if (!resolved.visitDate) return undefined
    const expiresAt = new Date(Date.parse(`${resolved.visitDate}T00:00:00+08:00`) + 86_400_000).toISOString()
    if (Date.parse(nowIso) >= Date.parse(expiresAt)) return undefined
    return { ...resolved, scenarioRunId, now: nowIso, expiresAt }
  }

  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string) {
    let entryToken: string | undefined
    const receipt = this.#unit.commands.execute({
      context: actor,
      operation: 'identity.patient-channel.entry.issue',
      idempotencyKey,
      expectedVersions: {},
      contextRequirement: 'active',
      input,
      dataSchema: issueEntryDataSchema,
      authorize: () => {
        if (actor.agentGrantId !== undefined || actor.actorId.startsWith('system:')) {
          denied()
        }
      },
    }, () => {
      const { workspaceId, epoch } = actor
      const subject = this.#subject({ ...input, workspaceId, epoch }, actor) ?? denied()
      const sessionId = randomUUID()
      entryToken = randomCredential()
      this.#repository.replace(
        { workspaceId, epoch, patientId: subject.patientId, ...input },
        sessionId,
        sha256Hex(entryToken),
        subject.now,
        subject.expiresAt,
      )
      return {
        data: { sessionId, expiresAt: subject.expiresAt },
        effects: [{ kind: 'created' as const, reference: `PatientChannelSession/${sessionId}`, versionId: '1' }],
      }
    })
    if (entryToken === undefined) return receipt
    const entryPath = `/p/previsit#${entryToken}`
    const entryUrl = this.#publicOrigin === undefined
      ? undefined
      : new URL(entryPath, this.#publicOrigin).toString()
    return {
      ...receipt,
      entryToken,
      entryPath,
      ...(entryUrl === undefined ? {} : { entryUrl }),
    }
  }

  #lookup(secret: string, kind: 'entry' | 'cookie') {
    if (!secret) invalid()
    const session = this.#repository.find(sha256Hex(secret), kind) ?? invalid()
    const subject = this.#subject(session) ?? invalid()
    if (Date.parse(subject.now) >= Date.parse(session.expiresAt) || subject.patientId !== session.patientId) {
      invalid()
    }
    return { session, subject }
  }

  exchange(entryToken: string, source: string): PatientChannelExchangeResult {
    this.#limit(`source:${source}`, 60)
    this.#limit(`credential:${sha256Hex(entryToken)}`, 6)
    return this.#unit.runInTransaction(() => {
      const { session, subject } = this.#lookup(entryToken, 'entry')
      const cookie = randomCredential()
      const { scopeKind, scopeId, expiresAt } = session
      if (!this.#repository.exchange(sha256Hex(entryToken), sha256Hex(cookie), subject.now)) {
        invalid()
      }
      this.#unit.commands.recordAuditEvent(
        createPatientChannelAuditActor({
          workspaceId: session.workspaceId,
          epoch: session.epoch,
          scenarioRunId: subject.scenarioRunId,
        }),
        'identity.patient-channel.entry.exchange',
        { sessionId: session.sessionId, scopeKind, scopeId },
        'success',
        {
          action: 'E',
          entityReference: `PatientChannelSession/${session.sessionId}`,
          entityRole: 'patient-channel-session',
        },
      )
      return {
        cookie,
        pageId: session.sessionId,
        data: patientSessionSchema.parse({ scopeKind, scopeId, expiresAt }),
      }
    })
  }

  authenticate(cookie: string, pageId: string, usage?: 'write'): PatientChannelSession {
    const { session, subject } = this.#lookup(cookie, 'cookie')
    if (!pageId || pageId !== session.sessionId) denied()
    if (usage === 'write') {
      this.#limit(`write:${session.sessionId}`, 30)
      if (!this.#repository.consumeWrite(session)) limited()
    }
    return {
      workspaceId: session.workspaceId,
      epoch: session.epoch,
      scenarioRunId: subject.scenarioRunId,
      patientId: session.patientId,
      scopeKind: session.scopeKind,
      scopeId: session.scopeId,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      departmentId: subject.departmentId,
      visitDate: subject.visitDate,
      now: subject.now,
    }
  }
}
