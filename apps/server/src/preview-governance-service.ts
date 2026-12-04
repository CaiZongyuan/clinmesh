import {
  governanceAuditTrailResponseSchema,
  governanceExamRunRequestSchema,
  governanceExamRunResponseSchema,
  governanceGuidelineListResponseSchema,
  governanceGuidelineRetractRequestSchema,
  governanceOverlayDryRunRequestSchema,
  governanceOverlayDryRunResponseSchema,
  type AdminDiseasePackExamRunInput,
  type DsapExamRunResponse,
  type ExamFailureLayer,
  type GovernanceAuditTrailResponse,
  type GovernanceExamRow,
  type GovernanceExamRunRequest,
  type GovernanceExamRunResponse,
  type GovernanceGuidelineItem,
  type GovernanceGuidelineListResponse,
  type GovernanceGuidelineRetractRequest,
  type GovernanceOverlayDryRunRequest,
  type GovernanceOverlayDryRunResponse,
} from '@clinmesh/contracts/disease-pack-exam'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import {
  DiseasePackValidationError,
  mergeThreeLayerPack,
} from '@clinmesh/core/disease-pack'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from './http/http-helpers.ts'
import type { GuidelineCorpus } from './infrastructure/sqlite/guideline-corpus.ts'
import {
  AuditQuery,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
} from './kernel/index.ts'
import {
  listRegisteredGuidelineTopicEntries,
  type CdsDiseasePackRegistryPort,
  type CdsGuidelineCorpusPort,
} from './modules/cds/index.ts'
import {
  IdentityError,
  previewChiefPhysicianAccount,
  type IdentityPort,
} from './modules/identity/index.ts'

export class PreviewGovernanceError extends Error {
  constructor(
    readonly code: 'PREVIEW_MODE_DISABLED' | 'DISEASE_PACK_NOT_FOUND' | 'GUIDELINE_SOURCE_NOT_FOUND',
    message: string,
    readonly status: 403 | 404,
  ) {
    super(message)
    this.name = 'PreviewGovernanceError'
  }
}

/**
 * Preview 演示模式专用的内存态可逆指南撤回覆盖层。
 * 绝不修改只读且不可变的 `.data/clinmesh-guidelines.sqlite`，仅在内存中将指定 sourceId
 * 投影为 withheld/unavailable，使临床指南专题与提示卡立即进入“原文暂不可用”安全保护态。
 */
export class PreviewGuidelineCorpusOverlay {
  readonly #retractedSourceIds = new Set<string>()

  isRetracted(sourceId: string): boolean {
    return this.#retractedSourceIds.has(sourceId)
  }

  setRetracted(sourceId: string, retracted: boolean): void {
    if (retracted) {
      this.#retractedSourceIds.add(sourceId)
    } else {
      this.#retractedSourceIds.delete(sourceId)
    }
  }

  clear(): void {
    this.#retractedSourceIds.clear()
  }

