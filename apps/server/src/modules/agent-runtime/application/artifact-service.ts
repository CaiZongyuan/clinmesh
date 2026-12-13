import {
  ARTIFACT_MAX_CONTENT_BYTES,
  ARTIFACT_MAX_LANGUAGE_LENGTH,
  ARTIFACT_MAX_TITLE_LENGTH,
  WIDGET_RUNTIME_VERSION,
  artifactKindSchema,
  artifactSourcesArraySchema,
  utf8ByteLength,
  type ArtifactKind,
  type ArtifactMutationResponse,
  type ArtifactSource,
  type GetArtifactDetailResponse,
  type GetArtifactVersionResponse,
  type ListArtifactVersionsResponse,
  type ListArtifactsResponse,
  type RestoreArtifactVersionRequest,
} from '@clinmesh/contracts/artifacts'
import type { ActorContext } from '../../../kernel/index.ts'
import { IdentityError, type AccessJudgmentPort } from '../../identity/ports.ts'
import {
  ArtifactRepository,
  mapArtifactRow,
  mapVersionDetailRow,
  mapVersionSummaryRow,
  type ArtifactRow,
} from '../infra/artifact-repository.ts'
import {
  ArtifactServiceError,
  type AgentScopeResolverPort,
  type ArtifactActorContext,
  type ArtifactServiceErrorCode,
  type ArtifactSessionScope,
} from '../ports.ts'

export { ArtifactServiceError, type ArtifactServiceErrorCode, type ArtifactSessionScope }

export type ArtifactActor = ArtifactActorContext

export interface ArtifactServiceOptions {
  readonly accessJudgment?: AccessJudgmentPort | undefined
  readonly scopeResolver?: Pick<AgentScopeResolverPort, 'resolveClinicalSubject'> | undefined
}

function isBoundClinicalScope(scope: {
  readonly encounterId: string | null
  readonly caseId: string | null
  readonly patientId: string | null
}): boolean {
  return scope.encounterId !== null || scope.caseId !== null || scope.patientId !== null
}

function toActorContext(actor: ArtifactActor): ActorContext {
  return {
    actorId: actor.actorId,
    workspaceId: actor.workspaceId,
    epoch: actor.epoch,
    roleCode: actor.roleCode,
    scenarioRunId: actor.scenarioRunId ?? '',
    ...(actor.actorKind === undefined ? {} : { actorKind: actor.actorKind }),
    ...(actor.agentGrantId === undefined ? {} : { agentGrantId: actor.agentGrantId }),
    ...(actor.agentGrantPurpose === undefined ? {} : { agentGrantPurpose: actor.agentGrantPurpose }),
    ...(actor.autoProposalId === undefined ? {} : { autoProposalId: actor.autoProposalId }),
    ...(actor.delegatedSessionId === undefined ? {} : { delegatedSessionId: actor.delegatedSessionId }),
    ...(actor.delegatingActorId === undefined ? {} : { delegatingActorId: actor.delegatingActorId }),
    ...(actor.locationId === undefined ? {} : { locationId: actor.locationId }),
    ...(actor.organizationId === undefined ? {} : { organizationId: actor.organizationId }),
    ...(actor.practitionerId === undefined ? {} : { practitionerId: actor.practitionerId }),
    ...(actor.practitionerRoleId === undefined ? {} : { practitionerRoleId: actor.practitionerRoleId }),
    ...(actor.systemScope === undefined ? {} : { systemScope: actor.systemScope }),
  }
}

function resolveAllowedRoleCodes(actor: ArtifactActor): readonly string[] {
  const allowed = actor.accessibleRoleCodes
  if (allowed !== undefined && allowed.length > 0) {
    return allowed.includes(actor.roleCode) ? allowed : [actor.roleCode, ...allowed]
  }
  return [actor.roleCode]
}

function normalizeTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (trimmed.length === 0) {
    throw new ArtifactServiceError('ARTIFACT_INVALID', '产物标题不能为空。', 400)
  }
  if (trimmed.length > ARTIFACT_MAX_TITLE_LENGTH) {
    throw new ArtifactServiceError(
      'ARTIFACT_INVALID',
      `产物标题长度不能超过 ${ARTIFACT_MAX_TITLE_LENGTH} 个字符。`,
      400,
    )
  }
  return trimmed
}

function normalizeContent(rawContent: string): string {
  if (rawContent.trim().length === 0) {
    throw new ArtifactServiceError('ARTIFACT_INVALID', '产物内容不能为空。', 400)
  }
  const bytes = utf8ByteLength(rawContent)
  if (bytes > ARTIFACT_MAX_CONTENT_BYTES) {
    throw new ArtifactServiceError(
      'ARTIFACT_INVALID',
      `产物内容体积（${bytes} 字节）超过 128 KiB 上限，请精简数据或改用摘要视图。`,
      400,
    )
  }
  return rawContent
}

function normalizeLanguage(rawLanguage: string | null | undefined): string | null {
  if (rawLanguage === undefined || rawLanguage === null) return null
  const trimmed = rawLanguage.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > ARTIFACT_MAX_LANGUAGE_LENGTH) {
    throw new ArtifactServiceError(
      'ARTIFACT_INVALID',
      `代码语言标识长度不能超过 ${ARTIFACT_MAX_LANGUAGE_LENGTH} 个字符。`,
      400,
    )
  }
  return trimmed
}

function normalizeSources(rawSources: readonly ArtifactSource[] | undefined): ArtifactSource[] {
  if (rawSources === undefined) return []
  const parsed = artifactSourcesArraySchema.safeParse(rawSources)
  if (!parsed.success) {
    throw new ArtifactServiceError('ARTIFACT_INVALID', '产物来源标注格式无效或超过 24 条上限。', 400)
  }
  return parsed.data
}

export class ArtifactService {
  readonly #repository: ArtifactRepository
  #accessJudgment: AccessJudgmentPort | undefined
  #scopeResolver: Pick<AgentScopeResolverPort, 'resolveClinicalSubject'> | undefined

  constructor(repository: ArtifactRepository, options?: ArtifactServiceOptions) {
    this.#repository = repository
    this.#accessJudgment = options?.accessJudgment
    this.#scopeResolver = options?.scopeResolver
  }

  attachAccessJudgment(accessJudgment: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = accessJudgment
  }

  attachScopeResolver(scopeResolver: Pick<AgentScopeResolverPort, 'resolveClinicalSubject'> | undefined): void {
    this.#scopeResolver = scopeResolver
  }

