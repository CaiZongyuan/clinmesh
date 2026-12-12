import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { patientSessionSchema, type PatientChannelScope } from '@clinmesh/contracts/patient-channel'
import { PatientChannelRepository, type StoredSession } from '../infra/patient-channel-repository.ts'
import { issueEntryDataSchema } from '@clinmesh/contracts/patient-channel-issue'
import { resolveActorKind, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import type { PatientChannelBinding, PatientChannelPort, PatientChannelResolver, PatientChannelTarget } from '../ports.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const credential = () => randomBytes(32).toString('base64url')

function invalid(): never {
  throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
}
function failed(): never {
  throw new IdentityError('PATIENT_CHANNEL_VERIFICATION_FAILED', '身份核对失败或已锁定')
}
function denied(): never {
  throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
}

function limited(): never {
  throw new IdentityError('PATIENT_CHANNEL_RATE_LIMITED', '请求过于频繁或已达到会话上限')
}
export class PatientChannelService implements PatientChannelPort {
  readonly #resolvers = new Map<PatientChannelScope['scopeKind'], PatientChannelResolver>()
  readonly #repository: PatientChannelRepository
  readonly #rates = new Map<string, number>()
  #minute = 0

  constructor(private readonly unit: UnitOfWork) {
    this.#repository = new PatientChannelRepository(unit.database)
  }

  #limit(key: string, maximum: number) {
    const minute = Math.floor(Date.now() / 60_000)
    if (minute !== this.#minute) {
      this.#rates.clear()
      this.#minute = minute
    }
    const count = this.#rates.get(key) ?? 0
    if (count >= maximum || (count === 0 && this.#rates.size >= 50_000)) limited()
    this.#rates.set(key, count + 1)
  }

  #limitVerification(source: string, secret: string) {
    this.#limit(`source:${source}`, 60)
    this.#limit(`credential:${hash(secret)}`, 6)
  }

  registerResolver(kind: PatientChannelScope['scopeKind'], resolve: PatientChannelResolver) {
    if (this.#resolvers.has(kind)) throw new Error(`Duplicate patient channel resolver: ${kind}`)
    this.#resolvers.set(kind, resolve)
  }

  #subject(target: PatientChannelTarget, issuer?: ActorContext) {
    const { workspaceId, epoch, scopeKind } = target
    const ws = this.unit.workspaces.getWorkspaceState(workspaceId)
    if (ws?.activeEpoch !== epoch || (scopeKind === 'roleplay' && ws.worldMode !== 'sandbox')) return
    const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
    if (!scenarioRunId) return
    const context = { workspaceId, epoch, scenarioRunId }
    const at = this.unit.businessClock.tryNow(context)
    const object = this.#resolvers.get(scopeKind)?.(target, issuer)
    if (!at || !object || (issuer && !object.canIssue)) return
    const patient = this.unit.fhir.forModule('identity').tryRead(context, 'Patient', object.patientId)
    if (!patient || patient.active === false || patient.deceasedBoolean === true || patient.deceasedDateTime) return
    const now = new Date(at).toISOString()
    if (scopeKind === 'previsit' && !object.visitDate) return
    const expiresAt = scopeKind === 'previsit'
      ? new Date(Date.parse(`${object.visitDate}T00:00:00+08:00`) + 86_400_000).toISOString()
      : new Date(Date.parse(now) + 7 * 86_400_000).toISOString()
    if (now >= expiresAt) return
    return { ...object, now, expiresAt, secure: ws.worldMode === 'live', birthDate: patient.birthDate }
  }

  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string) {
    let entryToken: string | undefined
    const receipt = this.unit.commands.execute({
      context: actor, operation: 'identity.patient-channel.entry.issue', idempotencyKey, expectedVersions: {},
      input, dataSchema: issueEntryDataSchema, authorize: () => {
        if (resolveActorKind(actor) !== 'human') denied()
      },
    }, () => {
      const { workspaceId, epoch } = actor
      const subject = this.#subject({ ...input, workspaceId, epoch }, actor) ?? denied()
      const sessionId = randomUUID()
      entryToken = credential()
      const binding = { workspaceId, epoch, patientId: subject.patientId, ...input }
      if (!this.#repository.replace(binding, sessionId, hash(entryToken), subject.now, subject.expiresAt)) failed()
      return { data: { sessionId, expiresAt: subject.expiresAt },
        effects: [{ kind: 'created', reference: `PatientChannelSession/${sessionId}`, versionId: '1' }] }
    })
    return entryToken ? { ...receipt, entryToken } : receipt
  }

  #lookup(secret: string, kind: 'entry' | 'cookie') {
    const session = this.#repository.find(hash(secret), kind) ?? invalid()
    const subject = this.#subject(session) ?? invalid()
    if (subject.now >= session.expiresAt || subject.patientId !== session.patientId) invalid()
    if (session.lockedAt) failed()
    return { session, subject }
  }

  #matches(session: StoredSession, now: string, expected: unknown, supplied?: string) {
    if (supplied && z.iso.date().safeParse(supplied).success && expected === supplied) return true
    this.#repository.recordFailure(session, now)
    return false
  }

  authenticate(cookie: string, expected?: PatientChannelBinding, usage?: 'write' | 'upload') {
    const { session, subject } = this.#lookup(cookie, 'cookie')
    const { workspaceId, epoch, patientId, scopeKind, scopeId, sessionId, expiresAt } = session
    if (expected && (expected.workspaceId !== workspaceId || expected.epoch !== epoch || expected.patientId !== patientId
      || expected.scopeKind !== scopeKind || expected.scopeId !== scopeId)) denied()
    if (usage) {
      this.#limit(`${usage}:${sessionId}`, usage === 'upload' ? 4 : 30)
      if (!this.#repository.consume(session, usage)) limited()
    }
    const verified = !!session.verifiedAt && (scopeKind !== 'previsit' || subject.revisit === true)
    return { workspaceId, epoch, patientId, scopeKind, scopeId, sessionId, expiresAt, verified }
  }

  revokePatient(target: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>) {
    this.#repository.revoke(target, this.unit.businessClock.now(target))
  }

  verify(cookie: string, birthDate: string, source: string) {
    this.#limitVerification(source, cookie)
    const response = this.unit.runInTransaction(() => {
      const { session, subject } = this.#lookup(cookie, 'cookie')
      const { scopeKind, scopeId, expiresAt } = session
      if (scopeKind !== 'previsit' || !subject.revisit) denied()
      if (!session.verifiedAt) {
        if (!this.#matches(session, subject.now, subject.birthDate, birthDate)) return undefined
        this.#repository.verify(hash(cookie), subject.now)
      }
      return patientSessionSchema.parse({ scopeKind, scopeId, expiresAt, verified: true })
    })
    return response ?? failed()
  }

  exchange(entryToken: string, source: string, birthDate?: string) {
    this.#limitVerification(source, entryToken)
    const response = this.unit.runInTransaction(() => {
      const { session, subject } = this.#lookup(entryToken, 'entry')
      const required = session.scopeKind === 'result' || session.scopeKind === 'followup'
      const optional = session.scopeKind === 'previsit' && subject.revisit
      if (birthDate !== undefined && !required && !optional) denied()
      const verified = required || birthDate !== undefined
      if (verified && !this.#matches(session, subject.now, subject.birthDate, birthDate)) return undefined
      const cookie = credential()
      const { scopeKind, scopeId, expiresAt } = session
      if (!this.#repository.exchange(hash(entryToken), hash(cookie), subject.now, verified)) invalid()
      return { cookie, secure: subject.secure, data: patientSessionSchema.parse({ scopeKind, scopeId, expiresAt, verified }) }
    })
    return response ?? failed()
  }
}
