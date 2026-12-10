import type { CareTeamSubjectKind } from '@clinmesh/contracts/care-team'
import {
  ClinicalRequestContextRepository,
  SQL_FALSE,
  SQL_TRUE,
  combineSqlPredicatesAnd,
  combineSqlPredicatesOr,
  buildPatientToSubjectTaskSqlPredicate,
  resolveActorKind,
  type ActorContext,
  type BusinessClock,
  type ClinMeshDatabase,
  type FhirRepository,
  type PatientSqlColumnRefs,
  type SqlPredicate,
  type SubjectSqlColumnRefs,
  type SubjectTaskContextBridge,
} from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import {
  AccessJudgmentRepository,
  type AccessAssignmentRow,
} from '../infra/access-judgment-repository.ts'
import type {
  AccessJudgmentPort,
  AccessTaskContributor,
  AdminTaskScope,
  PatientAccessDecision,
  SubjectAccessDecision,
} from '../ports.ts'

const CLINICAL_OUTPATIENT_UNIT_POOL_ROLES = new Set(['outpatient-doctor'])
const CLINICAL_INPATIENT_UNIT_POOL_ROLES = new Set(['inpatient-doctor', 'ward-nurse'])
const CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES = new Set(['outpatient-doctor', 'followup-nurse'])
const PERSONAL_CARE_TEAM_ROLES = new Set([
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'followup-nurse',
])

function isLongitudinalSubjectKind(
  subjectKind: CareTeamSubjectKind | undefined,
): subjectKind is 'diagnostic-closure' | 'care-plan' | 'patient' {
  return subjectKind === 'diagnostic-closure'
    || subjectKind === 'care-plan'
    || subjectKind === 'patient'
}

function toUtcIso(timestampIso: string): string {
  const parsed = Date.parse(timestampIso)
  if (Number.isNaN(parsed)) {
    throw new IdentityError('ROLE_NOT_ALLOWED', '当前业务时钟时间无效，无法裁决访问范围')
  }
  return new Date(parsed).toISOString()
}

function latestReadonlyUntil(rows: readonly AccessAssignmentRow[]): string | undefined {
  let latest: string | undefined
  for (const row of rows) {
    if (row.status !== 'handed-off-readonly' || row.readonly_until === null) continue
    if (latest === undefined || row.readonly_until > latest) {
      latest = row.readonly_until
    }
  }
  return latest
}

function isHospitalRootOrganizationResource(
  fhir: FhirRepository,
  scope: { readonly workspaceId: string; readonly epoch: string },
  organizationId: string,
): boolean {
  const organization = fhir.tryRead(scope, 'Organization', organizationId)
  if (organization === undefined) {
    return organizationId === 'organization-clinmesh'
  }
  return organization.active !== false && organization.partOf === undefined
}

export interface AccessJudgmentServiceOptions {
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly businessClock?: BusinessClock | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * 统一访问裁决服务（归属 `identity` 模块）：
 * - 单主体／单患者判定（canRead / canWrite / canClaim / handoffReadonly / readonlyUntil）；
 * - 列表与检索 SQL `EXISTS` 谓词下推构建；
 * - 模块任务贡献槽管理（模块关闭时不注册或注销即自动失效）；
 * - 作为内核 `FHIR_ACCESS_PREDICATE_PORT` 实现在 `link()` 阶段注入。
 */
export class AccessJudgmentService implements AccessJudgmentPort {
  readonly #repository: AccessJudgmentRepository
  readonly #requestContexts: ClinicalRequestContextRepository
  readonly #fhir: FhirRepository
  readonly #businessClock: BusinessClock | undefined
  readonly #now: () => Date
  readonly #contributors = new Map<string, AccessTaskContributor>()

  constructor(options: AccessJudgmentServiceOptions) {
    this.#repository = new AccessJudgmentRepository(options.database)
    this.#requestContexts = new ClinicalRequestContextRepository(options.database)
    this.#fhir = options.fhir
    this.#businessClock = options.businessClock
    this.#now = options.now ?? (() => new Date())
  }

  registerTaskContributor(contributor: AccessTaskContributor): () => void {
    this.#contributors.set(contributor.id, contributor)
    return () => {
      const current = this.#contributors.get(contributor.id)
      if (current === contributor) {
        this.#contributors.delete(contributor.id)
      }
    }
  }

  cursorScopeKey(actor: ActorContext): string {
    return JSON.stringify({
      actorId: actor.actorId,
      actorKind: resolveActorKind(actor),
      locationId: actor.locationId ?? null,
      organizationId: actor.organizationId ?? null,
      practitionerRoleId: actor.practitionerRoleId ?? null,
      roleCode: actor.roleCode,
      systemScope: actor.systemScope ?? null,
    })
  }