  #canAccessBoundScope(
    actor: ArtifactActor,
    scope: { readonly encounterId: string | null; readonly caseId: string | null; readonly patientId: string | null },
    mode: 'read' | 'write',
    cache?: Map<string, boolean>,
  ): boolean {
    if (!isBoundClinicalScope(scope)) return true
    if (this.#accessJudgment === undefined) return false

    const cacheKey = `${mode}:${scope.caseId ?? ''}:${scope.encounterId ?? ''}:${scope.patientId ?? ''}`
    const cached = cache?.get(cacheKey)
    if (cached !== undefined) return cached

    const resolved = this.#scopeResolver?.resolveClinicalSubject?.({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      patientId: scope.patientId,
      encounterId: scope.encounterId,
      caseId: scope.caseId,
    }) ?? (
      scope.caseId === null && scope.encounterId === null && scope.patientId !== null
        ? { subjectKind: 'patient' as const, subjectId: scope.patientId, patientId: scope.patientId }
        : null
    )

    let allowed = false
    if (resolved !== null) {
      const actorCtx = toActorContext(actor)
      if (resolved.subjectKind === 'patient') {
        const decision = this.#accessJudgment.evaluatePatientAccess(actorCtx, resolved.patientId)
        allowed = mode === 'read' ? decision.canRead : decision.canWrite
      } else {
        const decision = this.#accessJudgment.evaluateSubjectAccess(actorCtx, resolved)
        allowed = mode === 'read' ? decision.canRead : decision.canWrite
      }
    }
    cache?.set(cacheKey, allowed)
    return allowed
  }

  #assertBoundScopeAccess(
    actor: ArtifactActor,
    scope: { readonly encounterId: string | null; readonly caseId: string | null; readonly patientId: string | null },
    mode: 'read' | 'write',
  ): void {
    if (!this.#canAccessBoundScope(actor, scope, mode)) {
      throw new IdentityError(
        'ROLE_NOT_ALLOWED',
        mode === 'write'
          ? '当前执业岗位无权修改该病例或患者的临床产物。'
          : '当前执业岗位无权访问该病例或患者的临床产物。',
      )
    }
  }

  assertCanAccessArtifact(
    actor: ArtifactActor,
    artifact: ArtifactRow,
    sessionScope?: ArtifactSessionScope,
    mode: 'read' | 'write' = 'read',
  ): void {
    if (artifact.archived_at !== null) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    if (artifact.workspace_id !== actor.workspaceId || artifact.epoch !== actor.epoch) {
      throw new ArtifactServiceError('ARTIFACT_FORBIDDEN', '无权访问其他工作区、纪元或角色的产物。', 403)
    }

    const artifactScope = {
      encounterId: artifact.encounter_id,
      caseId: artifact.case_id,
      patientId: artifact.patient_id,
    }
    const artifactIsUnbound = !isBoundClinicalScope(artifactScope)
    if (!artifactIsUnbound) {
      this.#assertBoundScopeAccess(actor, artifactScope, mode)
    }

    const allowedRoleCodes = resolveAllowedRoleCodes(actor)
    if (!allowedRoleCodes.includes(artifact.role_code)) {
      throw new ArtifactServiceError('ARTIFACT_FORBIDDEN', '无权访问其他工作区、纪元或角色的产物。', 403)
    }

    if (artifactIsUnbound && artifact.actor_id !== actor.actorId) {
      throw new ArtifactServiceError('ARTIFACT_FORBIDDEN', '无权访问其他账号创建的通用产物。', 403)
    }

    if (sessionScope !== undefined) {
      const sessionIsBound = sessionScope.encounterId !== null
        || sessionScope.caseId !== null
        || sessionScope.patientId !== null
      if (sessionIsBound) {
        if (
          artifact.encounter_id !== sessionScope.encounterId
          || artifact.case_id !== sessionScope.caseId
          || artifact.patient_id !== sessionScope.patientId
        ) {
          throw new ArtifactServiceError(
            'ARTIFACT_FORBIDDEN',
            '跨病例/跨接诊/跨患者会话禁止读写其他病例的产物，以防止临床上下文串用。',
            403,
          )
        }
      } else if (!artifactIsUnbound) {
        throw new ArtifactServiceError(
          'ARTIFACT_FORBIDDEN',
          '未绑定病例的通用会话无法直接操作绑定至特定病例或患者的产物。',
          403,
        )
      }
    }
  }

  listArtifacts(
    actor: ArtifactActor,
    query: {
      encounterId?: string | null | undefined
      caseId?: string | null | undefined
      kind?: ArtifactKind | undefined
      search?: string | undefined
      limit?: number | undefined
      cursor?: string | undefined
    } = {},
  ): ListArtifactsResponse {
    const limit = Math.min(50, Math.max(1, query.limit ?? 24))
    const rawOffset = query.cursor !== undefined ? Number(query.cursor) : 0
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0

    const candidates = this.#repository.listAllScopedArtifacts({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      roleCodes: resolveAllowedRoleCodes(actor),
      actorId: actor.actorId,
      encounterId: query.encounterId,
      caseId: query.caseId,
      kind: query.kind,
      search: query.search,
    })

    const accessCache = new Map<string, boolean>()
    const visible = candidates.filter((row) => {
      const rowScope = {
        encounterId: row.encounter_id,
        caseId: row.case_id,
        patientId: row.patient_id,
      }
      if (!isBoundClinicalScope(rowScope)) {
        return row.actor_id === actor.actorId
      }
      return this.#canAccessBoundScope(actor, rowScope, 'read', accessCache)
    })

    const total = visible.length
    const rows = visible.slice(offset, offset + limit)
    const nextOffset = offset + rows.length
    return {
      items: rows.map(mapArtifactRow),
      total,
      nextCursor: nextOffset < total ? String(nextOffset) : null,
    }
  }

  getArtifactDetail(
    actor: ArtifactActor,
    artifactId: string,
    sessionScope?: ArtifactSessionScope,
  ): GetArtifactDetailResponse {
    const artifact = this.#repository.getArtifactById(artifactId)
    if (artifact === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    this.assertCanAccessArtifact(actor, artifact, sessionScope)
    const latestVersion = this.#repository.getVersionById(artifact.id, artifact.current_version_id)
    if (latestVersion === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '产物当前版本记录缺失。', 404)
    }
    return {
      artifact: mapArtifactRow(artifact),
      latestVersion: mapVersionDetailRow(latestVersion),
    }
  }

  listArtifactVersions(
    actor: ArtifactActor,
    artifactId: string,
    options: {
      sessionScope?: ArtifactSessionScope | undefined
      limit?: number | undefined
      cursor?: string | undefined
      offset?: number | undefined
    } = {},
  ): ListArtifactVersionsResponse {
    const artifact = this.#repository.getArtifactById(artifactId)
    if (artifact === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    this.assertCanAccessArtifact(actor, artifact, options.sessionScope)
    const limit = Math.min(100, Math.max(1, options.limit ?? 50))
    let beforeRevision: number | undefined
    let offset = 0
    if (options.cursor !== undefined) {
      const revMatch = /^rev:([1-9]\d*)$/.exec(options.cursor)
      if (revMatch?.[1] !== undefined) {
        beforeRevision = Number(revMatch[1])
      } else {
        const rawOffset = Number(options.cursor)
        if (Number.isInteger(rawOffset) && rawOffset >= 0) {
          offset = rawOffset
        }
      }
    } else if (options.offset !== undefined && Number.isInteger(options.offset) && options.offset >= 0) {
      offset = options.offset
    }
    const { rows, total, hasMore } = this.#repository.listVersions(artifact.id, limit, {
      beforeRevision,
      offset,
    })
    const lastRow = rows[rows.length - 1]
    return {
      artifactId: artifact.id,
      versions: rows.map(mapVersionSummaryRow),
      total,
      nextCursor: hasMore && lastRow !== undefined ? `rev:${lastRow.revision}` : null,
    }
  }

  getArtifactVersion(
    actor: ArtifactActor,
    artifactId: string,
    versionId: string,
    sessionScope?: ArtifactSessionScope,
  ): GetArtifactVersionResponse {
    const artifact = this.#repository.getArtifactById(artifactId)
    if (artifact === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    this.assertCanAccessArtifact(actor, artifact, sessionScope)
    const version = this.#repository.getVersionById(artifact.id, versionId)
    if (version === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物版本。', 404)
    }
    return {
      artifact: mapArtifactRow(artifact),
      version: mapVersionDetailRow(version),
    }
  }

  createArtifact(input: {
    actor: ArtifactActor
    scope: ArtifactSessionScope
    originatingSessionId: string
    originatingCallId: string | null
    kind: ArtifactKind
    title: string
    content: string
    language?: string | null | undefined
    runtimeVersion?: string | undefined
    sources?: readonly ArtifactSource[] | undefined
    idempotencyScope: string
    idempotencyKey: string
  }): ArtifactMutationResponse {
    const normalizedScope = {
      encounterId: input.scope.encounterId,
      caseId: input.scope.caseId,
      patientId: input.scope.patientId ?? null,
    }
    if (isBoundClinicalScope(normalizedScope)) {
      this.#assertBoundScopeAccess(input.actor, normalizedScope, 'write')
    }
    const kindParsed = artifactKindSchema.safeParse(input.kind)
    if (!kindParsed.success) {
      throw new ArtifactServiceError('ARTIFACT_INVALID', '不支持的产物类型。', 400)
    }
    const title = normalizeTitle(input.title)
    const content = normalizeContent(input.content)
    const language = normalizeLanguage(input.language)
    const sources = normalizeSources(input.sources)
    const runtimeVersion = input.runtimeVersion?.trim() || WIDGET_RUNTIME_VERSION

    const result = this.#repository.createArtifactTx({
      workspaceId: input.actor.workspaceId,
      epoch: input.actor.epoch,
      roleCode: input.actor.roleCode,
      actorId: input.actor.actorId,
      encounterId: input.scope.encounterId,
      caseId: input.scope.caseId,
      patientId: input.scope.patientId ?? null,
      originatingSessionId: input.originatingSessionId,
      originatingCallId: input.originatingCallId,
      kind: kindParsed.data,
      title,
      content,
      language,
      runtimeVersion,
      sources,
      idempotencyScope: input.idempotencyScope,
      idempotencyKey: input.idempotencyKey,
    })

    if (result.conflict === 'idempotency') {
      throw new ArtifactServiceError(
        'ARTIFACT_CONFLICT',
        '幂等键冲突：同一调用标识已创建过不同内容的产物。',
        409,
        result.artifact.current_version_id,
      )
    }

    return {
      artifact: mapArtifactRow(result.artifact),
      version: mapVersionDetailRow(result.version),
      replayed: result.replayed,
    }
  }

  updateArtifact(input: {
    actor: ArtifactActor
    sessionScope?: ArtifactSessionScope | undefined
    sourceSessionId: string | null
    artifactId: string
    expectedVersionId: string
    title?: string | undefined
    content: string
    language?: string | null | undefined
    runtimeVersion?: string | undefined
    sources?: readonly ArtifactSource[] | undefined
    idempotencyScope: string
    idempotencyKey: string
  }): ArtifactMutationResponse {
    const existing = this.#repository.getArtifactById(input.artifactId)
    if (existing === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    this.assertCanAccessArtifact(input.actor, existing, input.sessionScope, 'write')

    const currentVersion = this.#repository.getVersionById(existing.id, existing.current_version_id)
    const title = input.title !== undefined ? normalizeTitle(input.title) : existing.title
    const content = normalizeContent(input.content)
    const language = input.language !== undefined
      ? normalizeLanguage(input.language)
      : (currentVersion?.language ?? null)
    const sources = input.sources !== undefined
      ? normalizeSources(input.sources)
      : (currentVersion !== undefined ? mapVersionSummaryRow(currentVersion).sources : [])
    const runtimeVersion = input.runtimeVersion?.trim() || existing.runtime_version || WIDGET_RUNTIME_VERSION

    const appended = this.#repository.appendVersionTx({
      artifactId: existing.id,
      expectedVersionId: input.expectedVersionId,
      title,
      content,
      language,
      runtimeVersion,
      sources,
      actorId: input.actor.actorId,
      sourceSessionId: input.sourceSessionId,
      restoredFromVersionId: null,
      idempotencyScope: input.idempotencyScope,
      idempotencyKey: input.idempotencyKey,
    })

    if (!appended.ok) {
      if (appended.code === 'not_found') {
        throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
      }
      if (appended.code === 'version_conflict') {
        throw new ArtifactServiceError(
          'ARTIFACT_CONFLICT',
          `产物版本已变化（当前版本 ${appended.currentVersionId ?? 'unknown'}），请先重新读取最新版本后再更新。`,
          409,
          appended.currentVersionId,
        )
      }
      throw new ArtifactServiceError(
        'ARTIFACT_CONFLICT',
        '幂等键冲突：同一请求键已对应不同的产物更新内容。',
        409,
        existing.current_version_id,
      )
    }

    return {
      artifact: mapArtifactRow(appended.artifact),
      version: mapVersionDetailRow(appended.version),
      replayed: appended.replayed,
    }
  }

  restoreArtifactVersion(
    actor: ArtifactActor,
    artifactId: string,
    targetVersionId: string,
    input: RestoreArtifactVersionRequest,
  ): ArtifactMutationResponse {
    const existing = this.#repository.getArtifactById(artifactId)
    if (existing === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
    }
    this.assertCanAccessArtifact(actor, existing, undefined, 'write')

    const targetVersion = this.#repository.getVersionById(existing.id, targetVersionId)
    if (targetVersion === undefined) {
      throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到要恢复的历史产物版本。', 404)
    }

    const mappedTarget = mapVersionDetailRow(targetVersion)
    const idempotencyScope = `restore-artifact:${actor.workspaceId}:${actor.epoch}:${existing.id}`
    const idempotencyKey = input.idempotencyKey?.trim()
      || `restore:${existing.id}:${targetVersion.id}:${input.expectedVersionId}`

    const appended = this.#repository.appendVersionTx({
      artifactId: existing.id,
      expectedVersionId: input.expectedVersionId,
      title: mappedTarget.title,
      content: mappedTarget.content,
      language: mappedTarget.language,
      runtimeVersion: mappedTarget.runtimeVersion,
      sources: mappedTarget.sources,
      actorId: actor.actorId,
      sourceSessionId: null,
      restoredFromVersionId: targetVersion.id,
      idempotencyScope,
      idempotencyKey,
    })

    if (!appended.ok) {
      if (appended.code === 'not_found') {
        throw new ArtifactServiceError('ARTIFACT_NOT_FOUND', '未找到指定的产物。', 404)
      }
      if (appended.code === 'version_conflict') {
        throw new ArtifactServiceError(
          'ARTIFACT_CONFLICT',
          `产物已有更新版本（${appended.currentVersionId ?? 'unknown'}），请刷新历史列表后重试恢复。`,
          409,
          appended.currentVersionId,
        )
      }
      throw new ArtifactServiceError(
        'ARTIFACT_CONFLICT',
        '幂等键冲突：该恢复请求键已绑定其他版本。',
        409,
        existing.current_version_id,
      )
    }

    return {
      artifact: mapArtifactRow(appended.artifact),
      version: mapVersionDetailRow(appended.version),
      replayed: appended.replayed,
    }
  }

  promoteWidgetToArtifact(input: {
    actor: ArtifactActor
    roleCode?: string | undefined
    sessionId: string
    callId: string
    scope: ArtifactSessionScope
    title: string
    html: string
    sources: readonly ArtifactSource[]
    runtimeVersion: string
    idempotencyKey?: string | undefined
  }): ArtifactMutationResponse {
    const idempotencyScope = `promote-widget:${input.actor.workspaceId}:${input.actor.epoch}`
    const idempotencyKey = input.idempotencyKey?.trim() || `${input.sessionId}:${input.callId}`
    const persistedRoleCode = input.roleCode ?? input.actor.roleCode

    return this.createArtifact({
      actor: {
        ...input.actor,
        roleCode: persistedRoleCode,
      },
      scope: input.scope,
      originatingSessionId: input.sessionId,
      originatingCallId: input.callId,
      kind: 'html',
      title: input.title,
      content: input.html,
      language: 'html',
      runtimeVersion: input.runtimeVersion,
      sources: input.sources,
      idempotencyScope,
      idempotencyKey,
    })
  }
}
