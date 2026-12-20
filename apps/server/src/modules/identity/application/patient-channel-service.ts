import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { channelConsentSchema, patientSessionSchema, type PatientChannelScope } from '@clinmesh/contracts/patient-channel'
import { PatientChannelRepository, type StoredSession } from '../infra/patient-channel-repository.ts'
import { issueEntryDataSchema } from '@clinmesh/contracts/patient-channel-issue'
import { resolveActorKind, type ActorContext, type SyncTransactionResult, type UnitOfWork } from '../../../kernel/index.ts'
import { withChannelScope } from '../domain/system-principals.ts'
import { IdentityError } from '../domain/accounts.ts'
import type {
  ChannelPatient,
  ChannelConsentChange,
  FollowupChannelOperation,
  IdentityPort,
  PatientChannelBinding,
  PatientChannelPort,
  PatientChannelResolver,
  PatientChannelSession,
  PatientChannelTarget,
} from '../ports.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const credential = () => randomBytes(32).toString('base64url')

function isDeceased(patient: Record<string, unknown>) {
  return patient.deceasedBoolean === true || Boolean(patient.deceasedDateTime)
}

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
  readonly #resolvers = new Map<PatientChannelScope['scopeKind'] | 'closure-result', PatientChannelResolver>()
  readonly #repository: PatientChannelRepository
  readonly #rates = new Map<string, number>()
  #minute = 0

  constructor(private readonly unit: UnitOfWork, private readonly identity: IdentityPort) {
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

  registerResolver(kind: PatientChannelScope['scopeKind'] | 'closure-result', resolve: PatientChannelResolver) {
    if (this.#resolvers.has(kind)) throw new Error(`Duplicate patient channel resolver: ${kind}`)
    this.#resolvers.set(kind, resolve)
  }

  #subject(target: PatientChannelTarget, issuer?: ActorContext, session?: StoredSession) {
    const { workspaceId, epoch, scopeKind } = target
    const ws = this.unit.workspaces.getWorkspaceState(workspaceId)
    if (ws?.activeEpoch !== epoch || (scopeKind === 'roleplay' && ws.worldMode !== 'sandbox')) return
    const kind = scopeKind === 'result' && target.scopeId.startsWith('closure/') ? 'closure-result' : scopeKind
    const scenarioRunId = (kind === 'closure-result' || kind === 'followup')
      ? this.unit.workspaces.getCurrentScenarioRunId(workspaceId, epoch)
      : this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
    if (!scenarioRunId) return
    const context = { workspaceId, epoch, scenarioRunId }
    const at = this.unit.businessClock.tryNow(context)
    const object = this.#resolvers.get(kind)?.(target, issuer)
    if (!at || !object || (issuer && !object.canIssue)) return
    if (this.#repository.consent({ workspaceId, epoch, patientId: object.patientId }).status === 'death-closed') return
    const patient = this.unit.fhir.forModule('identity').tryRead(context, 'Patient', object.patientId)
    if (!patient || patient.active === false || isDeceased(patient)) return
    const now = new Date(at).toISOString()
    if (scopeKind === 'previsit' && !object.visitDate) return
    const expiresAt = scopeKind === 'previsit'
      ? new Date(Date.parse(`${object.visitDate}T00:00:00+08:00`) + 86_400_000).toISOString()
      : new Date(Date.parse(now) + 7 * 86_400_000).toISOString()
    if (session && scopeKind === 'previsit' && session.patientId === object.patientId) {
      if (now >= session.expiresAt || now >= expiresAt) throw new IdentityError('PATIENT_CHANNEL_ENTRY_EXPIRED', '入口已过期')
      if (object.visitEnded) throw new IdentityError('PATIENT_CHANNEL_VISIT_ENDED', '本次就诊已结束')
    }
    if (object.visitEnded || now >= expiresAt) return
    return { ...object, now, expiresAt, secure: ws.worldMode === 'live', birthDate: patient.birthDate }
  }

  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string) {
    let entryToken: string | undefined
    const isClosureResult = input.scopeKind === 'result' && input.scopeId.startsWith('closure/')
    const isFollowup = input.scopeKind === 'followup'
    const receipt = this.unit.commands.execute({
      context: actor, operation: 'identity.patient-channel.entry.issue', idempotencyKey, expectedVersions: {},
      contextRequirement: isClosureResult || isFollowup ? 'current' : 'active',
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
    if (!entryToken) return receipt
    const entryPath = isClosureResult ? '/p/results#' + entryToken
      : input.scopeKind === 'previsit' ? '/p/previsit#' + entryToken
      : input.scopeKind === 'roleplay' ? '/p/roleplay#' + entryToken
      : isFollowup ? '/p/followup#' + entryToken : undefined
    return { ...receipt, entryToken, ...(entryPath && { entryPath }) }
  }

  #lookup(secret: string, kind: 'entry' | 'cookie', page?: string) {
    const session = this.#repository.find(hash(secret), kind) ?? invalid()
    if (page !== undefined && session.sessionId !== page) denied()
    if (session.revokedAt !== null) {
      if (session.scopeKind === 'previsit' && this.#repository.findActiveSessionId(session, session.revokedAt)) {
        throw new IdentityError('PATIENT_CHANNEL_ENTRY_REPLACED', '入口已被取代')
      }
      invalid()
    }
    const subject = this.#subject(session, undefined, session) ?? invalid()
    if (subject.now >= session.expiresAt || subject.patientId !== session.patientId) invalid()
    if (session.lockedAt) failed()
    return { session, subject }
  }

  #matches(session: StoredSession, now: string, expected: unknown, supplied?: string) {
    if (supplied && z.iso.date().safeParse(supplied).success && expected === supplied) return true
    this.#repository.recordFailure(session, now)
    return false
  }

  authenticate(cookie: string, expected?: PatientChannelBinding | string, usage?: 'write' | 'upload') {
    const { session, subject } = this.#lookup(cookie, 'cookie', typeof expected === 'string' ? expected : undefined)
    const { workspaceId, epoch, patientId, scopeKind, scopeId, sessionId, expiresAt } = session
    if (typeof expected === 'object' && (expected.workspaceId !== workspaceId || expected.epoch !== epoch || expected.patientId !== patientId
      || expected.scopeKind !== scopeKind || expected.scopeId !== scopeId)) denied()
    if (usage) {
      this.#limit(`${usage}:${sessionId}`, usage === 'upload' ? 4 : 30)
      if (!this.#repository.consume(session, usage)) limited()
    }
    const verified = !!session.verifiedAt && (scopeKind !== 'previsit' || subject.revisit === true)
    return { workspaceId, epoch, patientId, scopeKind, scopeId, sessionId, expiresAt, verified,
      ...(scopeKind === 'previsit' && subject.canReplaceOwn && { canReplaceOwn: true }),
      ...(scopeKind === 'previsit' && subject.revisit && { revisit: true }) }
  }

  revokePatient(target: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>) {
    this.#repository.revoke(target, this.unit.businessClock.now(target))
  }

  withPrevisitAnswer<T>(cookie: string, page: string, execute: (raw: ActorContext, recorder: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T {
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie, page, 'write')
      if (session.scopeKind !== 'previsit' || page !== session.sessionId) denied()
      return this.#withAnswerActors(session, execute)
    }, { auditFailedCommand: true })
  }

  #withAnswerActors<T>(session: PatientChannelSession, execute: (raw: ActorContext, recorder: ActorContext, session: PatientChannelSession) => T) {
    const { workspaceId, epoch, patientId, sessionId } = session
    const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch) ?? denied()
    const context = { workspaceId, epoch, scenarioRunId }
    const answer = 'outpatient.previsit.answer'
    const record = 'outpatient.previsit.record'
    return withChannelScope(context, answer, { patientId, requestId: sessionId }, rawScope =>
      withChannelScope(context, record, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({ ...context, actorId: 'system:patient-channel',
          operation: answer, resource: 'previsit-intake', systemScope: rawScope }),
        this.identity.resolveSystemActor({ ...context, actorId: 'actor-previsit-intake-system',
          operation: record, resource: 'previsit-intake', systemScope }), session)))
  }

  withSimulatedPrevisit(actor: ActorContext, binding: PatientChannelBinding,
    execute: (raw: ActorContext, recorder: ActorContext, uploader: ActorContext, session: PatientChannelSession) => void, resumeSessionId?: string) {
    this.unit.runInTransaction(() => {
      const { workspaceId, epoch, patientId } = binding
      if (actor.workspaceId !== workspaceId || actor.epoch !== epoch || (actor.roleCode !== 'registrar' && !(actor.actorKind === 'system' && actor.actorId === 'system:simulation-registrar'))
        || binding.scopeKind !== 'previsit' || this.unit.workspaces.getWorkspaceState(workspaceId)?.worldMode !== 'sandbox'
        || actor.scenarioRunId !== this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
        || this.activeEntrySessionId(binding)) denied()
      const subject = this.#subject(binding) ?? denied()
      if (subject.patientId !== patientId) denied()
      // No exchangeable credential or persisted browser session is created.
      const sessionId = resumeSessionId ?? randomUUID()
      const session = { ...binding, sessionId, verified: false, expiresAt: subject.expiresAt }
      const context = { workspaceId, epoch, scenarioRunId: actor.scenarioRunId }
      const operation = 'clinical.document.upload'
      this.#withAnswerActors(session, (raw, recorder) =>
        withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
          execute(raw, recorder, this.identity.resolveSystemActor({ ...context, actorId: 'system:patient-channel',
            operation, resource: 'external-document', systemScope }), session)))
    }, { auditFailedCommand: true })
  }

  withPrevisitIntake<T>(cookie: string, expected: PatientChannelSession, execute: (actor: ActorContext) => SyncTransactionResult<T>): T {
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie, expected, 'write')
      if (session.scopeKind !== 'previsit' || session.sessionId !== expected.sessionId) denied()
      const { workspaceId, epoch, patientId, sessionId } = session
      const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch) ?? denied()
      const context = { workspaceId, epoch, scenarioRunId }
      const operation = 'outpatient.case.direct-intake'
      return withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({
          ...context, actorId: 'actor-previsit-intake-system', operation, resource: 'outpatient-case', systemScope,
        })))
    }, { auditFailedCommand: true })
  }

  activeEntrySessionId(target: PatientChannelBinding): string | undefined {
    const ws = this.unit.workspaces.getWorkspaceState(target.workspaceId)
    if (ws?.activeEpoch !== target.epoch) return undefined
    const scenarioRunId = target.scopeKind === 'followup' || (target.scopeKind === 'result' && target.scopeId.startsWith('closure/'))
      ? this.unit.workspaces.getCurrentScenarioRunId(target.workspaceId, target.epoch)
      : this.unit.workspaces.getActiveScenarioRunId(target.workspaceId, target.epoch)
    if (!scenarioRunId) return undefined
    const at = this.unit.businessClock.tryNow({ workspaceId: target.workspaceId, epoch: target.epoch, scenarioRunId })
    if (!at) return undefined
    return this.#repository.findActiveSessionId(target, new Date(at).toISOString())
  }

  revokeRoleplay(target: PatientChannelTarget) {
    this.#repository.revokeRoleplay(target.workspaceId, target.epoch, target.scopeId, this.unit.businessClock.now(target))
  }

  withRoleplayAnswer<T>(cookie: string, page: string, execute: (actor: ActorContext, session: PatientChannelSession, consume: () => void) => SyncTransactionResult<T>): T {
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie)
      if (session.scopeKind !== 'roleplay' || session.sessionId !== page) denied()
      const { workspaceId, epoch, patientId, sessionId } = session
      const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch) ?? denied()
      const context = { workspaceId, epoch, scenarioRunId }
      const operation = 'consultation.roleplay.answer'
      return withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({ ...context, actorId: 'system:patient-channel',
          operation, resource: 'consultation', systemScope }), session, () => { this.authenticate(cookie, session, 'write') }))
    })
  }

  withClosureResult<T>(cookie: string, operation: 'longitudinal.result.read' | 'longitudinal.result.confirm', execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T {
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie, undefined, operation === 'longitudinal.result.confirm' ? 'write' : undefined)
      if (!session.verified || session.scopeKind !== 'result' || !session.scopeId.startsWith('closure/')) denied()
      const { workspaceId, epoch, patientId, sessionId } = session
      const scenarioRunId = this.unit.workspaces.getCurrentScenarioRunId(workspaceId, epoch) ?? denied()
      const context = { workspaceId, epoch, scenarioRunId }
      return withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({ ...context, actorId: 'system:patient-channel',
          operation, resource: 'diagnostic-closure', systemScope }), session))
    }, { auditFailedCommand: true })
  }

  withFollowup<T>(cookie: string, operation: FollowupChannelOperation, execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T {
    const resource = operation === 'longitudinal.followup.consent'
      ? 'patient-channel-consent'
      : operation === 'longitudinal.followup.withdraw-plan'
        ? 'care-plan'
        : 'care-work-item'
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie, undefined, operation === 'longitudinal.followup.read' ? undefined : 'write')
      if (!session.verified || session.scopeKind !== 'followup') denied()
      const { workspaceId, epoch, patientId, sessionId } = session
      const scenarioRunId = this.unit.workspaces.getCurrentScenarioRunId(workspaceId, epoch) ?? denied()
      const context = { workspaceId, epoch, scenarioRunId }
      return withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({
          ...context,
          actorId: 'system:patient-channel',
          operation,
          resource,
          systemScope,
        }), session))
    }, { auditFailedCommand: true })
  }

  withDocumentUpload<T>(cookie: string, page: string, execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T {
    return this.unit.runInTransaction<T>(() => {
      const session = this.authenticate(cookie, page)
      if (session.scopeKind !== 'previsit' || session.sessionId !== page) denied()
      const { workspaceId, epoch, patientId, sessionId } = session
      const scenarioRunId = this.unit.workspaces.getActiveScenarioRunId(workspaceId, epoch) ?? denied()
      const context = { workspaceId, epoch, scenarioRunId }
      const operation = 'clinical.document.upload'
      return withChannelScope(context, operation, { patientId, requestId: sessionId }, systemScope =>
        execute(this.identity.resolveSystemActor({ ...context, actorId: 'system:patient-channel',
          operation, resource: 'external-document', systemScope }), session))
    })
  }

  optOut(cookie: string) {
    return this.unit.runInTransaction(() => {
      const session = this.authenticate(cookie, undefined, 'write')
      if (session.scopeKind === 'roleplay') denied()
      return this.#change(session, { status: 'opted-out', sessionId: session.sessionId })
    }, { auditFailedCommand: true })
  }

  changeConsent(patient: ChannelPatient, change: ChannelConsentChange) {
    const expectedVersion = z.int().nonnegative()
    const input = z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('consented'), basis: z.string().trim().min(1).max(256), expectedVersion }),
      z.strictObject({ status: z.literal('pending'), expectedVersion }),
    ]).parse(change)
    this.unit.runInTransaction(() => this.#change(patient, input), { auditFailedCommand: true })
  }

  closeForDeath(patient: ChannelPatient) {
    this.unit.runInTransaction(() => this.#change(patient, { status: 'death-closed' }), { auditFailedCommand: true })
  }

  #patient({ workspaceId, epoch, patientId }: ChannelPatient) {
    if (this.unit.workspaces.getWorkspaceState(workspaceId)?.activeEpoch !== epoch) denied()
    return this.unit.fhir.forModule('identity').tryRead({ workspaceId, epoch }, 'Patient', patientId) ?? denied()
  }

  consentState(patient: ChannelPatient) {
    this.#patient(patient)
    const { status, version } = this.#repository.consent(patient)
    return { status, version }
  }

  assertAutomaticOutbound(patient: ChannelPatient) {
    const { status, basis } = this.#repository.consent(patient)
    if (status === 'opted-out') throw new IdentityError('PATIENT_CHANNEL_OPTED_OUT', '患者已全渠道退订')
    const resource = this.#patient(patient)
    if (status === 'death-closed' || isDeceased(resource)) {
      throw new IdentityError('PATIENT_CHANNEL_DEATH_CLOSED', '患者通道已关闭')
    }
    if (status !== 'consented' || !basis || resource.active === false) {
      throw new IdentityError('PATIENT_CHANNEL_CONSENT_REQUIRED', '缺少有效通道授权')
    }
  }

  #change(patient: ChannelPatient, change: ChannelConsentChange | { status: 'opted-out'; sessionId: string } | { status: 'death-closed' }) {
    const { workspaceId, epoch, patientId } = patient
    const resource = this.#patient(patient)
    const current = this.#repository.consent(patient)
    const { status } = change
    if (status !== 'death-closed' && (current.status === 'death-closed' || isDeceased(resource))) {
      throw new IdentityError('PATIENT_CHANNEL_DEATH_CLOSED', '患者通道已关闭')
    }
    if ('expectedVersion' in change && change.expectedVersion !== current.version) {
      throw new IdentityError('PATIENT_CHANNEL_CONSENT_CONFLICT', '患者授权状态已变化')
    }
    const basis = status === 'consented' ? change.basis : current.basis
    const data = channelConsentSchema.parse({ status })
    if (current.status === status && current.basis === basis) return data
    const operation = status === 'opted-out' ? 'identity.patient-channel.opt-out'
      : status === 'death-closed' ? 'identity.patient-channel.close-for-death' : 'identity.patient-channel.change-consent'
    const requestId = status === 'opted-out' ? change.sessionId : hash(JSON.stringify([patientId, current.version, operation]))
    const scenarioRunId = this.unit.workspaces.getCurrentScenarioRunId(workspaceId, epoch) ?? denied()
    const context = { workspaceId, epoch, scenarioRunId }
    return withChannelScope(context, operation, { patientId, requestId }, systemScope => {
      const actor = this.identity.resolveSystemActor({
        ...context, actorId: 'system:patient-channel', operation, resource: 'patient-channel-consent', systemScope,
      })
      return this.unit.commands.execute({
        context: actor, contextRequirement: 'current', operation, idempotencyKey: hash(JSON.stringify([requestId, current.version])),
        input: { patientId, change }, expectedVersions: {}, dataSchema: z.strictObject(channelConsentSchema.shape),
      }, () => {
        const now = this.unit.businessClock.now(actor)
        this.#repository.saveConsent(patient, status, basis, now)
        const fhir = this.unit.fhir.forModule('identity')
        const projection = {
          resourceType: 'Consent' as const, id: patientId,
          status: status === 'consented' ? 'active' : status === 'pending' ? 'draft' : 'inactive',
          decision: status === 'consented' ? 'permit' : 'deny',
          category: [{ text: '患者通道自动外发' }],
          subject: { reference: `Patient/${patientId}` },
          extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/channel-consent-status', valueCode: status }],
          ...(basis && { sourceReference: [{ identifier: { value: basis } }] }),
        }
        if (current.version) fhir.updateProjection(actor, projection, String(current.version))
        else fhir.createProjection(actor, projection)
        if (status === 'death-closed') this.revokePatient(patient)
        return { data, effects: [{ kind: current.version ? 'updated' : 'created',
          reference: `Consent/${patientId}`, versionId: String(current.version + 1) }] }
      }).data
    })
  }

  consent(cookie: string) {
    const session = this.authenticate(cookie)
    if (session.scopeKind === 'roleplay') denied()
    const { status } = this.#repository.consent(session)
    return channelConsentSchema.parse({ status })
  }

  verify(cookie: string, birthDate: string, source: string, page?: string) {
    this.#limitVerification(source, cookie)
    const response = this.unit.runInTransaction(() => {
      const { session, subject } = this.#lookup(cookie, 'cookie', page)
      const { scopeKind, scopeId, expiresAt } = session
      if (scopeKind !== 'previsit' || !subject.revisit || (page !== undefined && page !== session.sessionId)) denied()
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
      return { cookie, pageId: session.sessionId, secure: subject.secure, data: patientSessionSchema.parse({ scopeKind, scopeId, expiresAt, verified }) }
    })
    return response ?? failed()
  }
}