  evaluateSubjectAccess(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision {
    if (input.subjectKind === 'patient') {
      const patientDecision = this.evaluatePatientAccess(actor, input.subjectId)
      const mappedSource: SubjectAccessDecision['source'] =
        patientDecision.source === 'registrar-identity' ? 'task-linked' : patientDecision.source
      if (
        !patientDecision.canWrite
        && resolveActorKind(actor) !== 'system'
        && CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES.has(actor.roleCode)
        && actor.organizationId !== undefined
      ) {
        const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
        const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
        const poolRows = this.#repository.listLongitudinalUnitPoolForSubject(scope, {
          subjectKind: 'patient',
          subjectId: input.subjectId,
          organizationId: actor.organizationId,
          isHospitalRootOrg: isRoot,
        })
        if (poolRows.length > 0 || (actor.roleCode === 'outpatient-doctor' && actor.practitionerRoleId !== undefined
          && this.#repository.hasDutyUnitPoolForSubject(scope, {
            subjectKind: 'patient', subjectId: input.subjectId, practitionerRoleId: actor.practitionerRoleId,
            at: this.#currentBusinessTimes(actor).currentBusinessTimeUtc,
          }))) {
          return {
            canRead: true,
            canWrite: false,
            canClaim: true,
            handoffReadonly: false,
            source: mappedSource === 'denied' ? 'unit-pool' : mappedSource,
          }
        }
      }
      return {
        canRead: patientDecision.canRead,
        canWrite: patientDecision.canWrite,
        canClaim: false,
        handoffReadonly: false,
        source: mappedSource,
      }
    }

    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const actorKind = resolveActorKind(actor)
    let cachedTimes: { readonly currentBusinessTime: string; readonly currentBusinessTimeUtc: string } | undefined
    const getBusinessTimes = () => {
      cachedTimes ??= this.#currentBusinessTimes(actor)
      return cachedTimes
    }

    // 1. 系统主体仅限进程内绑定的单个患者、主体或申请。
    if (actorKind === 'system') {
      const systemDecision = this.#evaluateSystemSubjectAccess(actor, input, getBusinessTimes())
      return systemDecision
    }

    // 2. 管理员不因岗位获得临床患者／主体读或写权限。
    if (actor.roleCode === 'administrator') {
      return {
        canRead: false,
        canWrite: false,
        canClaim: false,
        handoffReadonly: false,
        source: 'denied',
      }
    }

    let canRead = false
    let canWrite = false
    let canClaim = false
    let hasPermanentRead = false
    let readonlyUntil: string | undefined
    let source: SubjectAccessDecision['source'] = 'denied'

    // 3. 个人责任层（门诊主诊、住院主诊、随访护士）。
    if (PERSONAL_CARE_TEAM_ROLES.has(actor.roleCode) && actor.practitionerRoleId !== undefined) {
      const candidateRows = this.#repository.listPersonalAssignmentsForSubject(scope, {
        practitionerRoleId: actor.practitionerRoleId,
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
      })
      if (candidateRows.some(row => row.status === 'active')) {
        return {
          canRead: true,
          canWrite: true,
          canClaim: false,
          handoffReadonly: false,
          source: 'personal-responsibility',
        }
      }
      const personalRows = candidateRows.filter((row) => {
        if (row.status === 'completed') return true
        return row.status === 'handed-off-readonly'
          && row.readonly_until !== null
          && row.readonly_until >= getBusinessTimes().currentBusinessTimeUtc
      })
      if (personalRows.length > 0) {
        canRead = true
        source = 'personal-responsibility'
        if (personalRows.some(row => row.status === 'completed')) {
          hasPermanentRead = true
          readonlyUntil = undefined
        } else {
          readonlyUntil = latestReadonlyUntil(personalRows)
        }
      } else if (
        actor.roleCode === 'followup-nurse'
        && (input.subjectKind === 'outpatient' || input.subjectKind === 'inpatient')
      ) {
        const patientId = input.patientId ?? this.#requestContexts.findByCaseId(scope, input.subjectId)?.patient_id
        if (patientId !== undefined) {
          const patientFollowupRows = this.#repository.listFollowupPatientAssignmentsForPatient(scope, {
            practitionerRoleId: actor.practitionerRoleId,
            patientId,
            currentBusinessTimeUtc: getBusinessTimes().currentBusinessTimeUtc,
          })
          if (patientFollowupRows.length > 0) {
            canRead = true
            source = 'personal-responsibility'
            if (patientFollowupRows.some(row => row.status === 'completed')) {
              hasPermanentRead = true
              readonlyUntil = undefined
            } else {
              readonlyUntil = latestReadonlyUntil(patientFollowupRows)
            }
          }
        }
      }
    }

    // 4. 单元池层。
    if (
      input.subjectKind === 'outpatient'
      && CLINICAL_OUTPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
    ) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      const poolRows = this.#repository.listOutpatientUnitPoolForSubject(scope, {
        caseId: input.subjectId,
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
      })
      if (poolRows.length > 0) {
        canRead = true
        canClaim = true
        if (source === 'denied') source = 'unit-pool'
      }
    } else if (
      input.subjectKind === 'inpatient'
      && CLINICAL_INPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
      && actor.locationId !== undefined
    ) {
      const poolRows = this.#repository.listInpatientUnitPoolForSubject(scope, {
        admissionId: input.subjectId,
        organizationId: actor.organizationId,
        locationId: actor.locationId,
        currentBusinessTimeUtc: getBusinessTimes().currentBusinessTimeUtc,
      })
      if (poolRows.length > 0) {
        canRead = true
        if (source === 'denied') source = 'unit-pool'
        if (poolRows.some(row => row.status === 'active')) {
          return {
            canRead: true,
            canWrite: true,
            canClaim: false,
            handoffReadonly: false,
            source,
          }
        } else if (!canWrite && !hasPermanentRead) {
          const poolReadonlyUntil = latestReadonlyUntil(poolRows)
          if (poolReadonlyUntil !== undefined && (readonlyUntil === undefined || poolReadonlyUntil > readonlyUntil)) {
            readonlyUntil = poolReadonlyUntil
          }
        }
      }
    } else if (
      (input.subjectKind === 'diagnostic-closure' || input.subjectKind === 'care-plan')
      && CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
    ) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      const poolRows = this.#repository.listLongitudinalUnitPoolForSubject(scope, {
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
      })
      if (poolRows.length > 0) {
        canRead = true
        canClaim = true
        if (source === 'denied') source = 'unit-pool'
      }
    }

    // 5. 科室值班仅增加纵向单元池的读取与认领。
    if (isLongitudinalSubjectKind(input.subjectKind) && actor.roleCode === 'outpatient-doctor'
      && actor.practitionerRoleId !== undefined
      && this.#repository.hasDutyUnitPoolForSubject(scope, {
        subjectKind: input.subjectKind, subjectId: input.subjectId, practitionerRoleId: actor.practitionerRoleId,
        at: getBusinessTimes().currentBusinessTimeUtc,
      })) {
      canRead = true
      canClaim = true
      if (source === 'denied') source = 'unit-pool'
    }

    // 6. 模块任务贡献槽层（仅对 outpatient / inpatient 主体）。
    if (input.subjectKind === 'outpatient' || input.subjectKind === 'inpatient') {
      for (const contributor of this.#contributors.values()) {
        if (!contributor.roles.has(actor.roleCode) || contributor.evaluateSubject === undefined) {
          continue
        }
        const { currentBusinessTime, currentBusinessTimeUtc } = getBusinessTimes()
        const decision = contributor.evaluateSubject(actor, {
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
          currentBusinessTime,
          currentBusinessTimeUtc,
        })
        if (decision === undefined) continue
        if (decision.canRead) {
          canRead = true
          if (source === 'denied') source = 'task-linked'
        }
        if (decision.canWrite) {
          canWrite = true
          canRead = true
          if (source === 'denied') source = 'task-linked'
        }
      }
    }

    const handoffReadonly = canRead && !canWrite && readonlyUntil !== undefined
    return {
      canRead,
      canWrite,
      canClaim,
      handoffReadonly,
      ...(handoffReadonly && readonlyUntil !== undefined ? { readonlyUntil } : {}),
      source: canRead ? source : 'denied',
    }
  }

  assertSubjectRead(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision {
    const decision = this.evaluateSubjectAccess(actor, input)
    if (!decision.canRead) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权访问该病例或住院记录')
    }
    return decision
  }

  assertSubjectWrite(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision {
    const decision = this.evaluateSubjectAccess(actor, input)
    if (!decision.canWrite) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权修改该病例或住院记录')
    }
    return decision
  }

  assertSubjectClaimOrWrite(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision {
    const decision = this.evaluateSubjectAccess(actor, input)
    if (!decision.canWrite && !decision.canClaim) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权认领或修改该诊疗主体')
    }
    return decision
  }

  assertOutpatientClaimOrWrite(
    actor: ActorContext,
    input: {
      readonly caseId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision {
    const decision = this.evaluateSubjectAccess(actor, {
      subjectKind: 'outpatient',
      subjectId: input.caseId,
      ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
    })
    if (!decision.canWrite && !decision.canClaim) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权接诊或修改该门诊病例')
    }
    return decision
  }

  evaluatePatientAccess(
    actor: ActorContext,
    patientId: string,
    options?: { readonly includeRegistrarHospitalWide?: boolean | undefined },
  ): PatientAccessDecision {
    const { currentBusinessTime, currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const actorKind = resolveActorKind(actor)

    if (actorKind === 'system') {
      if (actor.systemScope?.patientId === patientId) {
        return { canRead: true, canWrite: true, source: 'system-scope' }
      }
      if (actor.systemScope?.subjectId !== undefined) {
        const ctx = this.#requestContexts.findByCaseId(scope, actor.systemScope.subjectId)
        if (ctx?.patient_id === patientId) {
          return { canRead: true, canWrite: true, source: 'system-scope' }
        }
      }
      const subjects = this.#requestContexts.listSubjectsByPatientId(scope, patientId)
      for (const subject of subjects) {
        const subjectDecision = this.#evaluateSystemSubjectAccess(actor, {
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          patientId,
        }, { currentBusinessTime, currentBusinessTimeUtc })
        if (subjectDecision.canRead) {
          return {
            canRead: true,
            canWrite: subjectDecision.canWrite,
            source: 'system-scope',
          }
        }
      }
      return { canRead: false, canWrite: false, source: 'denied' }
    }

    if (actor.roleCode === 'administrator') {
      return { canRead: false, canWrite: false, source: 'denied' }
    }

    if (actor.roleCode === 'registrar') {
      if (options?.includeRegistrarHospitalWide === true) {
        return { canRead: true, canWrite: false, source: 'registrar-identity' }
      }
      return { canRead: false, canWrite: false, source: 'denied' }
    }

    let canRead = false
    let canWrite = false
    let source: PatientAccessDecision['source'] = 'denied'

    if (PERSONAL_CARE_TEAM_ROLES.has(actor.roleCode) && actor.practitionerRoleId !== undefined) {
      const personalRows = this.#repository.listPersonalAssignmentsForPatient(scope, {
        practitionerRoleId: actor.practitionerRoleId,
        patientId,
        currentBusinessTimeUtc,
      })
      if (personalRows.length > 0) {
        canRead = true
        source = 'personal-responsibility'
        const grantsPatientWrite = personalRows.some(row =>
          row.status === 'active'
          && (row.team_role !== 'backup-doctor' || row.subject_kind === 'patient'),
        )
        if (grantsPatientWrite) {
          return {
            canRead: true,
            canWrite: true,
            source: 'personal-responsibility',
          }
        }
      }
    }

    if (CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES.has(actor.roleCode) && actor.organizationId !== undefined) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      if (this.#repository.hasDepartmentUnitPoolForPatient(scope, {
        patientId,
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
        includeOutpatient: CLINICAL_OUTPATIENT_UNIT_POOL_ROLES.has(actor.roleCode),
        ...(actor.roleCode === 'outpatient-doctor' && actor.practitionerRoleId !== undefined
          ? { duty: { practitionerRoleId: actor.practitionerRoleId, at: currentBusinessTimeUtc } } : {}),
      })) {
        canRead = true
        if (source === 'denied') source = 'unit-pool'
      }
    }

    if (
      CLINICAL_INPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
      && actor.locationId !== undefined
    ) {
      const poolRows = this.#repository.listInpatientUnitPoolForPatient(scope, {
        patientId,
        organizationId: actor.organizationId,
        locationId: actor.locationId,
        currentBusinessTimeUtc,
      })
      if (poolRows.length > 0) {
        canRead = true
        if (source === 'denied') source = 'unit-pool'
        if (poolRows.some(row => row.status === 'active')) {
          canWrite = true
        }
      }
    }

    if (!canWrite) {
      const subjects = this.#requestContexts.listSubjectsByPatientId(scope, patientId)
      for (const subject of subjects) {
        for (const contributor of this.#contributors.values()) {
          if (!contributor.roles.has(actor.roleCode) || contributor.evaluateSubject === undefined) {
            continue
          }
          const decision = contributor.evaluateSubject(actor, {
            subjectKind: subject.subjectKind,
            subjectId: subject.subjectId,
            patientId,
            currentBusinessTime,
            currentBusinessTimeUtc,
          })
          if (decision === undefined) continue
          if (decision.canRead) {
            canRead = true
            if (source === 'denied') source = 'task-linked'
          }
          if (decision.canWrite) {
            canWrite = true
            canRead = true
            if (source === 'denied') source = 'task-linked'
          }
        }
      }
    }

    return {
      canRead,
      canWrite,
      source: canRead ? source : 'denied',
    }
  }

  assertPatientRead(
    actor: ActorContext,
    patientId: string,
    options?: { readonly includeRegistrarHospitalWide?: boolean | undefined },
  ): PatientAccessDecision {
    const decision = this.evaluatePatientAccess(actor, patientId, options)
    if (!decision.canRead) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权访问该患者数据')
    }
    return decision
  }

  assertPatientWrite(actor: ActorContext, patientId: string): PatientAccessDecision {
    const decision = this.evaluatePatientAccess(actor, patientId)
    if (!decision.canWrite) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前执业岗位无权修改该患者临床数据')
    }
    return decision
  }

  assertAdminTaskAllowed(actor: ActorContext, task: AdminTaskScope): void {
    if (actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', '仅管理员可执行该管理任务')
    }
    for (const contributor of this.#contributors.values()) {
      if (!contributor.roles.has('administrator') || contributor.evaluateAdminTask === undefined) {
        continue
      }
      if (contributor.evaluateAdminTask(actor, task)) {
        return
      }
    }
    throw new IdentityError('ROLE_NOT_ALLOWED', '管理员未命中对应的具体管理任务授权')
  }

  buildSubjectAccessPredicate(
    actor: ActorContext,
    refs: SubjectSqlColumnRefs,
    options?: {
      readonly subjectKind?: CareTeamSubjectKind | undefined
      readonly mode?: 'read' | 'write' | undefined
    },
  ): SqlPredicate {
    const mode = options?.mode ?? 'read'
    const subjectKind = options?.subjectKind
    if (subjectKind === 'patient') {
      return this.#buildPatientSubjectAccessPredicate(actor, refs, mode)
    }

    const { currentBusinessTime, currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const actorKind = resolveActorKind(actor)

    if (actorKind === 'system') {
      const subjectPredicate = this.#buildSystemSubjectPredicate(actor, refs, {
        subjectKind,
        mode,
        currentBusinessTime,
        currentBusinessTimeUtc,
      })
      if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
        return combineSqlPredicatesOr([
          combineSqlPredicatesAnd([
            { sql: `${refs.subjectKindExpr} != 'patient'`, params: [] },
            subjectPredicate,
          ]),
          combineSqlPredicatesAnd([
            { sql: `${refs.subjectKindExpr} = 'patient'`, params: [] },
            this.#buildPatientSubjectAccessPredicate(actor, refs, mode),
          ]),
        ])
      }
      return subjectPredicate
    }

    if (actor.roleCode === 'administrator') {
      return SQL_FALSE
    }

    const clauses: SqlPredicate[] = []

    if (PERSONAL_CARE_TEAM_ROLES.has(actor.roleCode) && actor.practitionerRoleId !== undefined) {
      const personalPredicate = this.#repository.buildPersonalSubjectPredicate(refs, {
        practitionerRoleId: actor.practitionerRoleId,
        ...(subjectKind === undefined ? {} : { subjectKind }),
        mode,
        currentBusinessTimeUtc,
      })
      if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
        clauses.push(combineSqlPredicatesAnd([
          { sql: `${refs.subjectKindExpr} != 'patient'`, params: [] },
          personalPredicate,
        ]))
      } else {
        clauses.push(personalPredicate)
      }
      if (
        actor.roleCode === 'followup-nurse'
        && mode === 'read'
        && (subjectKind === undefined || subjectKind === 'outpatient' || subjectKind === 'inpatient')
      ) {
        const followupReadPredicate = this.#repository.buildFollowupPatientScopedSubjectReadPredicate(refs, {
          practitionerRoleId: actor.practitionerRoleId,
          currentBusinessTimeUtc,
        })
        if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
          clauses.push(combineSqlPredicatesAnd([
            { sql: `${refs.subjectKindExpr} IN ('outpatient', 'inpatient')`, params: [] },
            followupReadPredicate,
          ]))
        } else {
          clauses.push(followupReadPredicate)
        }
      }
    }

    if (
      (subjectKind === undefined || subjectKind === 'outpatient')
      && mode === 'read'
      && CLINICAL_OUTPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
    ) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      const outpatientPoolPredicate = this.#repository.buildOutpatientUnitPoolSubjectPredicate(refs, {
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
      })
      if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
        clauses.push(combineSqlPredicatesAnd([
          { sql: `${refs.subjectKindExpr} = 'outpatient'`, params: [] },
          outpatientPoolPredicate,
        ]))
      } else {
        clauses.push(outpatientPoolPredicate)
      }
    }

    if (
      (subjectKind === undefined || subjectKind === 'inpatient')
      && CLINICAL_INPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
      && actor.locationId !== undefined
    ) {
      const inpatientPoolPredicate = this.#repository.buildInpatientUnitPoolSubjectPredicate(refs, {
        organizationId: actor.organizationId,
        locationId: actor.locationId,
        mode,
        currentBusinessTimeUtc,
      })
      if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
        clauses.push(combineSqlPredicatesAnd([
          { sql: `${refs.subjectKindExpr} = 'inpatient'`, params: [] },
          inpatientPoolPredicate,
        ]))
      } else {
        clauses.push(inpatientPoolPredicate)
      }
    }

    if (
      (subjectKind === undefined || isLongitudinalSubjectKind(subjectKind))
      && mode === 'read'
      && CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
    ) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      clauses.push(this.#repository.buildLongitudinalUnitPoolSubjectPredicate(refs, {
        ...(isLongitudinalSubjectKind(subjectKind) ? { subjectKind } : {}),
        ...(subjectKind === undefined && refs.subjectKindExpr !== undefined
          ? { excludePatientSubjectKind: true }
          : {}),
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
      }))
    }

    if (mode === 'read' && actor.roleCode === 'outpatient-doctor' && actor.practitionerRoleId !== undefined
      && (subjectKind === undefined || isLongitudinalSubjectKind(subjectKind))) {
      clauses.push(this.#repository.buildDutyUnitPoolSubjectPredicate(refs, {
        practitionerRoleId: actor.practitionerRoleId, at: currentBusinessTimeUtc, subjectKind,
      }))
    }

    if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
      const patientSubjectPredicate = this.#buildPatientSubjectAccessPredicate(actor, refs, mode)
      if (patientSubjectPredicate.sql.trim() !== '1 = 0') {
        clauses.push(combineSqlPredicatesAnd([
          { sql: `${refs.subjectKindExpr} = 'patient'`, params: [] },
          patientSubjectPredicate,
        ]))
      }
    }

    const kindsToQuery: ReadonlyArray<'outpatient' | 'inpatient'> =
      subjectKind === 'outpatient' || subjectKind === 'inpatient'
        ? [subjectKind]
        : subjectKind === undefined
          ? ['outpatient', 'inpatient']
          : []
    for (const kind of kindsToQuery) {
      for (const contributor of this.#contributors.values()) {
        if (!contributor.roles.has(actor.roleCode) || contributor.buildSubjectPredicate === undefined) {
          continue
        }
        const predicate = contributor.buildSubjectPredicate(actor, refs, {
          subjectKind: kind,
          mode,
          currentBusinessTime,
          currentBusinessTimeUtc,
        })
        if (predicate === undefined) continue
        if (subjectKind === undefined && refs.subjectKindExpr !== undefined) {
          clauses.push(combineSqlPredicatesAnd([
            { sql: `${refs.subjectKindExpr} = ?`, params: [kind] },
            predicate,
          ]))
        } else {
          clauses.push(predicate)
        }
      }
    }

    return combineSqlPredicatesOr(clauses)
  }

  buildPatientAccessPredicate(
    actor: ActorContext,
    refs: PatientSqlColumnRefs,
    options?: {
      readonly includeRegistrarHospitalWide?: boolean | undefined
      readonly subjectTaskContextBridge?: SubjectTaskContextBridge | undefined
    },
  ): SqlPredicate {
    const { currentBusinessTime, currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const actorKind = resolveActorKind(actor)

    if (actorKind === 'system') {
      return this.#buildSystemPatientPredicate(actor, refs, {
        mode: 'read',
        currentBusinessTime,
        currentBusinessTimeUtc,
      }, options?.subjectTaskContextBridge)
    }

    if (actor.roleCode === 'administrator') {
      return SQL_FALSE
    }

    if (actor.roleCode === 'registrar') {
      return options?.includeRegistrarHospitalWide === true ? SQL_TRUE : SQL_FALSE
    }

    const clauses: SqlPredicate[] = []

    if (PERSONAL_CARE_TEAM_ROLES.has(actor.roleCode) && actor.practitionerRoleId !== undefined) {
      clauses.push(this.#repository.buildPersonalPatientPredicate(refs, {
        practitionerRoleId: actor.practitionerRoleId,
        currentBusinessTimeUtc,
      }))
    }

    if (CLINICAL_LONGITUDINAL_UNIT_POOL_ROLES.has(actor.roleCode) && actor.organizationId !== undefined) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      clauses.push(this.#repository.buildDepartmentUnitPoolPatientPredicate(refs, {
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
        includeOutpatient: CLINICAL_OUTPATIENT_UNIT_POOL_ROLES.has(actor.roleCode),
        ...(actor.roleCode === 'outpatient-doctor' && actor.practitionerRoleId !== undefined
          ? { duty: { practitionerRoleId: actor.practitionerRoleId, at: currentBusinessTimeUtc } } : {}),
      }))
    }

    if (
      CLINICAL_INPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
      && actor.locationId !== undefined
    ) {
      clauses.push(this.#repository.buildInpatientUnitPoolPatientPredicate(refs, {
        organizationId: actor.organizationId,
        locationId: actor.locationId,
        currentBusinessTimeUtc,
      }))
    }

    for (const contributor of this.#contributors.values()) {
      if (!contributor.roles.has(actor.roleCode)) continue
      if (contributor.buildPatientPredicate !== undefined) {
        const direct = contributor.buildPatientPredicate(actor, refs, {
          currentBusinessTime,
          currentBusinessTimeUtc,
        })
        if (direct !== undefined) {
          clauses.push(direct)
          continue
        }
      }
      if (contributor.buildSubjectPredicate !== undefined && options?.subjectTaskContextBridge !== undefined) {
        for (const kind of ['outpatient', 'inpatient'] as const) {
          const bridged = options.subjectTaskContextBridge(kind, subjectRefs =>
            contributor.buildSubjectPredicate?.(actor, subjectRefs, {
              subjectKind: kind,
              mode: 'read',
              currentBusinessTime,
              currentBusinessTimeUtc,
            }) ?? SQL_FALSE,
          )
          clauses.push(bridged)
        }
      }
    }

    return combineSqlPredicatesOr(clauses)
  }

  buildOutpatientQueueAccessPredicate(
    actor: ActorContext,
    refs: {
      readonly workspaceIdExpr: string
      readonly epochExpr: string
      readonly caseIdExpr: string
      readonly patientIdExpr: string
      readonly statusExpr: string
    },
  ): SqlPredicate {
    if (actor.roleCode !== 'outpatient-doctor' || actor.practitionerRoleId === undefined) {
      return SQL_FALSE
    }
    const { currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const subjectRefs: SubjectSqlColumnRefs = {
      workspaceIdExpr: refs.workspaceIdExpr,
      epochExpr: refs.epochExpr,
      subjectIdExpr: refs.caseIdExpr,
      patientIdExpr: refs.patientIdExpr,
    }
    const personal = this.#repository.buildPersonalSubjectPredicate(subjectRefs, {
      practitionerRoleId: actor.practitionerRoleId,
      subjectKind: 'outpatient',
      mode: 'read',
      currentBusinessTimeUtc,
    })
    const notCompleted = this.#repository.buildOutpatientNotCompletedGuard({
      workspaceIdExpr: refs.workspaceIdExpr,
      epochExpr: refs.epochExpr,
      caseIdExpr: refs.caseIdExpr,
    })
    const clauses: SqlPredicate[] = [personal]
    if (actor.organizationId !== undefined) {
      const isRoot = this.#isHospitalRootOrganization(scope, actor.organizationId)
      const unitPool = this.#repository.buildOutpatientUnitPoolSubjectPredicate(subjectRefs, {
        organizationId: actor.organizationId,
        isHospitalRootOrg: isRoot,
      })
      clauses.push(combineSqlPredicatesAnd([
        { sql: `${refs.statusExpr} = 'awaiting-doctor'`, params: [] },
        unitPool,
      ]))
    }
    return combineSqlPredicatesAnd([
      combineSqlPredicatesOr(clauses),
      notCompleted,
    ])
  }

  buildOutpatientCompletedAccessPredicate(
    actor: ActorContext,
    refs: {
      readonly workspaceIdExpr: string
      readonly epochExpr: string
      readonly caseIdExpr: string
      readonly patientIdExpr: string
    },
    options?: {
      readonly completedFrom?: string | undefined
      readonly completedTo?: string | undefined
    },
  ): {
    readonly predicate: SqlPredicate
    readonly completedAtExpr: string
  } {
    const { completedAtExpr, predicate: completedGuard } = this.#repository.buildOutpatientCompletedGuard(
      {
        workspaceIdExpr: refs.workspaceIdExpr,
        epochExpr: refs.epochExpr,
        caseIdExpr: refs.caseIdExpr,
      },
      options,
    )
    if (actor.roleCode !== 'outpatient-doctor' || actor.practitionerRoleId === undefined) {
      return { predicate: SQL_FALSE, completedAtExpr }
    }
    const { currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    const personal = this.#repository.buildPersonalSubjectPredicate(
      {
        workspaceIdExpr: refs.workspaceIdExpr,
        epochExpr: refs.epochExpr,
        subjectIdExpr: refs.caseIdExpr,
        patientIdExpr: refs.patientIdExpr,
      },
      {
        practitionerRoleId: actor.practitionerRoleId,
        subjectKind: 'outpatient',
        mode: 'read',
        currentBusinessTimeUtc,
      },
    )
    return {
      predicate: combineSqlPredicatesAnd([personal, completedGuard]),
      completedAtExpr,
    }
  }

  #currentBusinessTimes(actor: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>): {
    readonly currentBusinessTime: string
    readonly currentBusinessTimeUtc: string
  } {
    const currentBusinessTime = this.#businessClock?.tryNow({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      scenarioRunId: actor.scenarioRunId,
    }) ?? this.#now().toISOString()
    return {
      currentBusinessTime,
      currentBusinessTimeUtc: toUtcIso(currentBusinessTime),
    }
  }

  #buildPatientSubjectAccessPredicate(
    actor: ActorContext,
    refs: SubjectSqlColumnRefs,
    mode: 'read' | 'write',
  ): SqlPredicate {
    const patientRefs: PatientSqlColumnRefs = {
      workspaceIdExpr: refs.workspaceIdExpr,
      epochExpr: refs.epochExpr,
      patientIdExpr: refs.patientIdExpr ?? refs.subjectIdExpr,
    }
    if (resolveActorKind(actor) === 'system') {
      return this.#buildSystemPatientPredicate(actor, patientRefs, {
        mode,
        ...this.#currentBusinessTimes(actor),
      })
    }
    if (mode === 'read') {
      return this.buildPatientAccessPredicate(actor, patientRefs, {
        subjectTaskContextBridge: (kind, buildPredicate) =>
          buildPatientToSubjectTaskSqlPredicate(patientRefs, kind, buildPredicate),
      })
    }
    if (actor.roleCode === 'administrator' || actor.roleCode === 'registrar') {
      return SQL_FALSE
    }
    const clauses: SqlPredicate[] = []
    if (PERSONAL_CARE_TEAM_ROLES.has(actor.roleCode) && actor.practitionerRoleId !== undefined) {
      clauses.push(this.#repository.buildPersonalPatientWritePredicate(patientRefs, {
        practitionerRoleId: actor.practitionerRoleId,
      }))
    }
    if (
      CLINICAL_INPATIENT_UNIT_POOL_ROLES.has(actor.roleCode)
      && actor.organizationId !== undefined
      && actor.locationId !== undefined
    ) {
      clauses.push(this.#repository.buildInpatientUnitPoolPatientWritePredicate(patientRefs, {
        organizationId: actor.organizationId,
        locationId: actor.locationId,
      }))
    }
    const { currentBusinessTime, currentBusinessTimeUtc } = this.#currentBusinessTimes(actor)
    for (const contributor of this.#contributors.values()) {
      if (!contributor.roles.has(actor.roleCode) || contributor.buildSubjectPredicate === undefined) continue
      for (const kind of ['outpatient', 'inpatient'] as const) {
        clauses.push(buildPatientToSubjectTaskSqlPredicate(patientRefs, kind, subjectRefs =>
          contributor.buildSubjectPredicate?.(actor, subjectRefs, {
            subjectKind: kind,
            mode,
            currentBusinessTime,
            currentBusinessTimeUtc,
          }) ?? SQL_FALSE,
        ))
      }
    }
    return combineSqlPredicatesOr(clauses)
  }

  #buildSystemPatientPredicate(
    actor: ActorContext,
    refs: PatientSqlColumnRefs,
    context: {
      readonly mode: 'read' | 'write'
      readonly currentBusinessTime: string
      readonly currentBusinessTimeUtc: string
    },
    subjectTaskContextBridge?: SubjectTaskContextBridge,
  ): SqlPredicate {
    const systemScope = actor.systemScope
    if (systemScope === undefined) return SQL_FALSE
    const clauses: SqlPredicate[] = []
    if (systemScope.patientId !== undefined) {
      clauses.push({ sql: `${refs.patientIdExpr} = ?`, params: [systemScope.patientId] })
    }
    if (systemScope.subjectId !== undefined) {
      const requestContext = this.#requestContexts.findByCaseId(actor, systemScope.subjectId)
      if (requestContext !== undefined) {
        clauses.push({ sql: `${refs.patientIdExpr} = ?`, params: [requestContext.patient_id] })
      }
    }
    const bridge: SubjectTaskContextBridge = subjectTaskContextBridge ?? ((kind, buildPredicate) =>
      buildPatientToSubjectTaskSqlPredicate(refs, kind, buildPredicate))
    for (const kind of ['outpatient', 'inpatient'] as const) {
      clauses.push(bridge(kind, subjectRefs => this.#buildSystemSubjectPredicate(actor, subjectRefs, {
        ...context,
        subjectKind: kind,
      })))
    }
    return combineSqlPredicatesOr(clauses)
  }

  #isHospitalRootOrganization(
    scope: { readonly workspaceId: string; readonly epoch: string },
    organizationId: string,
  ): boolean {
    return isHospitalRootOrganizationResource(this.#fhir, scope, organizationId)
  }

  #evaluateSystemSubjectAccess(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
    times: { readonly currentBusinessTime: string; readonly currentBusinessTimeUtc: string },
  ): SubjectAccessDecision {
    const systemScope = actor.systemScope
    if (systemScope === undefined) {
      return {
        canRead: false,
        canWrite: false,
        canClaim: false,
        handoffReadonly: false,
        source: 'denied',
      }
    }
    if (
      systemScope.subjectId !== undefined
      && systemScope.subjectId === input.subjectId
      && (systemScope.subjectKind === undefined || systemScope.subjectKind === input.subjectKind)
    ) {
      return {
        canRead: true,
        canWrite: true,
        canClaim: false,
        handoffReadonly: false,
        source: 'system-scope',
      }
    }
    if (
      systemScope.patientId !== undefined
      && input.patientId !== undefined
      && systemScope.patientId === input.patientId
    ) {
      return {
        canRead: true,
        canWrite: true,
        canClaim: false,
        handoffReadonly: false,
        source: 'system-scope',
      }
    }
    if (input.subjectKind === 'outpatient' || input.subjectKind === 'inpatient') {
      for (const contributor of this.#contributors.values()) {
        if (!contributor.roles.has(actor.roleCode) || contributor.evaluateSubject === undefined) {
          continue
        }
        const decision = contributor.evaluateSubject(actor, {
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
          currentBusinessTime: times.currentBusinessTime,
          currentBusinessTimeUtc: times.currentBusinessTimeUtc,
        })
        if (decision?.canRead) {
          return {
            canRead: true,
            canWrite: decision.canWrite,
            canClaim: false,
            handoffReadonly: false,
            source: 'system-scope',
          }
        }
      }
    }
    return {
      canRead: false,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'denied',
    }
  }

  #buildSystemSubjectPredicate(
    actor: ActorContext,
    refs: SubjectSqlColumnRefs,
    context: {
      readonly subjectKind?: CareTeamSubjectKind | undefined
      readonly mode: 'read' | 'write'
      readonly currentBusinessTime: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    const systemScope = actor.systemScope
    if (systemScope === undefined) return SQL_FALSE
    const clauses: SqlPredicate[] = []
    if (
      systemScope.subjectId !== undefined
      && (
        systemScope.subjectKind === undefined
        || context.subjectKind === undefined
        || systemScope.subjectKind === context.subjectKind
      )
    ) {
      clauses.push(combineSqlPredicatesAnd([
        { sql: `${refs.subjectIdExpr} = ?`, params: [systemScope.subjectId] },
        systemScope.subjectKind !== undefined && refs.subjectKindExpr !== undefined
          ? { sql: `${refs.subjectKindExpr} = ?`, params: [systemScope.subjectKind] }
          : SQL_TRUE,
      ]))
    }
    if (systemScope.patientId !== undefined && refs.patientIdExpr !== undefined) {
      clauses.push({ sql: `${refs.patientIdExpr} = ?`, params: [systemScope.patientId] })
    }
    const kinds: ReadonlyArray<'outpatient' | 'inpatient'> =
      context.subjectKind === 'outpatient' || context.subjectKind === 'inpatient'
        ? [context.subjectKind]
        : context.subjectKind === undefined
          ? ['outpatient', 'inpatient']
          : []
    for (const kind of kinds) {
      for (const contributor of this.#contributors.values()) {
        if (!contributor.roles.has(actor.roleCode) || contributor.buildSubjectPredicate === undefined) {
          continue
        }
        const predicate = contributor.buildSubjectPredicate(actor, refs, {
          subjectKind: kind,
          mode: context.mode,
          currentBusinessTime: context.currentBusinessTime,
          currentBusinessTimeUtc: context.currentBusinessTimeUtc,
        })
        if (predicate !== undefined) {
          clauses.push(context.subjectKind === undefined && refs.subjectKindExpr !== undefined
            ? combineSqlPredicatesAnd([
              { sql: `${refs.subjectKindExpr} = ?`, params: [kind] },
              predicate,
            ])
            : predicate)
        }
      }
    }
    return combineSqlPredicatesOr(clauses)
  }
}
