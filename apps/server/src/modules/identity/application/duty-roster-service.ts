import { v7 as uuidv7 } from 'uuid'
import {
  dutyRosterResponseDataSchema, dutyRosterTimestampSchema, listDutyRosterQuerySchema,
  listDutyRosterResponseSchema, revokeDutyRosterInputSchema, setDutyRosterInputSchema,
  type RevokeDutyRosterInput, type SetDutyRosterInput, type ListDutyRosterQuery,
} from '@clinmesh/contracts/duty-roster'
import {
  resolveActorKind, type ActorContext, type BusinessClock, type ClinMeshDatabase,
  type CommandExecutor, type FhirRepository,
} from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import { CareTeamRepository } from '../infra/care-team-repository.ts'
import { DutyRosterRepository } from '../infra/duty-roster-repository.ts'
import type { DutyRosterPort, DutyRosterServicePort } from '../ports.ts'

export class DutyRosterService implements DutyRosterServicePort {
  readonly #repository: DutyRosterRepository
  readonly #roles: CareTeamRepository
  constructor(readonly options: {
    readonly database: ClinMeshDatabase
    readonly fhir: FhirRepository
    readonly commands: CommandExecutor
    readonly businessClock: BusinessClock
  }) {
    this.#repository = new DutyRosterRepository(options.database)
    this.#roles = new CareTeamRepository(options.database)
  }

  list(actor: ActorContext, query: ListDutyRosterQuery) {
    this.#assertAdministrator(actor)
    return listDutyRosterResponseSchema.parse(this.#repository.list(actor, listDutyRosterQuerySchema.parse(query)))
  }

  set(actor: ActorContext, input: SetDutyRosterInput, idempotencyKey: string) {
    const parsed = setDutyRosterInputSchema.parse(input)
    return this.options.commands.execute({
      context: actor, operation: 'admin.duty-roster.set', idempotencyKey, expectedVersions: {},
      input: parsed, dataSchema: dutyRosterResponseDataSchema, authorize: () => this.#assertAdministrator(actor),
    }, () => {
      const at = this.#businessTime(actor)
      if (!dutyRosterTimestampSchema.safeParse(parsed.startsAt).success
        || !dutyRosterTimestampSchema.safeParse(parsed.endsAt).success
        || parsed.endsAt <= parsed.startsAt
        || Date.parse(parsed.endsAt) - Date.parse(parsed.startsAt) > 7 * 24 * 60 * 60 * 1000
        || parsed.endsAt < at) {
        throw new IdentityError('DUTY_ROSTER_WINDOW_INVALID', '时间须为 UTC 毫秒格式，结束须晚于开始、不早于当前业务时间，且单条不超过 7 天')
      }
      const role = this.#roles.findPractitionerRoleForTransfer(actor.workspaceId, parsed.practitionerRoleId)
      const resource = this.options.fhir.tryRead(actor, 'PractitionerRole', parsed.practitionerRoleId)
      const department = this.options.fhir.tryRead(actor, 'Organization', parsed.organizationId)
      if (role === undefined || !role.active || role.hasSuspendedOnlyMembership || role.roleCode !== 'outpatient-doctor'
        || resource === undefined || resource.active === false) {
        throw new IdentityError('DUTY_ROSTER_TARGET_INVALID', '目标必须是当前工作区生效的门诊医生岗位')
      }
      if (department === undefined || department.active === false || department.partOf === undefined) {
        throw new IdentityError('STAFF_DEPARTMENT_NOT_FOUND', '排班科室必须是当前轮次有效的科室组织')
      }
      const entry = this.#repository.insert(actor, {
        rosterEntryId: uuidv7(), practitionerRoleId: parsed.practitionerRoleId,
        organizationId: parsed.organizationId, dutyKind: parsed.dutyKind,
        startsAt: parsed.startsAt, endsAt: parsed.endsAt, status: 'active', note: parsed.note ?? null,
        setByActorId: actor.actorId, setAt: at, revokedByActorId: null, revokedAt: null, revokeReason: null,
      })
      return { data: { entry }, effects: [{ kind: 'created', reference: `DutyRosterEntry/${entry.rosterEntryId}`, versionId: '1' }] }
    })
  }

  revoke(actor: ActorContext, input: RevokeDutyRosterInput, idempotencyKey: string) {
    const parsed = revokeDutyRosterInputSchema.parse(input)
    return this.options.commands.execute({
      context: actor, operation: 'admin.duty-roster.revoke', idempotencyKey, expectedVersions: {},
      input: parsed, dataSchema: dutyRosterResponseDataSchema, authorize: () => this.#assertAdministrator(actor),
    }, () => {
      const existing = this.#repository.find(actor, parsed.rosterEntryId)
      if (existing === undefined) throw new IdentityError('DUTY_ROSTER_ENTRY_NOT_FOUND', '未找到当前工作区与轮次的值班记录')
      if (existing.status === 'revoked') return { data: { entry: existing }, effects: [] }
      const entry = this.#repository.revoke(actor, existing, actor.actorId, this.#businessTime(actor), parsed.reason)
      return { data: { entry }, effects: [{ kind: 'updated', reference: `DutyRosterEntry/${entry.rosterEntryId}`, versionId: '2' }] }
    })
  }

  findBackup(input: Parameters<DutyRosterPort['findBackup']>[0]) {
    const at = dutyRosterTimestampSchema.parse(input.at)
    return this.#repository.findBackup(input, input.organizationId, at)
  }

  triageRoles(input: Parameters<DutyRosterPort['triageRoles']>[0]) {
    return this.#repository.triageRoles(input.workspaceId, input.organizationId)
  }

  listOnDuty(input: Parameters<DutyRosterPort['listOnDuty']>[0]) {
    const at = dutyRosterTimestampSchema.parse(input.at)
    return this.#repository.listOnDuty(input, input.organizationId, at)
  }

  #assertAdministrator(actor: ActorContext) {
    if (resolveActorKind(actor) !== 'human') throw new IdentityError('OPERATION_IDENTITY_NOT_ALLOWED', '值班治理仅允许人类管理员')
    if (actor.roleCode !== 'administrator') throw new IdentityError('ROLE_NOT_ALLOWED', '值班治理仅允许管理员岗位')
  }

  #businessTime(actor: ActorContext): string {
    const at = this.options.businessClock.tryNow(actor)
    if (at === undefined) throw new IdentityError('DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE', '值班治理需要有效的业务时钟')
    return new Date(at).toISOString()
  }
}