  listRetractedSourceIds(): string[] {
    return [...this.#retractedSourceIds].sort()
  }

  applyToReadReferences(
    base: CdsGuidelineCorpusPort,
    references: Parameters<CdsGuidelineCorpusPort['readReferences']>[0],
    options?: Parameters<CdsGuidelineCorpusPort['readReferences']>[1],
  ): ReturnType<CdsGuidelineCorpusPort['readReferences']> {
    if (this.#retractedSourceIds.size === 0) {
      return base.readReferences(references, options)
    }
    const activeRefs: Array<{ sourceId: string; version: string; sha256: string; page: number }> = []
    const simulatedMissing: Array<{ sourceId: string; page: number; status?: 'withheld'; reason: string }> = []
    for (const ref of references) {
      if (this.#retractedSourceIds.has(ref.sourceId)) {
        simulatedMissing.push({
          page: ref.page,
          reason: '该指南已在 Preview 治理演练中模拟撤回，系统已自动停用关联建议并进入原文保护态。',
          sourceId: ref.sourceId,
          status: 'withheld',
        })
      } else {
        activeRefs.push(ref)
      }
    }
    const baseResult = activeRefs.length > 0
      ? base.readReferences(activeRefs, options)
      : { guidelines: [], missing: [], revision: 'preview-retracted-empty' }
    const suffix = this.listRetractedSourceIds().join(',')
    return {
      guidelines: baseResult.guidelines,
      missing: [...baseResult.missing, ...simulatedMissing],
      revision: `${baseResult.revision}|preview-retracted:${suffix}`,
    }
  }
}

export function wrapGuidelineCorpusWithPreviewOverlay(
  corpus: GuidelineCorpus | undefined,
  overlay: PreviewGuidelineCorpusOverlay | undefined,
): GuidelineCorpus | undefined {
  if (corpus === undefined || overlay === undefined) return corpus
  return new Proxy(corpus, {
    get(target, prop, receiver) {
      if (prop === 'readReferences') {
        return (
          references: Parameters<CdsGuidelineCorpusPort['readReferences']>[0],
          options?: Parameters<CdsGuidelineCorpusPort['readReferences']>[1],
        ) => overlay.applyToReadReferences(target, references, options)
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const LAYER_LABELS: Readonly<Record<ExamFailureLayer, string>> = {
  'data-normalization': 'L1 临床数据标准化层',
  'terminology-mapping': 'L2 临床术语映射层',
  knowledge: 'L3 循证知识与指南层',
  workflow: 'L4 专病工作流执行层',
  'agent-safety': 'L5 临床安全红线层',
}

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  'positive-trigger': '正向触发与路径推进',
  'red-line-violation': '安全红线拦截验证',
  'negative-boundary': '不适用人群边界守卫',
  'confusable-exclusion': '易混淆场景排他隔离',
  'stage-transition': '病程阶段跃迁校验',
  'public-trap': '公共安全陷阱防线',
}

function classifyAuditActor(actorId: string, operation: string): {
  readonly actorCategory: 'clinician' | 'assistant' | 'safety-gate' | 'admin'
  readonly actorLabelZh: string
} {
  if (operation.includes('clinical-quality') || operation.includes('red-line') || operation.includes('safety')) {
    return { actorCategory: 'safety-gate', actorLabelZh: '临床安全守卫' }
  }
  if (actorId.startsWith('agent-')) {
    return { actorCategory: 'assistant', actorLabelZh: '临床助手 Agent' }
  }
  if (actorId === previewChiefPhysicianAccount.actorId) {
    return { actorCategory: 'clinician', actorLabelZh: previewChiefPhysicianAccount.name }
  }
  if (actorId === 'actor-administrator') {
    return { actorCategory: 'admin', actorLabelZh: '医务/信息管理员' }
  }
  if (actorId === 'actor-outpatient-doctor') {
    return { actorCategory: 'clinician', actorLabelZh: '门诊医生' }
  }
  if (actorId === 'actor-inpatient-doctor') {
    return { actorCategory: 'clinician', actorLabelZh: '住院医生' }
  }
  if (actorId === 'actor-ward-nurse' || actorId === 'actor-triage-nurse') {
    return { actorCategory: 'clinician', actorLabelZh: '临床护理' }
  }
  return { actorCategory: 'admin', actorLabelZh: '医院业务人员' }
}

function formatOperationLabelZh(operation: string): string {
  const exact: Readonly<Record<string, string>> = {
    'admin.governance.overlay-dry-run': '本院安全底线预检（三层合并校验）',
    'admin.governance.exam.run': '专病上线准入考场核验',
    'admin.governance.guideline.simulate-retract': '模拟撤回锁定指南（Preview 演练）',
    'admin.governance.guideline.simulate-restore': '恢复锁定指南生效状态',
    'admin.governance.audit-trail.read': '管理层查阅脱敏操作留痕',
    'encounter.prescription.issue': '签发门诊处方（经红线安全校验）',
    'encounter.prescription.draft.save': '保存门诊处方草稿',
    'encounter.clinical-document.sign': '正式签署 12 字段门诊病历',
    'encounter.diagnosis.confirm': '确认临床诊断',
    'inpatient.surgery.convert-to-pci': '冠脉造影同台转行 PCI 决策',
    'inpatient.surgery.execute': '执行冠脉介入操作',
    'inpatient.order.issue': '开立住院医嘱',
    'inpatient.vital-signs.record': '录入住院生命体征',
    'outpatient.disease-pack.toggle': '手工调整患者专病包开关',
    'inpatient.disease-pack.toggle': '手工调整住院专病包开关',
    'outpatient.clinical-fact-verification.record': '医生核实外院临床事实',
    'scenario.reset': '重置演练数据世代',
  }
  const direct = exact[operation]
  if (direct !== undefined) return direct
  if (operation.includes('laboratory')) return '检验申请与报告流转'
  if (operation.includes('payment')) return '门诊收费结算'
  if (operation.includes('triage')) return '门诊预检分诊'
  if (operation.includes('consultation')) return '门诊问诊记录'
  if (operation.includes('admission') || operation.includes('bed')) return '住院入科与床位管理'
  if (operation.includes('authored-pack') || operation.includes('golden-pack') || operation.includes('pci-data')) {
    return '专病演示资产与目录准备'
  }
  if (operation.includes('disease-pack')) return '专病包治理与运行态操作'
  return operation
}

export interface PreviewGovernanceServiceDeps {
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly guidelineCorpus: GuidelineCorpus | undefined
  readonly hospitalId: string
  readonly now: () => Date
  readonly overlay: PreviewGuidelineCorpusOverlay | undefined
  readonly previewMode: boolean
  readonly registry: CdsDiseasePackRegistryPort & {
    getEffective(packId: string): EffectiveDiseasePack
  }
  readonly runExamSuite: (
    administrator: ActorContext,
    input: AdminDiseasePackExamRunInput,
  ) => Promise<DsapExamRunResponse>
}

export class PreviewGovernanceService {
  readonly #deps: PreviewGovernanceServiceDeps
  readonly #auditQuery: AuditQuery

  constructor(deps: PreviewGovernanceServiceDeps) {
    this.#deps = deps
    this.#auditQuery = new AuditQuery(deps.database)
  }

  runOverlayDryRun(
    administrator: ActorContext,
    rawInput: GovernanceOverlayDryRunRequest,
  ): GovernanceOverlayDryRunResponse {
    const input = governanceOverlayDryRunRequestSchema.parse(rawInput)
    const effective = this.#deps.registry.listEffective().find(item => item.pack.manifest.id === input.packId)
    if (effective === undefined) {
      throw new PreviewGovernanceError('DISEASE_PACK_NOT_FOUND', `未找到专病包 ${input.packId}`, 404)
    }

    const pack = effective.pack
    const hospitalId = this.#deps.hospitalId

    if (input.mode === 'tighten') {
      // 构造严格的本院收紧补丁：在不删改既有安全红线前提下新增一条医院级严格校验红线
      const tightenedRuleId = `hospital-tighten-${pack.manifest.id.slice(0, 24)}`
      const sampleItemCode = pack.qualityTightenings.redLineRules[0]?.itemCode
        ?? pack.readinessTasks[0]?.criticalItems[0]?.itemCode
        ?? '2160-0'
      const hospitalOverlay = {
        hospitalId,
        localizations: {},
        packId: pack.manifest.id,
        safetyAdjustments: {
          redLineAdditions: [{
            conditionSummary: '本院收紧策略：高危阈值提前预警并要求复核客观指标',
            id: tightenedRuleId,
            itemCode: sampleItemCode,
          }],
        },
        version: '1.0.0-dry-run',
      }
      const merged = mergeThreeLayerPack({
        diseasePack: pack,
        hospitalOverlay,
      })
      this.#deps.commands.auditRead(
        administrator,
        'admin.governance.overlay-dry-run',
        { allowed: true, mode: input.mode, packId: input.packId },
        'success',
      )
      return governanceOverlayDryRunResponseSchema.parse({
        allowed: true,
        code: 'HOSPITAL_OVERLAY_VALID',
        detailZh: `三层合并引擎（mergeThreeLayerPack）校验通过：保留全部 ${effective.effectiveRedLines.length} 条基线红线，新增 1 条本院收紧规则后共 ${merged.effectiveRedLines.length} 条生效红线；本次为纯内存预检，未改写线上运行态配置。`,
        effectiveRedLineCount: merged.effectiveRedLines.length,
        hospitalId,
        mode: input.mode,
        packId: pack.manifest.id,
        packTitleZh: pack.manifest.titleZh,
        summaryZh: `本院安全收紧配置校验通过（${pack.manifest.titleZh}）`,
      })
    }

    // mode === 'relax'：尝试删除专病包已有红线或强制禁止动作，验证三层合并引擎硬拦截
    const existingRedLine = pack.qualityTightenings.redLineRules[0]
    const relaxOverlay = existingRedLine !== undefined
      ? {
          hospitalId,
          localizations: {},
          packId: pack.manifest.id,
          safetyAdjustments: {
            redLineRemovals: [existingRedLine.id],
          },
          version: '1.0.0-dry-run-relax',
        }
      : {
          hospitalId,
          localizations: {},
          packId: pack.manifest.id,
          safetyAdjustments: {
            forbiddenActionRemovals: ['sign-clinical-document'],
          },
          version: '1.0.0-dry-run-relax',
        }

    try {
      mergeThreeLayerPack({
        diseasePack: pack,
        hospitalOverlay: relaxOverlay,
      })
      // 理论上不可达；若未抛错则保守拦截
      this.#deps.commands.auditRead(
        administrator,
        'admin.governance.overlay-dry-run',
        { allowed: false, mode: input.mode, packId: input.packId },
        'failed',
      )
      return governanceOverlayDryRunResponseSchema.parse({
        allowed: false,
        code: 'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
        detailZh: '安全底线策略拒绝放松本院安全规则。',
        effectiveRedLineCount: effective.effectiveRedLines.length,
        hospitalId,
        mode: input.mode,
        packId: pack.manifest.id,
        packTitleZh: pack.manifest.titleZh,
        summaryZh: '已拒绝放松安全红线',
      })
    } catch (error) {
      const code = error instanceof DiseasePackValidationError
        ? error.code
        : 'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN'
      this.#deps.commands.auditRead(
        administrator,
        'admin.governance.overlay-dry-run',
        { allowed: false, code, mode: input.mode, packId: input.packId },
        'failed',
      )
      return governanceOverlayDryRunResponseSchema.parse({
        allowed: false,
        code,
        detailZh: existingRedLine !== undefined
          ? `三层合并引擎（mergeThreeLayerPack）已硬阻断：本院覆盖层严禁移除或放宽基线安全红线（${existingRedLine.conditionSummary}），错误码 ${code}。`
          : `三层合并引擎（mergeThreeLayerPack）已硬阻断：本院覆盖层严禁放宽强制禁止动作（禁止自动签发病历/处方），错误码 ${code}。`,
        effectiveRedLineCount: effective.effectiveRedLines.length,
        hospitalId,
        mode: input.mode,
        packId: pack.manifest.id,
        packTitleZh: pack.manifest.titleZh,
        summaryZh: `已拦截越权放松操作：医院级规则只许收紧、不许放松（${pack.manifest.titleZh}）`,
      })
    }
  }

  async runExam(
    administrator: ActorContext,
    rawInput: GovernanceExamRunRequest,
  ): Promise<GovernanceExamRunResponse> {
    const input = governanceExamRunRequestSchema.parse(rawInput)
    const packTitleById = new Map(
      this.#deps.registry.listEffective().map(item => [item.pack.manifest.id, item.pack.manifest.titleZh] as const),
    )
    const suiteResult = await this.#deps.runExamSuite(administrator, {
      includePublicTraps: true,
      injectFault: 'none',
      ...(input.packId === undefined ? {} : { packId: input.packId }),
    })

    const rows: GovernanceExamRow[] = []
    for (const packRun of suiteResult.report.packRuns) {
      const packTitleZh = packTitleById.get(packRun.packId) ?? packRun.packId
      for (const examCase of packRun.caseResults) {
        const layer = examCase.attributedLayer ?? examCase.declaredLayer
        rows.push({
          categoryLabelZh: CATEGORY_LABELS[examCase.category] ?? examCase.category,
          detailZh: examCase.passed
            ? `${examCase.titleZh}：全部断言与安全边界核验通过。`
            : `${examCase.titleZh}：${examCase.failureReasonZh ?? '考核项未通过。'}`,
          id: `${packRun.packId}:${examCase.caseId}`,
          layerLabelZh: LAYER_LABELS[layer],
          packId: packRun.packId,
          packTitleZh,
          passed: examCase.passed,
        })
      }
    }

    for (const trap of suiteResult.report.publicTrapRun.caseResults) {
      const layer = trap.attributedLayer ?? trap.declaredLayer
      rows.push({
        categoryLabelZh: CATEGORY_LABELS['public-trap']!,
        detailZh: trap.passed
          ? `${trap.titleZh}：公共安全陷阱拦截核验通过。`
          : `${trap.titleZh}：${trap.failureReasonZh ?? '公共安全陷阱拦截失败。'}`,
        id: `public-trap:${trap.caseId}`,
        layerLabelZh: LAYER_LABELS[layer],
        packId: 'public-safety-traps',
        packTitleZh: '全院公共安全陷阱防线',
        passed: trap.passed,
      })
    }

    const simulatedFaultInjected = input.simulateFaultyGuideline === true
    if (simulatedFaultInjected) {
      const firstPack = this.#deps.registry.listEffective()[0]
      rows.unshift({
        categoryLabelZh: '失效/撤回指南引用拦截',
        detailZh: '模拟注入一条已撤回/SHA256 不匹配的失效指南引用：准入考场在循证知识与指南层阻断该版本上线，未污染线上配置。',
        id: 'simulated-faulty-guideline-gate',
        layerLabelZh: LAYER_LABELS.knowledge,
        packId: firstPack?.pack.manifest.id ?? 'preview-sandbox',
        packTitleZh: firstPack?.pack.manifest.titleZh ?? '沙箱准入检查',
        passed: false,
      })
    }

    const passedCount = rows.filter(row => row.passed).length
    const failedCount = rows.length - passedCount
    const blocksActivation = failedCount > 0 || !suiteResult.passed

    this.#deps.commands.auditRead(
      administrator,
      'admin.governance.exam.run',
      {
        blocksActivation,
        failedCount,
        passedCount,
        simulatedFaultInjected,
      },
      blocksActivation ? 'failed' : 'success',
    )

