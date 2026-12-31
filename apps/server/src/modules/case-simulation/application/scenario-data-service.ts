import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { authoredCasePackSummarySchema } from '@clinmesh/contracts/inpatient-pci-data'
import { AuthoredCasePackError } from '../domain/errors.ts'
import type { CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import type { goldenCasePackPrepareRequestSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { randomUUID } from 'node:crypto'
import {
  administratorCaseTruthSchema,
  latestTargetHistoryStart,
  scenarioGenerationJobSchema,
  scenarioGenerationRequestSchema,
  syntheticPatientProfileDetailSchema,
  syntheticPatientProfileListSchema,
  syntheticPatientProfileSchema,
  type ScenarioGenerationJob,
  type ScenarioGenerationRequest,
  type ScenarioGenerationTarget,
  type SyntheticPatientIdentity,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import {
  CommandReceiptNotFoundError,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
} from '../../../kernel/index.ts'
import type { AccessJudgmentPort, PatientChannelPort } from '../../identity/ports.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import {
  ScenarioGenerationProviderError,
  type CaseSourceKeepCriteria,
  type ScenarioGenerationProvider,
  type SourcePatientCorpus,
} from '../domain/case-source-types.ts'
import { ScenarioDataError } from '../domain/errors.ts'
import {
  compileSyntheaIndexCase,
  SyntheaIndexCaseError,
  type CompiledSyntheaIndexCase,
} from '../domain/golden-case-compiler.ts'
import { createSyntheticPatientProfiles } from '../domain/synthetic-patient-profile.ts'
import type { PatientPersonaRepository } from '../infra/persona-repository.ts'
import type { ScenarioGenerationJobRepository } from '../infra/scenario-generation-job-repository.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import type { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'
import { compiledDsapExtraGoldenCasePack } from '../domain/dsap-golden-case-pack.ts'
import { isChestCt3dGoldenCase } from '../domain/coronary-golden-cases.ts'
import { coronaryPack, coronaryScope } from './coronary-journey.ts'
import { AuthoredCasePackService } from './authored-case-pack-service.ts'
import {
  CasePackMaterializerService,
  type InstalledCasePackResolver,
  type MaterializeCasePackRequest,
} from './case-pack-materializer-service.ts'
import { PciCaseSource } from './pci-case-source-service.ts'

export { ScenarioDataError }

const RETIRED_SYNTHEA_MESSAGE =
  'Synthea dynamic generation is retired; use GoldenCaseCompiler / Authored Case Pack.'

/** 定向生成依赖的影像/病理适配规则，由病例准备服务实现（仅在测试注入自定义 Provider 时使用）。 */
export interface ScenarioGenerationTargets {
  generationHistoryYears(target: ScenarioGenerationTarget): Promise<number | undefined>
  generationKeep(target: ScenarioGenerationTarget): Promise<CaseSourceKeepCriteria | undefined>
  generationTargetMet(target: ScenarioGenerationTarget, candidate: {
    birthDate: string
    gender: string
    historyResources: Array<{ resource: unknown; sourceReference: string }>
    indexEncounterReference: string
    indexResources: Array<{ resource: unknown; sourceReference: string }>
    sourceHash: string
  }): Promise<boolean>
  prepareBatch(target: ScenarioGenerationTarget, input: {
    caseIds: string[]
    context: ActorContext
    idempotencyKey: string
  }): Promise<unknown>
}

const sourceBundleSchema = z.object({
  entry: z.array(z.object({
    fullUrl: z.string().optional(),
    resource: z.object({
      birthDate: z.string().optional(),
      gender: z.string().optional(),
      id: z.string().optional(),
      resourceType: z.string(),
    }).passthrough(),
  }).passthrough()),
}).passthrough()

export class ScenarioDataService {
  handoff?: import('./coronary-handoff.ts').CoronaryHandoff
  readonly #cases: SyntheticCaseRepository
  readonly #commands: CommandExecutor
  readonly #jobs: ScenarioGenerationJobRepository
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #personas: PatientPersonaRepository
  readonly #provider: ScenarioGenerationProvider | undefined
  readonly #resolveInstalledPack: InstalledCasePackResolver | undefined
  readonly #targets: ScenarioGenerationTargets | undefined
  readonly #allowCoronaryJourney: boolean
  readonly #prepareCoronaryClinic: ((actor: ActorContext) => CommandEffect[]) | undefined
  #accessJudgment: AccessJudgmentPort | undefined
  #patientChannel: PatientChannelPort | undefined

  constructor(input: {
    allowCoronaryJourney?: boolean
    prepareCoronaryClinic?: (actor: ActorContext) => CommandEffect[]
    accessJudgment?: AccessJudgmentPort | undefined
    cases: SyntheticCaseRepository
    commands: CommandExecutor
    jobs: ScenarioGenerationJobRepository
    profiles: SyntheticPatientProfileRepository
    personas: PatientPersonaRepository
    /**
     * Optional test-only case-source provider. Production runtime omits this so
     * legacy Synthea dynamic generation stays retired; use `GoldenCaseCompiler`
     * and Authored Case Packs instead.
     */
    provider?: ScenarioGenerationProvider | undefined
    resolveInstalledPack?: InstalledCasePackResolver | undefined
    targets?: ScenarioGenerationTargets | undefined
  }) {
    this.#allowCoronaryJourney = input.allowCoronaryJourney === true
    this.#prepareCoronaryClinic = input.prepareCoronaryClinic
    this.#accessJudgment = input.accessJudgment
    this.#cases = input.cases
    this.#commands = input.commands
    this.#jobs = input.jobs
    this.#profiles = input.profiles
    this.#personas = input.personas
    this.#provider = input.provider
    this.#resolveInstalledPack = input.resolveInstalledPack
    this.#targets = input.targets
  }

  attachAccessJudgment(accessJudgment: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = accessJudgment
  }

  attachPatientChannel(patientChannel: PatientChannelPort | undefined): void {
    this.#patientChannel = patientChannel
  }

  preparePciCaseSource(...args: Parameters<PciCaseSource['prepare']>) {
    return new PciCaseSource(this.#commands, this.#profiles, this.#cases, this.#personas).prepare(...args)
  }

  readAuthoredCasePack(...args: Parameters<AuthoredCasePackService['read']>) {
    return new AuthoredCasePackService(this.#commands, this.#profiles, this.#cases, this.#personas).read(...args)
  }

  prepareAuthoredCasePack(...args: Parameters<AuthoredCasePackService['prepare']>) {
    return new AuthoredCasePackService(this.#commands, this.#profiles, this.#cases, this.#personas).prepare(...args)
  }

  #calendar(context: ActorContext, selection?: CoronarySelection) {
    const scope = coronaryScope(context, selection)
    const date = this.#cases.visitDate(context.workspaceId, context.epoch, scope)
      ?? shanghaiBusinessDate(this.#commands.businessClock.now(context))
    return { scope, date, pack: coronaryPack(scope, date, selection) }
  }

  readGoldenCasePack(context: ActorContext, selection?: CoronarySelection) {
    const summary = new AuthoredCasePackService(
      this.#commands,
      this.#profiles,
      this.#cases,
      this.#personas,
      selection ? this.#calendar(context, selection).pack : compiledDsapExtraGoldenCasePack,
      { allowDoctorSelection: !!selection && this.#allowCoronaryJourney,
        readAuditOperation: selection ? 'coronary-case.selection.read' : 'admin.golden-case-pack.read' },
    ).read(context)
    // Resolve the original materialization before looking at today's generated profile.
    const tracksHandoff = Boolean(selection?.handoff || isChestCt3dGoldenCase(selection?.draftId))
    if (selection && tracksHandoff && this.handoff) {
      const stored = this.handoff.repository.findRun(context, selection)
      if (stored) {
        const receipt = this.#commands.lookupCommandReceiptForScope(context, context.actorId,
          [['synthetic-case.golden-pack.prepare', selection.runId]])
        const original = receipt?.responseJson
          ? z.object({ data: authoredCasePackSummarySchema }).safeParse(JSON.parse(receipt.responseJson))
          : undefined
        const entry = original?.success ? original.data.data.cases.find(item => item.case?.caseId === stored.caseId) : undefined
        const current = this.#cases.get(context.workspaceId, stored.caseId)
        if (current) summary.cases = [{ ...(entry ?? summary.cases[0]!), profileId: stored.profileId, case: current }]
        summary.readyCount = current?.status === 'brief-ready' || current?.status === 'started' || current?.status === 'completed' ? 1 : 0
      }
    }
    const selected = summary.cases[0]?.case
    if (tracksHandoff && selected) summary.handoff = this.handoff?.repository.read(context, selected.caseId)
    return summary
  }

  unfinishedGoldenCases(context: ActorContext) {
    return this.activeGoldenCases(context).map(run => run.selection)
  }

  activeGoldenCases(context: ActorContext) {
    if (!this.#allowCoronaryJourney || !this.handoff || (context.actorKind ?? 'human') !== 'human'
      || !['administrator', 'outpatient-doctor'].includes(context.roleCode)) {
      throw new AuthoredCasePackError('ROLE_NOT_ALLOWED', '无权查看演练', 403)
    }
    return this.handoff.listActiveRuns(context)
  }

  archivedGoldenCases(context: ActorContext) {
    if (!this.#allowCoronaryJourney || !this.handoff || (context.actorKind ?? 'human') !== 'human'
      || !['administrator', 'outpatient-doctor'].includes(context.roleCode)) {
      throw new AuthoredCasePackError('ROLE_NOT_ALLOWED', '无权查看归档演练', 403)
    }
    return this.handoff.listArchivedRuns(context)
  }

  endGoldenCase(
    context: ActorContext,
    selection: CoronarySelection,
    expectedEpoch: string,
    idempotencyKey: string,
    options?: { readonly archiveOtherCaseIds?: string[] | undefined; readonly confirmPending?: boolean | undefined },
  ) {
    return this.#commands.execute({
      context, idempotencyKey, operation: 'coronary-case.end', input: { selection, expectedEpoch, ...(options?.archiveOtherCaseIds && { archiveOtherCaseIds: options.archiveOtherCaseIds }), ...(options?.confirmPending ? { confirmPending: true } : {}) },
      expectedVersions: {}, dataSchema: authoredCasePackSummarySchema,
      authorize: () => {
        if (!this.#allowCoronaryJourney || (context.actorKind ?? 'human') !== 'human'
          || !['administrator', 'outpatient-doctor'].includes(context.roleCode) || context.epoch !== expectedEpoch) {
          throw new AuthoredCasePackError('ROLE_NOT_ALLOWED', '无权结束此次演练', 403)
        }
      },
    }, () => {
      const data = this.readGoldenCasePack(context, selection)
      const selected = data.cases[0]?.case
      if (!selected || !this.handoff || !data.handoff) throw new AuthoredCasePackError('ROLE_NOT_ALLOWED', '找不到本人的演练', 403)
      const archive = options?.archiveOtherCaseIds
      if (archive) {
        const active = this.handoff.listActiveRuns(context).filter(run => run.draftId === selection.draftId)
        const others = active.filter(run => run.caseId !== selected.caseId)
        if (active.length !== others.length + 1 || archive.length !== others.length || others.some(run => !archive.includes(run.caseId))) {
          throw new AuthoredCasePackError('HANDOFF_PENDING', '体验已变化，请重新选择', 409)
        }
        const pendingItems = others.flatMap(run => run.pendingItems)
        if (pendingItems.length && !options.confirmPending) {
          throw new AuthoredCasePackError('HANDOFF_PENDING', '请先核对未完成事项', 409, { pendingItems })
        }
        const effects = others.map(run => {
          if (!this.handoff!.repository.setStage(context, run.caseId, 'ended')) {
            throw new AuthoredCasePackError('HANDOFF_PENDING', '体验已变化，请重新选择', 409)
          }
          return { kind: 'updated' as const, reference: 'CoronaryHandoff/' + run.caseId, versionId: 'ended' }
        })
        return { data, effects }
      }
      if (data.handoff.stage === 'ended') return { data, effects: [] }
      if (data.handoff.outpatientCaseId) {
        const visit = this.handoff.outpatient.resolveOutpatientSubjectSummary?.(context, data.handoff.outpatientCaseId)
        if (!visit || visit.status === 'completed' || visit.encounterStatus === 'completed') {
          throw new AuthoredCasePackError('HANDOFF_PENDING', '该次门诊已完诊或不存在，无需结束演练', 409)
        }
        const { pendingItems } = this.handoff.inspectCaseRunState(context, data.handoff.outpatientCaseId)
        if (pendingItems.length > 0 && options?.confirmPending !== true) {
          throw new AuthoredCasePackError(
            'HANDOFF_PENDING',
            '这次体验还有未完成事项，请确认后再结束',
            409,
            { pendingItems },
          )
        }
      } else if (!(data.handoff.stage === 'registration' && selected.status === 'brief-ready')) {
        throw new AuthoredCasePackError('HANDOFF_PENDING', '请先核对挂号状态后再结束演练', 409)
      }
      if (!this.handoff.repository.setStage(context, selected.caseId, 'ended')) {
        throw new AuthoredCasePackError('HANDOFF_PENDING', '该次演练状态已变化，请刷新后重试', 409)
      }
      data.handoff.stage = 'ended'
      return { data, effects: [{ kind: 'updated' as const, reference: 'CoronaryHandoff/' + selected.caseId, versionId: 'ended' }] }
    })
  }

  async prepareGoldenCasePack(context: ActorContext, input: z.infer<typeof goldenCasePackPrepareRequestSchema>['input'], idempotencyKey: string) {
    const instantCt = input.journey === 'coronary-outpatient' && isChestCt3dGoldenCase(input.selection?.draftId)
    const effectiveSelection: CoronarySelection | undefined = instantCt && input.selection
      ? {
          ...input.selection,
          handoff: 'automatic',
          participation: 'human',
          previsitMode: 'human',
        }
      : input.selection
    const effectiveInput = effectiveSelection === input.selection
      ? input
      : { ...input, selection: effectiveSelection }
    const calendar = effectiveInput.journey ? this.#calendar(context, effectiveSelection) : undefined
    const pack = calendar?.pack ?? compiledDsapExtraGoldenCasePack
    let hasCompletedReceipt = false
    if (instantCt) {
      const allowed = context.roleCode === 'administrator'
        || (this.#allowCoronaryJourney && context.roleCode === 'outpatient-doctor' && context.actorKind !== 'agent')
      if (!allowed) {
        throw new AuthoredCasePackError('ROLE_NOT_ALLOWED', '只有管理员或门诊医生可以启动黄金案例演示', 403)
      }
      if (effectiveInput.expectedEpoch !== context.epoch) {
        throw new AuthoredCasePackError('AUTHORED_CASE_PACK_EPOCH_CONFLICT', '专病病例包准备意图所属数据世代已变化', 409)
      }
      try {
        const existingReceipt = this.#commands.readReceipt(
          context,
          'synthetic-case.golden-pack.prepare',
          idempotencyKey,
          'workspace',
        )
        hasCompletedReceipt = existingReceipt.status === 'completed'
      } catch (error) {
        if (!(error instanceof CommandReceiptNotFoundError)) throw error
      }
      if (!hasCompletedReceipt) {
        if (!this.handoff || !this.#allowCoronaryJourney || (context.actorKind ?? 'human') !== 'human') {
          throw new ScenarioDataError('ROLE_NOT_ALLOWED', '当前模式无法启动三维影像黄金病例')
        }
        // If a previous chest-ct-3d attempt materialized the case but failed before publishing the CT report,
        // allow retrying with a new idempotency key to recover that unfinished run in-place instead of stranding it.
        const incompleteRun = effectiveInput.restart === true
          ? undefined
          : this.handoff.findIncompleteChestCt3dActiveRun(context)
        if (incompleteRun !== undefined && incompleteRun.outpatientCaseId && incompleteRun.encounterId) {
          await this.handoff.preflightChestCt3d(context, calendar!.pack.cases[0]!)
          await this.handoff.completeChestCt3dDemoSetup({
            actor: context,
            syntheticCaseId: incompleteRun.caseId,
            outpatientCaseId: incompleteRun.outpatientCaseId,
            encounterId: incompleteRun.encounterId,
          })
          const recoveredHandoff = this.handoff.repository.read(context, incompleteRun.caseId)
          const existingCase = this.#cases.get(context.workspaceId, incompleteRun.caseId)
          if (recoveredHandoff && existingCase) {
            const compiledCase = pack.cases[0]!
            const summaryResult = this.#commands.execute({
              authorize: () => {},
              context,
              dataSchema: authoredCasePackSummarySchema,
              expectedVersions: {},
              idempotencyKey,
              idempotencyScope: 'workspace',
              input: effectiveInput,
              operation: 'synthetic-case.golden-pack.prepare',
            }, () => ({
              data: {
                cases: [{
                  case: existingCase,
                  draftId: compiledCase.definition.id,
                  profileId: existingCase.profileId,
                  recommendedEntry: compiledCase.definition.recommendedEntry,
                  sourceHash: compiledCase.source.hash,
                  title: compiledCase.definition.title,
                  titleEn: compiledCase.definition.titleEn,
                }],
                name: pack.name,
                nameEn: pack.nameEn,
                packageId: pack.id,
                packageVersion: pack.version,
                readyCount: 1,
                totalCount: 1,
              },
              effects: [],
            }))
            return {
              ...summaryResult,
              data: {
                ...summaryResult.data,
                handoff: recoveredHandoff,
              },
            }
          }
        }
        this.handoff.assertNoUnconfirmedActiveConflict(context, effectiveSelection!, {
          restart: effectiveInput.restart,
          confirmPending: effectiveInput.confirmPending,
        })
        await this.handoff.preflightChestCt3d(context, calendar!.pack.cases[0]!)
      }
    }
    let previsitEntryPath: string | undefined
    const result = new AuthoredCasePackService(
      this.#commands,
      this.#profiles,
      this.#cases,
      this.#personas,
      pack,
      {
        allowDoctorSelection: !!effectiveInput.journey && !!effectiveSelection && this.#allowCoronaryJourney,
        selected: current => {
          if (calendar) this.#cases.saveVisitDate(context.workspaceId, context.epoch, calendar.scope, current.caseId, calendar.date)
          if (effectiveSelection?.handoff && effectiveInput.journey) {
            if (!this.handoff || !this.#allowCoronaryJourney || (context.actorKind ?? 'human') !== 'human') {
              throw new ScenarioDataError('ROLE_NOT_ALLOWED', '当前模式无法自动交接')
            }
            previsitEntryPath = this.handoff.select(context, current, effectiveSelection, {
              restart: effectiveInput.restart,
              confirmPending: effectiveInput.confirmPending,
            })?.previsitEntryPath
          }
        },
        prepareOperation: 'synthetic-case.golden-pack.prepare',
        prepareCatalog: effectiveInput.journey && !instantCt ? this.#prepareCoronaryClinic : undefined,
      },
    ).prepare(context, effectiveInput, idempotencyKey)
    const selectedCaseId = result.data.cases[0]?.case?.caseId
    if (!effectiveInput.journey || !effectiveSelection?.handoff || !selectedCaseId || !this.handoff) {
      return previsitEntryPath ? { ...result, previsitEntryPath } : result
    }
    let handoff = this.handoff.repository.read(context, selectedCaseId)
    if (!handoff) {
      return previsitEntryPath ? { ...result, previsitEntryPath } : result
    }
    // Always verify and complete chest CT demo setup even on receipt replay so a retry after
    // partial setup failure recovers cleanly (no-op when CT report is already published).
    if (instantCt && handoff.outpatientCaseId && handoff.encounterId) {
      await this.handoff.completeChestCt3dDemoSetup({
        actor: context,
        syntheticCaseId: selectedCaseId,
        outpatientCaseId: handoff.outpatientCaseId,
        encounterId: handoff.encounterId,
      })
      handoff = this.handoff.repository.read(context, selectedCaseId) ?? handoff
    }

    const effectivePrevisitMode = effectiveSelection.previsitMode ?? effectiveSelection.participation
    let patientEntryPath = instantCt ? undefined : previsitEntryPath
    if (!instantCt && !patientEntryPath && effectivePrevisitMode === 'human' && handoff.registrationId && this.#patientChannel?.issue !== undefined) {
      try {
        const issued = this.#patientChannel.issue(
          context,
          { scopeKind: 'previsit', scopeId: handoff.registrationId },
          'coronary-previsit-entry-' + selectedCaseId,
        )
        if (issued.entryPath?.startsWith('/p/previsit#')) {
          patientEntryPath = issued.entryPath
        }
      } catch {
        // Actors without direct patient-channel issuance rights (e.g. administrator) omit patientEntryPath.
      }
    }
    return {
      ...result,
      ...(patientEntryPath === undefined ? {} : { previsitEntryPath: patientEntryPath }),
      data: {
        ...result.data,
        handoff: {
          ...handoff,
          ...(patientEntryPath === undefined ? {} : { patientEntryPath }),
        },
      },
    }
  }

  materializeCasePack(input: {
    readonly context: ActorContext
    readonly request: MaterializeCasePackRequest
    readonly idempotencyKey: string
  }) {
    return new CasePackMaterializerService({
      commands: this.#commands,
      profiles: this.#profiles,
      cases: this.#cases,
      personas: this.#personas,
      resolveInstalledPack: this.#resolveInstalledPack,
    }).materialize({
      context: input.context,
      packId: input.request.packId,
      version: input.request.version,
      expectedEpoch: input.request.expectedEpoch,
      idempotencyKey: input.idempotencyKey,
    })
  }

  async capabilities(context: ActorContext) {
    this.#assertAdministrator(context)
    if (this.#provider === undefined) {
      return {
        items: [{
          available: false,
          maxPopulation: 0,
          modules: [] as string[],
          providerId: 'synthea' as const,
          providerName: 'Synthea',
          targetedGeneration: false,
          unavailableReason: RETIRED_SYNTHEA_MESSAGE,
        }],
      }
    }
    return { items: [await this.#provider.capabilities()] }
  }

  async enqueueGeneration(input: {
    context: ActorContext
    idempotencyKey: string
    request: ScenarioGenerationRequest
  }) {
    this.#assertAdministrator(input.context)
    const provider = await this.#assertProviderAvailable(input.request)
    if (input.request.target !== undefined && !(await provider.capabilities()).targetedGeneration) {
      throw new ScenarioDataError('PROVIDER_NOT_AVAILABLE', 'The Synthea Provider does not support targeted generation')
    }
    const now = new Date().toISOString()
    const job = scenarioGenerationJobSchema.parse({
      caseIds: [],
      createdAt: now,
      error: null,
      finishedAt: null,
      jobId: `scenario-generation-job-${randomUUID()}`,
      profileIds: [],
      request: input.request,
      startedAt: null,
      status: 'queued',
      updatedAt: now,
      workspaceId: input.context.workspaceId,
    })
    return this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: scenarioGenerationJobSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: input.request,
      operation: 'scenario-generation-job.create',
    }, () => {
      this.#jobs.create(job, input.context)
      return {
        data: job,
        effects: [{
          kind: 'created' as const,
          reference: `ScenarioGenerationJob/${job.jobId}`,
          versionId: '1',
        }],
      }
    })
  }

  getGenerationJob(context: ActorContext, jobId: string): ScenarioGenerationJob {
    this.#assertAdministrator(context)
    const job = this.#jobs.get(context.workspaceId, jobId)
    if (job === undefined) {
      throw new ScenarioDataError('GENERATION_JOB_NOT_FOUND', 'The generation job was not found')
    }
    return job
  }

  async processNextGenerationJob(signal?: AbortSignal): Promise<ScenarioGenerationJob | undefined> {
    if (this.#provider === undefined) return undefined
    const claimed = this.#jobs.claimNext(new Date().toISOString())
    if (claimed === undefined) return undefined
    const { target } = claimed.request
    let completedJob: ScenarioGenerationJob
    try {
      const provider = await this.#assertProviderAvailable(claimed.request)
      const keep = target === undefined ? undefined : await this.#targetKeep(provider, target, claimed.request.timeRange)
      const generated = await this.#generateUsableCorpus(provider, claimed.request, signal, keep)
      const createdAt = new Date().toISOString()
      const profiles = createSyntheticPatientProfiles({
        batchId: `synthea-batch-${claimed.jobId}`,
        batchName: claimed.request.name,
        createdAt,
        request: generated.request,
        sources: generated.corpus.sources,
        workspaceId: claimed.workspaceId,
      })
      const sourceHash = canonicalJsonHash(
        generated.corpus.sources.map(source => source.hash),
      )
      completedJob = this.#commands.execute({
        context: claimed.actorContext,
        contextRequirement: 'known',
        dataSchema: scenarioGenerationJobSchema,
        expectedVersions: {},
        idempotencyKey: `${claimed.jobId}:complete`,
        idempotencyScope: 'workspace',
        input: { jobId: claimed.jobId, sourceHash },
        operation: 'scenario-generation-job.complete',
      }, () => {
        const restoredProfiles = new Set(this.#profiles.createBatch(profiles, claimed.createdByActorId))
        const cases = profiles.map((profile) => {
          const compiled = generated.casesByPatientId.get(profile.source.patientId)
          if (compiled === undefined) throw new Error('Generated Profile has no compiled Case')
          const existing = this.#cases.getByProfileRevision(profile.workspaceId, profile.profileId, profile.revision)
          if (existing?.status === 'retired' && restoredProfiles.has(profile.profileId)) {
            return this.#cases.restoreRetired(profile.workspaceId, existing.caseId, new Date().toISOString())
          }
          return existing ?? this.#cases.createFromProfile({
            actorId: claimed.createdByActorId,
            compiled,
            profile,
          })
        })
        const completed = this.#jobs.complete(claimed, {
          caseIds: cases.map(item => item.caseId),
          profileIds: profiles.map(profile => profile.profileId),
        }, new Date().toISOString())
        return {
          data: completed,
          effects: [
            ...profiles.map((profile) => {
              const stored = restoredProfiles.has(profile.profileId)
                ? this.#profiles.get(profile.workspaceId, profile.profileId)
                : profile
              if (stored === undefined) throw new Error('The restored Synthetic Patient Profile was not found')
              return {
                kind: restoredProfiles.has(profile.profileId) ? 'updated' as const : 'created' as const,
                reference: `SyntheticPatientProfile/${profile.profileId}`,
                versionId: String(stored.revision),
              }
            }),
            ...cases.map(item => ({
              kind: restoredProfiles.has(item.profileId) ? 'updated' as const : 'created' as const,
              reference: `SyntheticCase/${item.caseId}`,
              versionId: String(item.revision),
            })),
            {
              kind: 'updated' as const,
              reference: `ScenarioGenerationJob/${claimed.jobId}`,
              versionId: completed.updatedAt,
            },
          ],
        }
      }).data
    } catch (error) {
      const now = new Date().toISOString()
      const transition = signal?.aborted === true ? 'requeue' : 'fail'
      return this.#commands.execute({
        context: claimed.actorContext,
        contextRequirement: 'known',
        dataSchema: scenarioGenerationJobSchema,
        expectedVersions: {},
        idempotencyKey: `${claimed.jobId}:${transition}:${claimed.startedAt ?? now}`,
        idempotencyScope: 'workspace',
        input: { jobId: claimed.jobId, transition },
        operation: `scenario-generation-job.${transition}`,
      }, () => {
        const transitioned = transition === 'requeue'
          ? this.#jobs.requeue(claimed, now)
          : this.#jobs.fail(claimed, {
              code: error instanceof ScenarioGenerationProviderError || error instanceof SyntheaIndexCaseError
                ? error.code
                : 'GENERATION_FAILED',
              message: error instanceof ScenarioGenerationProviderError || error instanceof SyntheaIndexCaseError
                ? error.message
                : 'Synthea patient generation failed',
            }, now)
        return {
          data: transitioned,
          effects: [{
            kind: 'updated' as const,
            reference: `ScenarioGenerationJob/${claimed.jobId}`,
            versionId: transitioned.updatedAt,
          }],
        }
      }).data
    }
    if (target !== undefined && this.#targets !== undefined) {
      const pathology = target.kind === 'pathology-profile'
      try {
        await this.#targets.prepareBatch(target, {
          caseIds: completedJob.caseIds,
          context: claimed.actorContext,
          idempotencyKey: `${claimed.jobId}:${pathology ? 'pathology' : 'imaging'}-preparation`,
        })
      } catch {
        const code = pathology ? 'PATHOLOGY_PREPARATION_FAILED' : 'IMAGING_PREPARATION_FAILED'
        return this.#commands.execute({
          context: claimed.actorContext,
          contextRequirement: 'known',
          dataSchema: scenarioGenerationJobSchema,
          expectedVersions: {},
          idempotencyKey: `${claimed.jobId}:warn`,
          idempotencyScope: 'workspace',
          input: { jobId: claimed.jobId, warning: code },
          operation: 'scenario-generation-job.warn',
        }, () => {
          const warned = this.#jobs.recordWarning(claimed.workspaceId, claimed.jobId, {
            code,
            message: `The patients were generated, but ${pathology ? 'pathology' : 'imaging'} preparation did not complete`,
          }, new Date().toISOString())
          return {
            data: warned,
            effects: [{
              kind: 'updated' as const,
              reference: `ScenarioGenerationJob/${claimed.jobId}`,
              versionId: warned.updatedAt,
            }],
          }
        }).data
      }
    }
    return completedJob
  }

  listSyntheticPatients(
    context: ActorContext,
    input: { page: number; pageSize: number; search?: string },
  ) {
    this.#assertAdministrator(context)
    return syntheticPatientProfileListSchema.parse(this.#profiles.list({
      epoch: context.epoch,
      ...input,
      workspaceId: context.workspaceId,
    }))
  }

  getSyntheticPatient(context: ActorContext, profileId: string) {
    this.#assertAdministrator(context)
    const profile = this.#profiles.get(context.workspaceId, profileId)
    if (profile === undefined) {
      throw new ScenarioDataError('PROFILE_NOT_FOUND', 'The Synthetic Patient Profile was not found')
    }
    return this.#publicProfile(profile)
  }

  updateSyntheticPatient(input: {
    context: ActorContext
    expectedRevision: number
    idempotencyKey: string
    identity: SyntheticPatientIdentity
    profileId: string
  }) {
    this.#assertAdministrator(input.context)
    return this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: syntheticPatientProfileDetailSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: {
        expectedRevision: input.expectedRevision,
        identity: input.identity,
        profileId: input.profileId,
      },
      operation: 'synthetic-patient-profile.update',
    }, () => {
      const current = this.#profiles.get(input.context.workspaceId, input.profileId)
      if (current === undefined) {
        throw new ScenarioDataError('PROFILE_NOT_FOUND', 'The Synthetic Patient Profile was not found')
      }
      if (current.revision !== input.expectedRevision) {
        throw new ScenarioDataError(
          'PROFILE_VERSION_CONFLICT',
          'The Synthetic Patient Profile changed after it was loaded',
        )
      }
      if (this.#profiles.mrnBelongsToOtherProfile(
        input.context.workspaceId,
        input.identity.mrn,
        input.profileId,
      )) {
        throw new ScenarioDataError(
          'PROFILE_IDENTITY_CONFLICT',
          'The synthetic medical record number is already in use',
        )
      }
      const updated = syntheticPatientProfileSchema.parse({
        ...current,
        identity: input.identity,
        revision: input.expectedRevision + 1,
        updatedAt: new Date().toISOString(),
      })
      if (!this.#profiles.update(updated, input.expectedRevision, input.context.actorId)) {
        throw new ScenarioDataError(
          'PROFILE_VERSION_CONFLICT',
          'The Synthetic Patient Profile changed after it was loaded',
        )
      }
      return {
        data: this.#publicProfile(updated),
        effects: [{
          kind: 'updated' as const,
          reference: `SyntheticPatientProfile/${updated.profileId}`,
          versionId: String(updated.revision),
        }],
      }
    })
  }

  getSyntheticCase(context: ActorContext, caseId: string) {
    this.#assertCaseReader(context)
    if (context.roleCode !== 'administrator') {
      const materialization = this.#cases.findMaterializationAccessTarget(
        context.workspaceId,
        context.epoch,
        caseId,
      )
      if (materialization === undefined) {
        throw new ScenarioDataError('CASE_NOT_FOUND', 'The Synthetic Case was not found')
      }
      if (this.#accessJudgment === undefined) {
        throw new ScenarioDataError('ROLE_NOT_ALLOWED', 'Access judgment is unavailable for Synthetic Case history')
      }
      if (materialization.visitKind === 'outpatient' && materialization.outpatientCaseId !== null) {
        this.#accessJudgment.assertSubjectRead(context, {
          subjectKind: 'outpatient',
          subjectId: materialization.outpatientCaseId,
          patientId: materialization.patientId,
        })
      } else {
        this.#accessJudgment.assertSubjectRead(context, {
          subjectKind: 'inpatient',
          subjectId: materialization.encounterId,
          patientId: materialization.patientId,
        })
      }
    }
    const syntheticCase = this.#cases.get(context.workspaceId, caseId)
    if (syntheticCase === undefined) {
      throw new ScenarioDataError('CASE_NOT_FOUND', 'The Synthetic Case was not found')
    }
    return syntheticCase
  }

  listSyntheticCaseHistory(
    context: ActorContext,
    input: { caseId: string; page: number; pageSize: number },
  ) {
    this.getSyntheticCase(context, input.caseId)
    return this.#cases.listVisibleHistoryGroups({ ...input, workspaceId: context.workspaceId })
  }

  getAdministratorCaseTruth(context: ActorContext, caseId: string) {
    this.#assertAdministrator(context)
    this.getSyntheticCase(context, caseId)
    const truth = this.#cases.getTruthForSimulator(context.workspaceId, caseId)
    if (truth === undefined) {
      throw new ScenarioDataError('CASE_NOT_FOUND', 'The Synthetic Case was not found')
    }
    return administratorCaseTruthSchema.parse({
      caseId,
      indexEncounterReference: truth.indexEncounterReference,
      items: truth.hiddenResources,
    })
  }

  getSyntheticCaseHistoryDetail(
    context: ActorContext,
    caseId: string,
    sourceReference: string,
  ) {
    this.getSyntheticCase(context, caseId)
    const detail = this.#cases.getVisibleResource(context.workspaceId, caseId, sourceReference)
    if (detail === undefined) {
      throw new ScenarioDataError('CASE_NOT_FOUND', 'The visible Synthetic Case resource was not found')
    }
    return detail
  }

  async #assertProviderAvailable(request: ScenarioGenerationRequest): Promise<ScenarioGenerationProvider> {
    if (this.#provider === undefined) {
      throw new ScenarioDataError('PROVIDER_NOT_AVAILABLE', RETIRED_SYNTHEA_MESSAGE)
    }
    if (request.providerId !== 'synthea') {
      throw new ScenarioDataError('PROVIDER_NOT_AVAILABLE', 'Only the Synthea Provider is supported')
    }
    const capabilities = await this.#provider.capabilities()
    if (!capabilities.available) {
      throw new ScenarioDataError(
        'PROVIDER_NOT_AVAILABLE',
        capabilities.unavailableReason ?? 'The Synthea Provider is unavailable',
      )
    }
    if (request.population.count > capabilities.maxPopulation) {
      throw new ScenarioDataError('PROVIDER_NOT_AVAILABLE', 'The generation request exceeds Provider limits')
    }
    return this.#provider
  }

  async #targetKeep(
    provider: ScenarioGenerationProvider,
    target: ScenarioGenerationTarget,
    timeRange: ScenarioGenerationRequest['timeRange'],
  ): Promise<CaseSourceKeepCriteria> {
    if (!(await provider.capabilities()).targetedGeneration) {
      throw new ScenarioGenerationProviderError(
        'PROVIDER_TARGET_UNSUPPORTED',
        'The Synthea Provider does not support targeted generation',
      )
    }
    const keep = await this.#targets?.generationKeep(target)
    if (keep === undefined) {
      throw new ScenarioGenerationProviderError('IMAGING_TARGET_UNAVAILABLE', 'The selected matching profile is not available')
    }
    const years = await this.#targets!.generationHistoryYears(target)
    if (years !== undefined && timeRange.start > latestTargetHistoryStart(timeRange.end, years)) {
      throw new ScenarioGenerationProviderError(
        'TARGET_HISTORY_TOO_SHORT',
        `The selected matching profile requires at least ${years} years of history`,
      )
    }
    return keep
  }

  async #generateUsableCorpus(
    provider: ScenarioGenerationProvider,
    request: ScenarioGenerationRequest,
    signal?: AbortSignal,
    keep?: CaseSourceKeepCriteria,
  ): Promise<{
    casesByPatientId: Map<string, CompiledSyntheaIndexCase>
    corpus: SourcePatientCorpus
    request: ScenarioGenerationRequest
  }> {
    let lastError: ScenarioGenerationProviderError | SyntheaIndexCaseError | undefined
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const attemptRequest = scenarioGenerationRequestSchema.parse({
        ...request,
        seeds: {
          clinical: (request.seeds.clinical + attempt * 104_729) % 2_147_483_648,
          population: (request.seeds.population + attempt * 130_363) % 2_147_483_648,
        },
      })
      let corpus: SourcePatientCorpus
      try {
        corpus = await provider.generate(attemptRequest, signal, keep)
      } catch (error) {
        if (!(error instanceof ScenarioGenerationProviderError) || error.code !== 'KEEP_NOT_SATISFIED') throw error
        lastError = new ScenarioGenerationProviderError(
          'IMAGING_TARGET_NOT_MET',
          'No generated patient satisfied the selected matching profile after repeated attempts',
        )
        continue
      }
      let casesByPatientId: Map<string, CompiledSyntheaIndexCase>
      try {
        casesByPatientId = new Map(corpus.sources.map(source => (
          [source.patientId, compileSyntheaIndexCase(source.raw)] as const
        )))
      } catch (error) {
        if (!(error instanceof SyntheaIndexCaseError)) throw error
        lastError = error
        continue
      }
      const { target } = request
      if (target !== undefined && this.#targets !== undefined) {
        let met = true
        for (const source of corpus.sources) {
          const compiled = casesByPatientId.get(source.patientId)!
          const entries = new Map(sourceBundleSchema.parse(source.raw).entry.map(entry => (
            [entry.fullUrl ?? `${entry.resource.resourceType}/${entry.resource.id}`, entry.resource] as const
          )))
          const resources = (references: string[]) => references.map(reference => ({
            resource: entries.get(reference),
            sourceReference: reference,
          }))
          const patient = [...entries.values()].find(resource => resource.resourceType === 'Patient')
          met = patient?.birthDate !== undefined && patient.gender !== undefined
            && await this.#targets.generationTargetMet(target, {
              birthDate: patient.birthDate,
              gender: patient.gender,
              historyResources: resources(compiled.visibleResourceReferences),
              indexEncounterReference: compiled.indexEncounterReference,
              indexResources: resources(compiled.hiddenResourceReferences),
              sourceHash: source.hash,
            })
          if (!met) break
        }
        if (!met) {
          lastError = new ScenarioGenerationProviderError(
            'IMAGING_TARGET_NOT_MET',
            'No generated patient satisfied the selected matching profile after repeated attempts',
          )
          continue
        }
      }
      return { casesByPatientId, corpus, request: attemptRequest }
    }
    throw lastError ?? new SyntheaIndexCaseError()
  }

  #assertAdministrator(context: ActorContext): void {
    if (context.roleCode !== 'administrator') {
      throw new ScenarioDataError('ROLE_NOT_ALLOWED', 'Only an administrator can manage synthetic patients')
    }
  }

  #assertCaseReader(context: ActorContext): void {
    if (!['administrator', 'outpatient-doctor', 'triage-nurse'].includes(context.roleCode)) {
      throw new ScenarioDataError('ROLE_NOT_ALLOWED', 'This role cannot read Synthetic Case history')
    }
  }

  #publicProfile(profile: z.infer<typeof syntheticPatientProfileSchema>) {
    return syntheticPatientProfileDetailSchema.parse({
      birthDate: profile.demographics.birthDate,
      case: this.#cases.getByProfile(profile.workspaceId, profile.profileId) ?? null,
      createdAt: profile.createdAt,
      gender: profile.demographics.gender,
      identity: profile.identity,
      profileId: profile.profileId,
      revision: profile.revision,
      source: {
        batchId: profile.source.batchId,
        batchName: profile.source.batchName,
        format: profile.source.format,
        hash: profile.source.hash,
        ...(profile.source.localization === undefined
          ? {}
          : { localization: profile.source.localization }),
        ...(profile.source.translationWarning === undefined
          ? {}
          : { translationWarning: profile.source.translationWarning }),
        patientId: profile.source.patientId,
        providerId: profile.source.providerId,
        ...(profile.source.authoring === undefined ? {} : { authoring: profile.source.authoring }),
      },
      updatedAt: profile.updatedAt,
      workspaceId: profile.workspaceId,
    })
  }
}