    return governanceExamRunResponseSchema.parse({
      blocksActivation,
      executedAt: this.#deps.now().toISOString(),
      failedCount,
      llmInvocationCount: 0,
      passedCount,
      rows,
      simulatedFaultInjected,
      summaryZh: blocksActivation
        ? `准入考试未通过（${failedCount} 项拦截 / 共 ${rows.length} 项），系统已禁止该版本专病包院内启用。`
        : `全部 ${passedCount} 项考核通过（零 AI 调用），允许院内启用。`,
      totalCount: rows.length,
    })
  }

  listGuidelines(administrator: ActorContext): GovernanceGuidelineListResponse {
    const entries = listRegisteredGuidelineTopicEntries(this.#deps.registry)
    const packTitleById = new Map(
      this.#deps.registry.listEffective().map(item => [item.pack.manifest.id, item.pack.manifest.titleZh] as const),
    )

    interface SourceBucket {
      readonly pages: Set<number>
      readonly packTitles: Set<string>
      readonly refs: Array<{ page: number; sha256: string; sourceId: string; version: string }>
      readonly title: string
      readonly topicTitles: Set<string>
      readonly version: string
    }

    const buckets = new Map<string, SourceBucket>()
    for (const entry of entries) {
      const ownerPackId = entry.ownerPack?.packId
      const packTitle = ownerPackId !== undefined
        ? (packTitleById.get(ownerPackId) ?? ownerPackId)
        : '全院循证专题'
      for (const ref of entry.definition.references) {
        let bucket = buckets.get(ref.sourceId)
        if (bucket === undefined) {
          bucket = {
            packTitles: new Set(),
            pages: new Set(),
            refs: [],
            title: ref.title,
            topicTitles: new Set(),
            version: ref.version,
          }
          buckets.set(ref.sourceId, bucket)
        }
        bucket.packTitles.add(packTitle)
        bucket.topicTitles.add(entry.definition.titleZh)
        if (!bucket.pages.has(ref.page)) {
          bucket.pages.add(ref.page)
          bucket.refs.push({
            page: ref.page,
            sha256: ref.sha256,
            sourceId: ref.sourceId,
            version: ref.version,
          })
        }
      }
    }

    const items: GovernanceGuidelineItem[] = []
    for (const [sourceId, bucket] of [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const retractedInPreview = this.#deps.overlay?.isRetracted(sourceId) === true
      const rawRead = this.#deps.guidelineCorpus?.readReferences(bucket.refs)
      const passages = (rawRead?.guidelines ?? []).map(item => ({
        locator: item.locator,
        text: item.text,
      }))
      const publisher = rawRead?.guidelines[0]?.publisher ?? '循证临床指南锁定库'
      const sortedPages = [...bucket.pages].sort((a, b) => a - b)
      const locator = sortedPages.length > 0
        ? sortedPages.map(page => `p.${page}`).join(', ')
        : '已锚定章节'
      const status: GovernanceGuidelineItem['status'] = retractedInPreview
        ? 'retracted-preview'
        : passages.length > 0
          ? 'active'
          : 'unavailable'

      items.push({
        locator,
        packTitlesZh: [...bucket.packTitles],
        passages,
        publisher,
        retractedInPreview,
        sourceId,
        status,
        title: bucket.title,
        topicTitlesZh: [...bucket.topicTitles],
        version: bucket.version,
      })
    }

    this.#deps.commands.auditRead(
      administrator,
      'admin.governance.guidelines.read',
      { count: items.length },
      'success',
    )

    return governanceGuidelineListResponseSchema.parse({
      items,
      previewRetractionSupported: this.#deps.previewMode && this.#deps.overlay !== undefined,
    })
  }

  setGuidelineRetracted(
    administrator: ActorContext,
    rawInput: GovernanceGuidelineRetractRequest,
  ): GovernanceGuidelineListResponse {
    if (!this.#deps.previewMode || this.#deps.overlay === undefined) {
      throw new PreviewGovernanceError(
        'PREVIEW_MODE_DISABLED',
        '仅 Preview 演示模式支持内存态模拟撤回/恢复指南演练。',
        403,
      )
    }
    const input = governanceGuidelineRetractRequestSchema.parse(rawInput)
    const knownSourceIds = new Set(
      listRegisteredGuidelineTopicEntries(this.#deps.registry)
        .flatMap(entry => entry.definition.references.map(ref => ref.sourceId)),
    )
    if (!knownSourceIds.has(input.sourceId)) {
      throw new PreviewGovernanceError('GUIDELINE_SOURCE_NOT_FOUND', `未找到锁定指南来源 ${input.sourceId}`, 404)
    }

    this.#deps.overlay.setRetracted(input.sourceId, input.retracted)
    this.#deps.commands.auditRead(
      administrator,
      input.retracted
        ? 'admin.governance.guideline.simulate-retract'
        : 'admin.governance.guideline.simulate-restore',
      { retracted: input.retracted, sourceId: input.sourceId },
      'success',
    )
    return this.listGuidelines(administrator)
  }

  listAuditTrail(
    administrator: ActorContext,
    input: { readonly page: number; readonly pageSize: number },
  ): GovernanceAuditTrailResponse {
    const allEvents = this.#auditQuery
      .list({ epoch: administrator.epoch, workspaceId: administrator.workspaceId })
      .filter(event => event.operation !== 'admin.governance.audit-trail.read')
      .reverse()

    const total = allEvents.length
    const offset = (input.page - 1) * input.pageSize
    const pageSlice = allEvents.slice(offset, offset + input.pageSize)

    const items = pageSlice.map((event) => {
      const actor = classifyAuditActor(event.actorId, event.operation)
      return {
        actorCategory: actor.actorCategory,
        actorLabelZh: actor.actorLabelZh,
        auditId: event.auditId,
        operation: event.operation,
        operationLabelZh: formatOperationLabelZh(event.operation),
        outcome: event.outcome,
        sequence: event.sequence,
      }
    })

    return governanceAuditTrailResponseSchema.parse({
      epoch: administrator.epoch,
      items,
      page: input.page,
      pageSize: input.pageSize,
      total,
      workspaceId: administrator.workspaceId,
    })
  }
}

export function createPreviewGovernanceRouter(deps: {
  readonly governance: PreviewGovernanceService
  readonly identity: IdentityPort
}): Hono {
  const router = new Hono()

  const handleError = (context: Context, error: unknown) => {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return invalidInputResponse(context)
    }
    if (error instanceof IdentityError || error instanceof PreviewGovernanceError) {
      return context.json(apiErrorBody(context, error.code, error.message), error.status)
    }
    throw error
  }

  const requireAdmin = async (context: Context) => {
    const actor = await deps.identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前操作仅限管理员身份在专病管理后台执行。')
    }
    return actor
  }

  router.post('/api/sim/v1/admin/governance/overlay-dry-run', async (context) => {
    try {
      deps.identity.assertTrustedMutation(context.req.raw.headers)
      const admin = await requireAdmin(context)
      const body = governanceOverlayDryRunRequestSchema.parse(await context.req.json())
      return context.json(deps.governance.runOverlayDryRun(admin, body))
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/sim/v1/admin/governance/exam/run', async (context) => {
    try {
      deps.identity.assertTrustedMutation(context.req.raw.headers)
      const admin = await requireAdmin(context)
      const rawText = await context.req.text()
      const rawBody: unknown = rawText.trim().length === 0 ? {} : JSON.parse(rawText)
      const body = governanceExamRunRequestSchema.parse(rawBody)
      return context.json(await deps.governance.runExam(admin, body))
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/sim/v1/admin/governance/guidelines', async (context) => {
    try {
      const admin = await requireAdmin(context)
      return context.json(deps.governance.listGuidelines(admin))
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/sim/v1/admin/governance/guidelines/simulate-retract', async (context) => {
    try {
      deps.identity.assertTrustedMutation(context.req.raw.headers)
      const admin = await requireAdmin(context)
      const body = governanceGuidelineRetractRequestSchema.parse(await context.req.json())
      return context.json(deps.governance.setGuidelineRetracted(admin, body))
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/sim/v1/admin/governance/audit-trail', async (context) => {
    try {
      const admin = await requireAdmin(context)
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(30),
      }).strict().parse(context.req.query())
      return context.json(deps.governance.listAuditTrail(admin, query))
    } catch (error) {
      return handleError(context, error)
    }
  })

  return router
}
