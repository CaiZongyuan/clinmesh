import { randomUUID } from 'node:crypto'
import {
  casePackSchema,
  clinMeshAssetManifestSchema,
  clinMeshPackManifestSchema,
  type DeidentificationAttestation,
  type PackMediaRef,
  type PackPayloadFile,
} from '@clinmesh/contracts/data-foundation'
import { buildDefaultDataUsagePolicy, type FieldDerivation } from '@clinmesh/contracts/data-policy'
import { imagingExamCodeSchema, pathologyExamCodeSchema } from '@clinmesh/contracts/imaging'
import {
  PATIENT_RECORD_SCHEMA_VERSION,
  clinicalTimelineEventSchema,
  patientRecordFieldDerivationEntrySchema,
  patientRecordManifestSchema,
  patientRecordSubjectSchema,
  type ClinicalTimelineEvent,
  type PatientRecordFieldDerivationEntry,
  type PatientRecordPayloadFile,
} from '@clinmesh/contracts/patient-record'
import { syntheticPatientProfileSchema } from '@clinmesh/contracts/scenario'
import {
  VIRTUAL_PATIENT_SCHEMA_VERSION,
  compileVirtualPatientResponseSchema,
  createVirtualPatientRequestSchema,
  deleteVirtualPatientResponseSchema,
  exportCasePackRequestSchema,
  exportCasePackResponseSchema,
  exportVirtualPatientRecordRequestSchema,
  exportVirtualPatientRecordResponseSchema,
  localizePreviewRequestSchema,
  materializeVirtualPatientResponseSchema,
  updateVirtualPatientRequestSchema,
  validatePersonaRequestSchema,
  virtualPatientCaseSchema,
  virtualPatientListResponseSchema,
  virtualPatientSummarySchema,
  type CompileVirtualPatientResponse,
  type CreateVirtualPatientRequest,
  type DeleteVirtualPatientResponse,
  type DraftAssistRequest,
  type DraftAssistResponse,
  type ExportCasePackRequest,
  type ExportCasePackResponse,
  type ExportVirtualPatientRecordRequest,
  type ExportVirtualPatientRecordResponse,
  type LocalizePreviewRequest,
  type MaterializeVirtualPatientResponse,
  type UpdateVirtualPatientRequest,
  type ValidatePersonaRequest,
  type VirtualPatientCase,
  type VirtualPatientCasePublicView,
  type VirtualPatientItemDerivation,
  type VirtualPatientListResponse,
  type VirtualPatientLocalization,
  type VirtualPatientPersonaLeakCheck,
} from '@clinmesh/contracts/virtual-patient'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { goldenCaseArtifactSchema } from '@clinmesh/data-foundation/fhir-pipeline'
import { computeSha256Hex, type BlobStorePort } from '@clinmesh/data-foundation/storage'
import type { ImagingAssetLibrary } from '../../../infrastructure/imaging-assets/imaging-asset-library.ts'
import type { ImagingCatalogAsset } from '../../../infrastructure/imaging-assets/imaging-catalog.ts'
import {
  imagingAssetPublication,
  imagingReportContentSha256,
} from '../../../infrastructure/imaging-assets/imaging-report-check.ts'
import type { PathologyAssetLibrary } from '../../../infrastructure/imaging-assets/pathology-asset-library.ts'
import type { PathologyCatalogAsset } from '../../../infrastructure/imaging-assets/pathology-catalog.ts'
import {
  pathologyAssetPublication,
  pathologyReportContentSha256,
} from '../../../infrastructure/imaging-assets/pathology-report-check.ts'
import type {
  ActorContext,
  ClinMeshDatabase,
  CommandEffect,
  CommandExecutor,
} from '../../../kernel/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { localizeVirtualPatientIdentity } from '../domain/cn-identity-localizer.ts'
import { VirtualPatientError } from '../domain/errors.ts'
import { createSyntheticPatientProfiles } from '../domain/synthetic-patient-profile.ts'
import {
  checkVirtualPatientPersonaLeaks,
  compileVirtualPatientCase,
  computeVirtualPatientCoverage,
  deriveVirtualPatientNature,
  draftVirtualPatientOverlay,
  redactVirtualPatientForRole,
} from '../domain/virtual-patient-compiler.ts'
import { PatientPersonaRepository } from '../infra/persona-repository.ts'
import {
  ImagingPreparationRepository,
  PathologyPreparationRepository,
} from '../infra/preparation-repository.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'
import {
  VirtualPatientRepository,
  type ListVirtualPatientsFilter,
} from '../infra/virtual-patient-repository.ts'

const ALLOWED_READ_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'triage-nurse',
  'ward-nurse',
  'pharmacist',
  'medical-records',
])

const textEncoder = new TextEncoder()

export interface VirtualPatientServiceDeps {
  readonly database: ClinMeshDatabase
  readonly commands?: CommandExecutor | undefined
  readonly blobStore?: BlobStorePort | undefined
  readonly catalogStore?: DataCatalogStore | undefined
  readonly profiles?: SyntheticPatientProfileRepository | undefined
  readonly cases?: SyntheticCaseRepository | undefined
  readonly personas?: PatientPersonaRepository | undefined
  readonly imagingPreparations?: ImagingPreparationRepository | undefined
  readonly pathologyPreparations?: PathologyPreparationRepository | undefined
  readonly imagingLibrary?: ImagingAssetLibrary | undefined
  readonly pathologyLibrary?: PathologyAssetLibrary | undefined
  readonly now?: (() => Date) | undefined
}

function assertAdministrator(actor: ActorContext, actionLabel: string): void {
  if (actor.roleCode !== 'administrator') {
    throw new VirtualPatientError(
      'ROLE_NOT_ALLOWED',
      `仅管理员可执行${actionLabel}（当前角色：${actor.roleCode}）`,
      403,
    )
  }
}

function assertReadAllowed(actor: ActorContext): void {
  if (!ALLOWED_READ_ROLES.has(actor.roleCode)) {
    throw new VirtualPatientError(
      'ROLE_NOT_ALLOWED',
      `当前角色（${actor.roleCode}）无权访问虚拟患者管理视图`,
      403,
    )
  }
}

function isSqliteConstraintDuplicate(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE'
}

function sanitizeSafeSegment(raw: string, fallback: string, maxLen = 64): string {
  const cleaned = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, maxLen)
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

function birthDateForCase(vpCase: VirtualPatientCase): string {
  if (vpCase.backbone.birthDate !== undefined) return vpCase.backbone.birthDate
  const compact = vpCase.localization.residentId.slice(6, 14)
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`
}

function toIsoDateTime(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T09:00:00+08:00`
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return trimmed
  }
  const parsed = Date.parse(trimmed)
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  return fallback
}

function mapDerivationToPolicy(derivation: VirtualPatientItemDerivation): FieldDerivation {
  if (derivation === 'observed') return 'observed'
  if (derivation === 'derived') return 'derived'
  return 'synthetic'
}

function buildPackMediaEntries(vpCase: VirtualPatientCase): {
  readonly mediaBindings: Array<{ readonly mediaId: string; readonly modality: string; readonly sha256: string }>
  readonly mediaRefs: PackMediaRef[]
} {
  const mediaBindings: Array<{ readonly mediaId: string; readonly modality: string; readonly sha256: string }> = []
  const mediaRefs: PackMediaRef[] = []
  const seenMediaIds = new Set<string>()

  const pushBinding = (input: {
    readonly assetId: string
    readonly examCode: string
    readonly modality: string
    readonly summary: string
  }): void => {
    const baseId = input.assetId.trim()
    let mediaId = baseId
    if (seenMediaIds.has(mediaId)) {
      mediaId = `${input.examCode}:${baseId}`
    }
    let suffix = 2
    while (seenMediaIds.has(mediaId)) {
      mediaId = `${input.examCode}:${baseId}:${suffix}`
      suffix += 1
    }
    seenMediaIds.add(mediaId)

    const metadataBytes = textEncoder.encode(JSON.stringify({
      assetId: input.assetId,
      examCode: input.examCode,
      modality: input.modality,
      summary: input.summary,
    }))
    const sha256 = computeSha256Hex(metadataBytes)
    mediaBindings.push({
      mediaId,
      modality: input.modality,
      sha256,
    })
    mediaRefs.push({
      mediaId,
      sha256,
      byteLength: metadataBytes.byteLength,
      modality: input.modality,
    })
  }

  for (const img of vpCase.interactiveTruth.imagingBindings) {
    pushBinding({
      assetId: img.assetId,
      examCode: img.examCode,
      modality: img.modality,
      summary: img.summary,
    })
  }
  for (const pathBinding of vpCase.interactiveTruth.pathologyBindings) {
    pushBinding({
      assetId: pathBinding.assetId,
      examCode: pathBinding.examCode,
      modality: 'SM',
      summary: pathBinding.summary,
    })
  }

  return { mediaBindings, mediaRefs }
}

function toSummary(vpCase: VirtualPatientCase) {
  return virtualPatientSummarySchema.parse({
    id: vpCase.id,
    workspaceId: vpCase.workspaceId,
    title: vpCase.title,
    origin: vpCase.backbone.origin,
    nature: vpCase.nature,
    classification: vpCase.classification,
    specialtyTags: vpCase.backbone.specialtyTags,
    displayName: vpCase.localization.displayName,
    sex: vpCase.backbone.sex,
    ageYears: vpCase.backbone.ageYears,
    mrn: vpCase.localization.mrn,
    chiefComplaint: vpCase.backbone.chiefComplaint,
    coverageScore: vpCase.coverage.score,
    readiness: vpCase.coverage.readiness,
    personaLeaks: vpCase.personaLeakCheck.leaks,
    unconfiguredExamPolicy: vpCase.interactiveTruth.unconfiguredExamPolicy,
    ...(vpCase.materializedCaseId !== undefined ? { materializedCaseId: vpCase.materializedCaseId } : {}),
    ...(vpCase.materializedProfileId !== undefined ? { materializedProfileId: vpCase.materializedProfileId } : {}),
    version: vpCase.version,
    updatedAt: vpCase.updatedAt,
  })
}

export class VirtualPatientService {
  readonly #repo: VirtualPatientRepository
  readonly #commands: CommandExecutor | undefined
  readonly #blobStore: BlobStorePort | undefined
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #cases: SyntheticCaseRepository
  readonly #personas: PatientPersonaRepository
  readonly #imagingPreparations: ImagingPreparationRepository
  readonly #pathologyPreparations: PathologyPreparationRepository
  readonly #imagingLibrary: ImagingAssetLibrary | undefined
  readonly #pathologyLibrary: PathologyAssetLibrary | undefined
  readonly #now: () => Date

  constructor(deps: VirtualPatientServiceDeps) {
    this.#repo = new VirtualPatientRepository(deps.database)
    this.#commands = deps.commands
    this.#blobStore = deps.blobStore
    this.#catalogStore = deps.catalogStore
    this.#profiles = deps.profiles ?? new SyntheticPatientProfileRepository(deps.database)
    this.#cases = deps.cases ?? new SyntheticCaseRepository(deps.database)
    this.#personas = deps.personas ?? new PatientPersonaRepository(deps.database, this.#cases)
    this.#imagingPreparations = deps.imagingPreparations ?? new ImagingPreparationRepository(deps.database)
    this.#pathologyPreparations = deps.pathologyPreparations ?? new PathologyPreparationRepository(deps.database)
    this.#imagingLibrary = deps.imagingLibrary
    this.#pathologyLibrary = deps.pathologyLibrary
    this.#now = deps.now ?? (() => new Date())
  }

  list(actor: ActorContext, filter: ListVirtualPatientsFilter = {}): VirtualPatientListResponse {
    assertReadAllowed(actor)
    const items = this.#repo.list(actor.workspaceId, filter).map(toSummary)
    return virtualPatientListResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  get(actor: ActorContext, id: string): VirtualPatientCase | VirtualPatientCasePublicView {
    assertReadAllowed(actor)
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }
    return redactVirtualPatientForRole(vpCase, actor.roleCode)
  }

  create(actor: ActorContext, rawInput: CreateVirtualPatientRequest): VirtualPatientCase {
    assertAdministrator(actor, '创建虚拟患者')
    const input = createVirtualPatientRequestSchema.parse(rawInput)
    const id = input.id ?? `vp-${randomUUID()}`

    if (this.#repo.get(actor.workspaceId, id) !== undefined) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_ALREADY_EXISTS',
        `虚拟患者标识已存在：${id}`,
        409,
      )
    }

    const localized = input.localization !== undefined
      ? {
          birthDate: input.backbone.birthDate,
          localization: input.localization,
        }
      : localizeVirtualPatientIdentity({
          seed: `vp:${actor.workspaceId}:${id}`,
          sex: input.backbone.sex,
          ageYears: input.backbone.ageYears,
          birthDate: input.backbone.birthDate,
          diagnoses: input.backbone.diagnoses.map(diag => diag.display),
          labs: input.backbone.labs.map(lab => lab.display),
        })

    const backbone = {
      ...input.backbone,
      ...(localized.birthDate !== undefined ? { birthDate: localized.birthDate } : {}),
    }

    const nature = deriveVirtualPatientNature(backbone)
    const personaLeakCheck = checkVirtualPatientPersonaLeaks({
      backbone,
      interactiveTruth: input.interactiveTruth,
    })
    const coverage = computeVirtualPatientCoverage({
      backbone,
      localization: localized.localization,
      interactiveTruth: input.interactiveTruth,
      personaLeakCheck,
    })
    const nowIso = this.#now().toISOString()

    const vpCase = virtualPatientCaseSchema.parse({
      schemaVersion: VIRTUAL_PATIENT_SCHEMA_VERSION,
      id,
      workspaceId: actor.workspaceId,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      nature,
      classification: 'synthetic',
      backbone,
      localization: localized.localization,
      interactiveTruth: input.interactiveTruth,
      coverage,
      personaLeakCheck,
      version: 1,
      createdBy: actor.actorId,
      updatedBy: actor.actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    try {
      return this.#repo.insert(vpCase)
    } catch (error) {
      if (isSqliteConstraintDuplicate(error)) {
        throw new VirtualPatientError(
          'VIRTUAL_PATIENT_ALREADY_EXISTS',
          `虚拟患者标识已存在：${id}`,
          409,
        )
      }
      throw error
    }
  }

  update(actor: ActorContext, id: string, rawInput: UpdateVirtualPatientRequest): VirtualPatientCase {
    assertAdministrator(actor, '更新虚拟患者')
    const input = updateVirtualPatientRequestSchema.parse(rawInput)
    const existing = this.#repo.get(actor.workspaceId, id)
    if (existing === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_VERSION_CONFLICT',
        `虚拟患者版本冲突：期望 v${input.expectedVersion}，当前为 v${existing.version}`,
        409,
      )
    }

    const nextBackbone = input.backbone ?? existing.backbone
    const nextLocalization = input.localization ?? existing.localization
    const nextInteractiveTruth = input.interactiveTruth ?? existing.interactiveTruth
    const nextNature = deriveVirtualPatientNature(nextBackbone)
    const nextLeakCheck = checkVirtualPatientPersonaLeaks({
      backbone: nextBackbone,
      interactiveTruth: nextInteractiveTruth,
    })
    const nextCoverage = computeVirtualPatientCoverage({
      backbone: nextBackbone,
      localization: nextLocalization,
      interactiveTruth: nextInteractiveTruth,
      personaLeakCheck: nextLeakCheck,
    })
    const nowIso = this.#now().toISOString()

    const updated = virtualPatientCaseSchema.parse({
      ...existing,
      title: input.title ?? existing.title,
      ...(input.description !== undefined
        ? { description: input.description }
        : existing.description !== undefined
          ? { description: existing.description }
          : {}),
      nature: nextNature,
      classification: 'synthetic',
      backbone: nextBackbone,
      localization: nextLocalization,
      interactiveTruth: nextInteractiveTruth,
      coverage: nextCoverage,
      personaLeakCheck: nextLeakCheck,
      version: existing.version + 1,
      updatedBy: actor.actorId,
      updatedAt: nowIso,
    })

    if (!this.#repo.update(updated, existing.version)) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_VERSION_CONFLICT',
        '虚拟患者在保存期间发生并发修改，请刷新后重试',
        409,
      )
    }
    return updated
  }

  delete(actor: ActorContext, id: string): DeleteVirtualPatientResponse {
    assertAdministrator(actor, '删除虚拟患者')
    if (!this.#repo.delete(actor.workspaceId, id)) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }
    return deleteVirtualPatientResponseSchema.parse({
      id,
      deleted: true,
    })
  }

  localizePreview(actor: ActorContext, rawInput: LocalizePreviewRequest): VirtualPatientLocalization {
    assertAdministrator(actor, '中文本土化身份预览')
    const input = localizePreviewRequestSchema.parse(rawInput)
    return localizeVirtualPatientIdentity({
      seed: input.seed,
      sex: input.sex,
      ageYears: input.ageYears,
      birthDate: input.birthDate,
      diagnoses: input.diagnoses,
      labs: input.labs,
    }).localization
  }

  draftAssist(actor: ActorContext, rawInput: DraftAssistRequest): DraftAssistResponse {
    assertAdministrator(actor, 'Data Agent 虚拟患者智能起草')
    return draftVirtualPatientOverlay(rawInput)
  }

  validatePersona(
    actor: ActorContext,
    id: string,
    rawInput: ValidatePersonaRequest = {},
  ): VirtualPatientPersonaLeakCheck {
    assertAdministrator(actor, 'Patient Persona 防泄漏校验')
    const input = validatePersonaRequestSchema.parse(rawInput)
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }
    return checkVirtualPatientPersonaLeaks({
      backbone: vpCase.backbone,
      interactiveTruth: vpCase.interactiveTruth,
      personaOverride: input.persona,
    })
  }

  compile(actor: ActorContext, id: string): CompileVirtualPatientResponse {
    assertAdministrator(actor, '虚拟患者编译校验')
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }
    const compiled = compileVirtualPatientCase(vpCase)
    return compileVirtualPatientResponseSchema.parse({
      virtualPatientId: compiled.virtualPatientId,
      version: compiled.version,
      nature: compiled.nature,
      classification: compiled.classification,
      contentHash: compiled.contentHash,
      caseType: compiled.goldenCase.caseType,
      indexEncounterReference: compiled.goldenCase.indexCase.indexEncounterReference,
      visibleHistoryCount: compiled.goldenCase.indexCase.visibleHistory.length,
      hiddenResourceCount: compiled.goldenCase.caseTruth.hiddenResources.length,
      unconfiguredExamPolicy: compiled.unconfiguredExamPolicy,
      unconfiguredExamErrorCode: compiled.unconfiguredExamErrorCode,
      bundleResourceCount: compiled.bundle.entry.length,
      fieldDerivations: [...compiled.fieldDerivations],
      casePackPreview: compiled.casePackPreview,
    })
  }

  async materialize(
    actor: ActorContext,
    id: string,
    idempotencyKey?: string,
  ): Promise<MaterializeVirtualPatientResponse> {
    assertAdministrator(actor, '虚拟患者投放当前 Epoch')
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }

    const compiled = compileVirtualPatientCase(vpCase)
    const sourceHash = canonicalJsonHash(compiled.bundle)
    const patientEntry = compiled.bundle.entry.find(entry => entry.resource.resourceType === 'Patient')
    const sourcePatientId = typeof patientEntry?.resource.id === 'string'
      ? patientEntry.resource.id
      : `vp-patient-${vpCase.id}`

    const imagingCatalogByAssetId = new Map<string, ImagingCatalogAsset>()
    if (this.#imagingLibrary !== undefined && vpCase.interactiveTruth.imagingBindings.length > 0) {
      try {
        const catalog = await this.#imagingLibrary.catalog()
        for (const asset of catalog?.assets ?? []) {
          imagingCatalogByAssetId.set(asset.assetId, asset)
        }
      } catch {
        // Declarative bindings still persist even when optional local pixel catalog is absent
      }
    }

    const pathologyCatalogByAssetId = new Map<string, PathologyCatalogAsset>()
    if (this.#pathologyLibrary !== undefined && vpCase.interactiveTruth.pathologyBindings.length > 0) {
      try {
        const catalog = await this.#pathologyLibrary.catalog()
        for (const asset of catalog?.assets ?? []) {
          pathologyCatalogByAssetId.set(asset.assetId, asset)
        }
      } catch {
        // Declarative bindings still persist even when optional local slide catalog is absent
      }
    }

    const executeMaterialize = (): {
      readonly data: MaterializeVirtualPatientResponse
      readonly effects: CommandEffect[]
    } => {
      const nowIso = this.#now().toISOString()
      const effects: CommandEffect[] = []
      const [builtProfile] = createSyntheticPatientProfiles({
        authoring: {
          draftId: vpCase.id,
          packageId: 'clinmesh-virtual-patient-studio',
          packageVersion: `v${vpCase.version}`,
        },
        batchId: `virtual-patient:${vpCase.id}:v${vpCase.version}`,
        batchName: vpCase.title,
        createdAt: nowIso,
        sources: [{
          format: 'fhir-r4-bundle',
          hash: sourceHash,
          patientId: sourcePatientId,
          raw: compiled.bundle,
        }],
        workspaceId: actor.workspaceId,
      })

      const baseProfile = builtProfile!
      const preferredMrn = vpCase.localization.mrn
      const mrnTaken = this.#profiles.mrnBelongsToOtherProfile(
        actor.workspaceId,
        preferredMrn,
        baseProfile.profileId,
      )
      const effectiveMrn = mrnTaken
        ? `${preferredMrn.slice(0, 50)}-V${vpCase.version}-${sourceHash.slice(0, 4).toUpperCase()}`
        : preferredMrn

      const fullAddress = `${vpCase.localization.province}${vpCase.localization.city}${vpCase.localization.district}${vpCase.localization.street}`
      const fixedProfile = syntheticPatientProfileSchema.parse({
        ...baseProfile,
        identity: {
          address: fullAddress,
          displayName: vpCase.localization.displayName,
          email: vpCase.localization.email ?? `${effectiveMrn.toLowerCase()}@example.test`,
          insuranceDisplay: vpCase.localization.insuranceDisplay,
          mrn: effectiveMrn,
          nationalId: vpCase.localization.residentId,
          phone: vpCase.localization.phone,
        },
      })

      let syntheticCase = this.#cases.getByProfile(actor.workspaceId, fixedProfile.profileId)
      const existingNeedsFreshCase =
        syntheticCase === undefined
        || syntheticCase.sourceHash !== sourceHash
        || syntheticCase.status === 'started'
        || syntheticCase.status === 'completed'

      // Retire any superseded unstarted case from a prior VP edit or prior profile revision
      if (
        vpCase.materializedCaseId !== undefined
        && (existingNeedsFreshCase || vpCase.materializedCaseId !== syntheticCase?.caseId)
      ) {
        if (this.#cases.retireSuperseded(actor.workspaceId, vpCase.materializedCaseId, nowIso)) {
          effects.push({
            kind: 'updated',
            reference: `SyntheticCase/${vpCase.materializedCaseId}`,
            versionId: 'retired',
          })
        }
      }

      const created = existingNeedsFreshCase
      if (existingNeedsFreshCase) {
        if (
          syntheticCase !== undefined
          && (syntheticCase.status === 'brief-ready' || syntheticCase.status === 'brief-pending')
        ) {
          this.#cases.retireSuperseded(actor.workspaceId, syntheticCase.caseId, nowIso)
        }
        const restored = this.#profiles.createBatch([fixedProfile], actor.actorId)
        let profile = this.#profiles.get(actor.workspaceId, fixedProfile.profileId)!
        const existingForRevision = this.#cases.getByProfileRevision(
          actor.workspaceId,
          profile.profileId,
          profile.revision,
        )
        if (existingForRevision !== undefined) {
          profile = syntheticPatientProfileSchema.parse({
            ...profile,
            demographics: fixedProfile.demographics,
            identity: fixedProfile.identity,
            revision: profile.revision + 1,
            updatedAt: nowIso,
          })
          if (!this.#profiles.update(profile, profile.revision - 1, actor.actorId)) {
            throw new VirtualPatientError(
              'VIRTUAL_PATIENT_VERSION_CONFLICT',
              '合成患者档案修订冲突，无法完成投放',
              409,
            )
          }
        }
        syntheticCase = this.#cases.createFromProfile({
          actorId: actor.actorId,
          compiled: compiled.goldenCase.indexCase,
          profile,
        })
        effects.push({
          kind: restored.length === 0 && existingForRevision === undefined ? 'created' : 'updated',
          reference: `SyntheticPatientProfile/${profile.profileId}`,
          versionId: String(profile.revision),
        })
      }

      const activeCase = syntheticCase!
      const desiredPersonaHash = canonicalJsonHash(vpCase.interactiveTruth.persona)
      const activePersona = activeCase.activeBriefRevision === null
        ? undefined
        : this.#personas.getRevision(actor.workspaceId, activeCase.caseId, activeCase.activeBriefRevision)
      const needsPersonaSelection =
        activeCase.activeBriefRevision === null
        || activePersona === undefined
        || activePersona.outputHash !== desiredPersonaHash

      if (needsPersonaSelection && (activeCase.status === 'brief-pending' || activeCase.status === 'brief-ready')) {
        const existingRevisions = this.#personas.listRevisions(actor.workspaceId, activeCase.caseId)?.items ?? []
        let persona = existingRevisions.find(rev => rev.outputHash === desiredPersonaHash)
        if (persona === undefined) {
          persona = this.#personas.createRevision({
            caseId: activeCase.caseId,
            content: vpCase.interactiveTruth.persona,
            createdAt: nowIso,
            inputHash: canonicalJsonHash({
              virtualPatientId: vpCase.id,
              version: vpCase.version,
              sourceHash,
            }),
            model: 'clinmesh-virtual-patient-studio',
            outputHash: desiredPersonaHash,
            promptHash: compiled.contentHash,
            promptVersion: `virtual-patient-v${vpCase.version}`,
            workspaceId: actor.workspaceId,
          })
          effects.push({
            kind: 'created',
            reference: `PatientPersona/${activeCase.caseId}/${persona.revision}`,
            versionId: String(persona.revision),
          })
        }
        const selected = this.#personas.selectRevision({
          caseId: activeCase.caseId,
          expectedCaseRevision: activeCase.revision,
          now: nowIso,
          personaRevision: persona.revision,
          workspaceId: actor.workspaceId,
        })
        if (selected === undefined) {
          throw new VirtualPatientError(
            'VIRTUAL_PATIENT_VERSION_CONFLICT',
            '合成病例修订已变化，无法自动选用患者画像',
            409,
          )
        }
        syntheticCase = selected
        effects.push({
          kind: created ? 'created' : 'updated',
          reference: `SyntheticCase/${syntheticCase.caseId}`,
          versionId: String(syntheticCase.revision),
        })
      }

      const finalCase = syntheticCase!
      if (finalCase.activeBriefRevision === null) {
        throw new VirtualPatientError(
          'VIRTUAL_PATIENT_COMPILE_FAILED',
          '虚拟患者投放后缺少已激活的患者画像修订',
          409,
        )
      }

      // Propagate declarative imaging & pathology bindings onto preparation binding tables
      this.#propagateMediaBindings({
        actor,
        compiled,
        effects,
        imagingCatalogByAssetId,
        nowIso,
        pathologyCatalogByAssetId,
        sourceHash,
        syntheticCase: finalCase,
        vpCase,
      })

      // Only update virtual_patient_case when materialized links actually changed
      const latest = this.#repo.get(actor.workspaceId, vpCase.id)
      if (latest === undefined) {
        throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
      }
      let virtualPatientVersion = latest.version
      if (
        latest.materializedProfileId !== finalCase.profileId
        || latest.materializedCaseId !== finalCase.caseId
      ) {
        const linked = virtualPatientCaseSchema.parse({
          ...latest,
          materializedProfileId: finalCase.profileId,
          materializedCaseId: finalCase.caseId,
          version: latest.version + 1,
          updatedBy: actor.actorId,
          updatedAt: nowIso,
        })
        if (!this.#repo.update(linked, latest.version)) {
          throw new VirtualPatientError(
            'VIRTUAL_PATIENT_VERSION_CONFLICT',
            '虚拟患者在投放期间发生并发修改，请刷新后重试',
            409,
          )
        }
        virtualPatientVersion = linked.version
      }

      const status: MaterializeVirtualPatientResponse['status'] =
        finalCase.status === 'started'
          ? 'started'
          : finalCase.status === 'completed'
            ? 'completed'
            : 'brief-ready'

      const data = materializeVirtualPatientResponseSchema.parse({
        virtualPatientId: vpCase.id,
        virtualPatientVersion,
        profileId: finalCase.profileId,
        caseId: finalCase.caseId,
        caseRevision: finalCase.revision,
        activeBriefRevision: finalCase.activeBriefRevision,
        status,
        caseType: finalCase.caseType,
        visibleHistoryCount: finalCase.visibleHistoryCount,
        nature: vpCase.nature,
        classification: 'synthetic',
        unconfiguredExamPolicy: vpCase.interactiveTruth.unconfiguredExamPolicy,
        materializedEpoch: actor.epoch,
      })

      return { data, effects }
    }

    if (this.#commands !== undefined) {
      const resolvedKey = idempotencyKey ?? `vp-materialize-${vpCase.id}-v${vpCase.version}-${actor.epoch}`
      return this.#commands.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: materializeVirtualPatientResponseSchema,
        expectedVersions: {},
        idempotencyKey: resolvedKey,
        idempotencyScope: 'workspace',
        input: {
          virtualPatientId: vpCase.id,
          version: vpCase.version,
          sourceHash,
          epoch: actor.epoch,
        },
        operation: 'virtual-patient.materialize',
      }, executeMaterialize).data
    }

    return executeMaterialize().data
  }

  #propagateMediaBindings(input: {
    readonly actor: ActorContext
    readonly compiled: ReturnType<typeof compileVirtualPatientCase>
    readonly effects: CommandEffect[]
    readonly imagingCatalogByAssetId: ReadonlyMap<string, ImagingCatalogAsset>
    readonly nowIso: string
    readonly pathologyCatalogByAssetId: ReadonlyMap<string, PathologyCatalogAsset>
    readonly sourceHash: string
    readonly syntheticCase: {
      readonly caseId: string
      readonly profileId: string
      readonly profileRevision: number
    }
    readonly vpCase: VirtualPatientCase
  }): void {
    const { actor, compiled, effects, nowIso, sourceHash, syntheticCase, vpCase } = input

    // 1. Imaging bindings -> imaging_case_preparation + imaging_case_binding
    const validImagingByExam = new Map<
      'chest-ct-plain' | 'chest-radiograph',
      VirtualPatientCase['interactiveTruth']['imagingBindings'][number]
    >()
    for (const binding of vpCase.interactiveTruth.imagingBindings) {
      const parsedExam = imagingExamCodeSchema.safeParse(binding.examCode)
      if (parsedExam.success) {
        validImagingByExam.set(parsedExam.data, binding)
      }
    }

    if (validImagingByExam.size > 0) {
      const started = this.#imagingPreparations.started(actor.workspaceId, syntheticCase.caseId)
      const existingBindings = this.#imagingPreparations.bindings(
        actor.workspaceId,
        syntheticCase.caseId,
        sourceHash,
      )
      const entries = [...validImagingByExam.entries()].map(([examCode, binding]) => {
        const catalogAsset = input.imagingCatalogByAssetId.get(binding.assetId)
        const publishedRevisions = catalogAsset !== undefined
          ? imagingAssetPublication(catalogAsset).publishedRevisions
          : []
        const reportRevision = publishedRevisions.at(-1) ?? 1
        const publishedReport = catalogAsset?.reports?.find(rep => rep.revision === reportRevision)
        const assetOutput: unknown = catalogAsset !== undefined
          ? catalogAsset.output
          : {
              declarative: true,
              modality: binding.modality,
              summary: binding.summary,
              virtualPatientId: vpCase.id,
            }
        const reportContentSha256 =
          catalogAsset !== undefined && publishedReport !== undefined
            ? imagingReportContentSha256(catalogAsset, publishedReport)
            : canonicalJsonHash({
                assetId: binding.assetId,
                examCode,
                summary: binding.summary,
                virtualPatientId: vpCase.id,
              })
        return {
          assetId: binding.assetId,
          assetOutput,
          examCode,
          reportContentSha256,
          reportRevision,
        }
      })

      const catalogHash = canonicalJsonHash({
        virtualPatientId: vpCase.id,
        version: vpCase.version,
        imagingBindings: entries.map(entry => ({
          assetId: entry.assetId,
          examCode: entry.examCode,
          reportContentSha256: entry.reportContentSha256,
        })),
      })

      const preparation = this.#imagingPreparations.append({
        caseId: syntheticCase.caseId,
        catalog: {
          hash: catalogHash,
          packId: 'clinmesh-virtual-patient-studio',
          ruleVersion: 1,
        },
        createdAt: nowIso,
        exams: entries.map(entry => ({
          assetId: entry.assetId,
          evidence: { facts: [], sourceExams: [] },
          examCode: entry.examCode,
          matchingProfileId: 'virtual-patient-binding',
          reportRevision: entry.reportRevision,
          status: 'ready' as const,
        })),
        profileId: syntheticCase.profileId,
        profileRevision: syntheticCase.profileRevision,
        sourceHash,
      }, actor.workspaceId, actor.actorId)

      effects.push({
        kind: 'created',
        reference: `ImagingCasePreparation/${syntheticCase.caseId}`,
        versionId: String(preparation.revision),
      })

      if (!started) {
        this.#imagingPreparations.clearBindings(actor.workspaceId, syntheticCase.caseId, sourceHash)
      }
      for (const entry of entries) {
        if (started && existingBindings.some(existing => existing.examCode === entry.examCode)) {
          continue
        }
        this.#imagingPreparations.bind({
          assetId: entry.assetId,
          assetOutput: entry.assetOutput,
          boundAt: nowIso,
          caseId: syntheticCase.caseId,
          examCode: entry.examCode,
          matchingProfileId: 'virtual-patient-binding',
          preparationRevision: preparation.revision,
          reportContentSha256: entry.reportContentSha256,
          reportRevision: entry.reportRevision,
          sourceHash,
          workspaceId: actor.workspaceId,
        })
      }
    }

    // 2. Pathology bindings -> pathology_case_preparation + pathology_case_binding
    const validPathologyByExam = new Map<
      'breast-slide-consultation',
      VirtualPatientCase['interactiveTruth']['pathologyBindings'][number]
    >()
    for (const binding of vpCase.interactiveTruth.pathologyBindings) {
      const parsedExam = pathologyExamCodeSchema.safeParse(binding.examCode)
      if (parsedExam.success) {
        validPathologyByExam.set(parsedExam.data, binding)
      }
    }

    if (validPathologyByExam.size > 0) {
      const started = this.#pathologyPreparations.started(actor.workspaceId, syntheticCase.caseId)
      const existingBindings = this.#pathologyPreparations.bindings(
        actor.workspaceId,
        syntheticCase.caseId,
        sourceHash,
      )
      const visibleProcedure = compiled.bundle.entry.find(
        entry => entry.resource.resourceType === 'Procedure',
      )
      const firstBackboneProcedure = vpCase.backbone.procedures[0]
      const defaultProcRef = visibleProcedure?.fullUrl ?? `urn:clinmesh:virtual-patient:${vpCase.id}:procedure`
      const defaultProcCode = firstBackboneProcedure?.code ?? '129252005'
      const defaultProcDisplay = firstBackboneProcedure?.localizedDisplay ?? firstBackboneProcedure?.display ?? '病理取材手术'
      const defaultProcDate = toIsoDateTime(firstBackboneProcedure?.performedAt, '2025-10-20T09:00:00+08:00')

      const entries = [...validPathologyByExam.entries()].map(([examCode, binding]) => {
        const catalogAsset = input.pathologyCatalogByAssetId.get(binding.assetId)
        const publishedRevisions = catalogAsset !== undefined
          ? pathologyAssetPublication(catalogAsset).publishedRevisions
          : []
        const reportRevision = publishedRevisions.at(-1) ?? 1
        const publishedReport = catalogAsset?.reports?.find(rep => rep.revision === reportRevision)
        const assetOutput: unknown = catalogAsset !== undefined
          ? catalogAsset.output
          : {
              declarative: true,
              modality: 'SM',
              summary: binding.summary,
              virtualPatientId: vpCase.id,
            }
        const reportContentSha256 =
          catalogAsset !== undefined && publishedReport !== undefined
            ? pathologyReportContentSha256(catalogAsset, publishedReport)
            : canonicalJsonHash({
                assetId: binding.assetId,
                examCode,
                summary: binding.summary,
                virtualPatientId: vpCase.id,
              })
        return {
          assetId: binding.assetId,
          assetOutput,
          examCode,
          reportContentSha256,
          reportRevision,
          sourceProcedureReference: defaultProcRef,
        }
      })

      const catalogHash = canonicalJsonHash({
        virtualPatientId: vpCase.id,
        version: vpCase.version,
        pathologyBindings: entries.map(entry => ({
          assetId: entry.assetId,
          examCode: entry.examCode,
          reportContentSha256: entry.reportContentSha256,
          sourceProcedureReference: entry.sourceProcedureReference,
        })),
      })

      const preparation = this.#pathologyPreparations.append({
        caseId: syntheticCase.caseId,
        catalog: {
          hash: catalogHash,
          packId: 'clinmesh-virtual-patient-studio',
          ruleVersion: 1,
        },
        createdAt: nowIso,
        exams: entries.map(entry => ({
          evidence: { conditions: [], facts: [] },
          examCode: entry.examCode,
          matchingProfileId: 'virtual-patient-binding',
          sourceProcedures: [{
            assetId: entry.assetId,
            code: defaultProcCode,
            display: defaultProcDisplay,
            performedAt: defaultProcDate,
            reportRevision: entry.reportRevision,
            sourceReference: entry.sourceProcedureReference,
            supplements: [],
          }],
          status: 'ready' as const,
        })),
        profileId: syntheticCase.profileId,
        profileRevision: syntheticCase.profileRevision,
        sourceHash,
      }, actor.workspaceId, actor.actorId)

      effects.push({
        kind: 'created',
        reference: `PathologyCasePreparation/${syntheticCase.caseId}`,
        versionId: String(preparation.revision),
      })

      if (!started) {
        this.#pathologyPreparations.clearBindings(actor.workspaceId, syntheticCase.caseId, sourceHash)
      }
      for (const entry of entries) {
        if (
          started
          && existingBindings.some(
            existing => existing.examCode === entry.examCode
              && existing.sourceProcedureReference === entry.sourceProcedureReference,
          )
        ) {
          continue
        }
        this.#pathologyPreparations.bind({
          assetId: entry.assetId,
          assetOutput: entry.assetOutput,
          boundAt: nowIso,
          caseId: syntheticCase.caseId,
          examCode: entry.examCode,
          matchingProfileId: 'virtual-patient-binding',
          preparationRevision: preparation.revision,
          reportContentSha256: entry.reportContentSha256,
          reportRevision: entry.reportRevision,
          sourceHash,
          sourceProcedureReference: entry.sourceProcedureReference,
          workspaceId: actor.workspaceId,
        })
      }
    }
  }

  async exportCasePack(
    actor: ActorContext,
    id: string,
    rawInput: ExportCasePackRequest = {},
  ): Promise<ExportCasePackResponse> {
    assertAdministrator(actor, '导出 Case Pack')
    if (this.#blobStore === undefined || this.#catalogStore === undefined) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_EXPORT_UNAVAILABLE',
        '当前运行环境未挂载 Data Governance BlobStore 或 DataCatalogStore，无法导出 Case Pack',
        503,
      )
    }

    const input = exportCasePackRequestSchema.parse(rawInput)
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }

    const compiled = compileVirtualPatientCase(vpCase)
    const packId = input.packId ?? compiled.casePackPreview.packId
    const version = input.version ?? `${compiled.casePackPreview.version}-${compiled.contentHash.slice(0, 8)}`
    const blobPrefix = `virtual-patients/case-packs/${actor.workspaceId}/${packId}/${version}`
    const manifestBlobKey = `${blobPrefix}/manifest.json`
    const storageUri = `blob://${manifestBlobKey}`

    // Immutable (packId, version) collision check before writing any blob or catalog entry
    if (
      this.#catalogStore.getAsset(packId, version) !== undefined
      || (await this.#blobStore.head(manifestBlobKey)) !== undefined
    ) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_PACK_EXISTS',
        `不可变 Case Pack ${packId}@${version} 已存在，禁止覆盖写入`,
        409,
      )
    }

    const exportedAt = this.#now().toISOString()
    const isDeidentifiedReal = vpCase.backbone.origin === 'deidentified-real'
    const exportOrigin = vpCase.backbone.origin
    const exportClassification = isDeidentifiedReal ? ('controlled-deidentified' as const) : ('synthetic' as const)

    let deidentification: DeidentificationAttestation | undefined
    if (isDeidentifiedReal) {
      if (vpCase.backbone.deidentificationAttestationRef === undefined) {
        throw new VirtualPatientError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '去标识化真实病例骨架必须提供 deidentificationAttestationRef 才允许导出',
          400,
        )
      }
      deidentification = {
        method: 'case-source-deidentified',
        attestedBy: vpCase.backbone.deidentificationAttestationRef,
        attestedAt: exportedAt,
        noDirectIdentifiers: true,
      }
    }

    // Policy Guard 3: NEVER launder deidentified-real or private Case Truth into public redistribution
    const exportLicense = isDeidentifiedReal
      ? { id: 'RESTRICTED-DEIDENTIFIED', redistribution: false }
      : vpCase.backbone.origin === 'open-dataset'
        ? { id: 'OPEN-DATASET-CASE-TRUTH-RESTRICTED', redistribution: false }
        : { id: 'CLINMESH-CASE-TRUTH-INTERNAL', redistribution: false }

    const usagePolicy = buildDefaultDataUsagePolicy({
      classification: exportClassification,
      nature: vpCase.nature,
      redistribution: false,
    })

    const { mediaBindings, mediaRefs } = buildPackMediaEntries(vpCase)
    const patientEntry = compiled.bundle.entry.find(entry => entry.resource.resourceType === 'Patient')
    const patientId = typeof patientEntry?.resource.id === 'string'
      ? patientEntry.resource.id
      : `vp-patient-${sanitizeSafeSegment(vpCase.id, 'case', 64)}`
    const birthDate = birthDateForCase(vpCase)

    const casePackDoc = casePackSchema.parse({
      schemaVersion: 'clinmesh.case-pack.v1',
      packId,
      version,
      title: vpCase.title,
      description: input.description ?? vpCase.description ?? `由虚拟患者 ${vpCase.id} 导出的不可变 Case Pack`,
      origin: exportOrigin,
      classification: exportClassification,
      ...(deidentification !== undefined ? { deidentification } : {}),
      caseSource: {
        sourcePath: 'case-source.fhir.json',
        format: 'fhir-r4-bundle',
        readonlyExternalHistory: true,
      },
      personaPath: 'persona.json',
      caseTruthPath: 'case-truth.json',
      mediaBindings,
      referencePackages: [],
    })

    const goldenCaseDoc = goldenCaseArtifactSchema.parse({
      schemaVersion: 'clinmesh.golden-case.v1',
      caseId: sanitizeSafeSegment(vpCase.id, 'case', 128),
      packId,
      packVersion: version,
      origin: exportOrigin,
      classification: exportClassification,
      sourceNamespace: `urn:clinmesh:virtual-patient:${actor.workspaceId}:${vpCase.id}`,
      ...(deidentification !== undefined ? { deidentification } : {}),
      patient: {
        id: patientId,
        name: vpCase.localization.displayName,
        gender: vpCase.backbone.sex,
        birthDate,
      },
      caseType: compiled.goldenCase.caseType,
      externalHistory: {
        readOnly: true,
        timeline: [...compiled.goldenCase.externalHistory.timeline],
        visibleResourceReferences: [...compiled.goldenCase.externalHistory.visibleResourceReferences],
        visibleResources: compiled.goldenCase.externalHistory.visibleResources.map(item => ({
          sourceReference: item.sourceReference,
          resourceType: item.resourceType,
          resource: { ...item.resource },
        })),
      },
      caseTruth: {
        accessScope: 'administrator-only',
        indexEncounterReference: compiled.goldenCase.caseTruth.indexEncounterReference,
        hiddenResourceReferences: [...compiled.goldenCase.caseTruth.hiddenResourceReferences],
        hiddenResources: compiled.goldenCase.caseTruth.hiddenResources.map(item => ({
          sourceReference: item.sourceReference,
          resourceType: item.resourceType,
          resource: { ...item.resource },
        })),
      },
      persona: {
        content: vpCase.interactiveTruth.persona,
        model: 'clinmesh-virtual-patient-studio',
        version: `v${vpCase.version}`,
      },
      mediaBindings,
      contentHash: compiled.contentHash,
      createdAt: exportedAt,
    })

    const payloadFiles: PackPayloadFile[] = []
    const writtenFiles: Array<{ readonly path: string; readonly sha256: string; readonly byteLength: number }> = []

    const putJsonFile = async (relPath: string, payload: unknown): Promise<void> => {
      const bytes = textEncoder.encode(`${JSON.stringify(payload, null, 2)}\n`)
      const meta = await this.#blobStore!.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: 'application/json',
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType: 'application/json',
      })
      writtenFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
      })
    }

    await putJsonFile('case-source.fhir.json', compiled.bundle)
    await putJsonFile('case-pack.json', casePackDoc)
    await putJsonFile('golden-case.json', goldenCaseDoc)
    await putJsonFile('persona.json', vpCase.interactiveTruth.persona)
    await putJsonFile('case-truth.json', {
      accessScope: 'administrator-only',
      unconfiguredExamPolicy: vpCase.interactiveTruth.unconfiguredExamPolicy,
      stages: vpCase.interactiveTruth.caseTruth.stages,
    })

    const assetManifest = clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: packId,
      version,
      category: 'simulation',
      packKind: 'case-pack',
      title: vpCase.title,
      description: input.description
        ?? vpCase.description
        ?? `Immutable Case Pack exported from Virtual Patient ${vpCase.id} (nature=${vpCase.nature})`,
      classification: exportClassification,
      origin: exportOrigin,
      nature: vpCase.nature,
      usagePolicy,
      ...(deidentification !== undefined ? { deidentification } : {}),
      source: {
        publisher: 'clinmesh-virtual-patient-studio',
        sourceId: `${actor.workspaceId}:${vpCase.id}:v${vpCase.version}`,
        retrievedAt: exportedAt,
      },
      license: exportLicense,
      storage: {
        format: 'clinmesh.case-pack.v1',
        uri: storageUri,
      },
      clinicalMetadata: {
        country: 'CN',
        locale: 'zh-CN',
        population: vpCase.backbone.specialtyTags.join(', ') || 'general',
      },
      lineage: {
        snapshotId: compiled.contentHash,
      },
      createdAt: exportedAt,
    })

    const packManifest = clinMeshPackManifestSchema.parse({
      schemaVersion: 'clinmesh.pack.v1',
      packId,
      version,
      packKind: 'case-pack',
      assetManifest,
      payloadFiles,
      mediaRefs,
      createdAt: exportedAt,
    })

    const manifestBytes = textEncoder.encode(`${JSON.stringify(packManifest, null, 2)}\n`)
    const manifestMeta = await this.#blobStore.put(manifestBlobKey, manifestBytes, {
      contentType: 'application/json',
    })

    const registeredAssetManifest = clinMeshAssetManifestSchema.parse({
      ...assetManifest,
      storage: {
        ...assetManifest.storage,
        sha256: manifestMeta.sha256,
        byteLength: manifestMeta.byteLength,
      },
    })
    this.#catalogStore.registerAsset(registeredAssetManifest)

    return exportCasePackResponseSchema.parse({
      virtualPatientId: vpCase.id,
      packId,
      version,
      packKind: 'case-pack',
      nature: vpCase.nature,
      classification: exportClassification,
      assetId: packId,
      blobKey: manifestBlobKey,
      storageUri,
      contentHash: compiled.contentHash,
      files: [
        ...writtenFiles,
        {
          path: 'manifest.json',
          sha256: manifestMeta.sha256,
          byteLength: manifestMeta.byteLength,
        },
      ],
      exportedAt,
    })
  }

  async exportPatientRecordSnapshot(
    actor: ActorContext,
    id: string,
    rawInput: ExportVirtualPatientRecordRequest = {},
  ): Promise<ExportVirtualPatientRecordResponse> {
    assertAdministrator(actor, '导出 Patient Record Snapshot')
    if (this.#blobStore === undefined || this.#catalogStore === undefined) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_EXPORT_UNAVAILABLE',
        '当前运行环境未挂载 Data Governance BlobStore 或 DataCatalogStore，无法导出 Patient Record Snapshot',
        503,
      )
    }

    const input = exportVirtualPatientRecordRequestSchema.parse(rawInput)
    const vpCase = this.#repo.get(actor.workspaceId, id)
    if (vpCase === undefined) {
      throw new VirtualPatientError('VIRTUAL_PATIENT_NOT_FOUND', `未找到虚拟患者：${id}`, 404)
    }

    const compiled = compileVirtualPatientCase(vpCase)
    const recordId = input.recordId ?? `vp-patient-record-${sanitizeSafeSegment(vpCase.id, 'case', 64)}`
    const version = input.version ?? `1.0.${vpCase.version}-${compiled.contentHash.slice(0, 8)}`
    const blobPrefix = `virtual-patients/patient-records/${actor.workspaceId}/${recordId}/${version}`
    const manifestBlobKey = `${blobPrefix}/manifest.json`
    const storageUri = `blob://${manifestBlobKey}`

    // Immutable (recordId, version) collision check
    if (
      this.#catalogStore.getAsset(recordId, version) !== undefined
      || (await this.#blobStore.head(manifestBlobKey)) !== undefined
    ) {
      throw new VirtualPatientError(
        'VIRTUAL_PATIENT_PACK_EXISTS',
        `不可变患者记录快照 ${recordId}@${version} 已存在，禁止覆盖写入`,
        409,
      )
    }

    const exportedAt = this.#now().toISOString()
    const isDeidentifiedReal = vpCase.backbone.origin === 'deidentified-real'
    const exportOrigin = vpCase.backbone.origin
    const exportClassification = isDeidentifiedReal ? ('controlled-deidentified' as const) : ('synthetic' as const)

    let deidentification: DeidentificationAttestation | undefined
    if (isDeidentifiedReal) {
      if (vpCase.backbone.deidentificationAttestationRef === undefined) {
        throw new VirtualPatientError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '去标识化真实病例骨架必须提供 deidentificationAttestationRef 才允许导出',
          400,
        )
      }
      deidentification = {
        method: 'case-source-deidentified',
        attestedBy: vpCase.backbone.deidentificationAttestationRef,
        attestedAt: exportedAt,
        noDirectIdentifiers: true,
      }
    }

    const canRedistribute = vpCase.backbone.origin === 'authored-synthetic'
    const exportLicense = isDeidentifiedReal
      ? { id: 'RESTRICTED-DEIDENTIFIED', redistribution: false }
      : vpCase.backbone.origin === 'open-dataset'
        ? { id: 'OPEN-DATASET-DERIVED-RESTRICTED', redistribution: false }
        : { id: 'CC0-1.0', redistribution: true }

    const usagePolicy = buildDefaultDataUsagePolicy({
      classification: exportClassification,
      nature: vpCase.nature,
      redistribution: canRedistribute,
    })

    const patientEntry = compiled.bundle.entry.find(entry => entry.resource.resourceType === 'Patient')
    const patientId = typeof patientEntry?.resource.id === 'string'
      ? patientEntry.resource.id
      : `vp-patient-${sanitizeSafeSegment(vpCase.id, 'case', 64)}`
    const birthDate = birthDateForCase(vpCase)

    const patientSubject = patientRecordSubjectSchema.parse({
      patientId,
      displayName: vpCase.localization.displayName,
      gender: vpCase.backbone.sex,
      birthDate,
      identifiers: [
        {
          system: 'urn:cn-health-data:simulated-resident-id',
          value: vpCase.localization.residentId,
          use: 'official',
        },
        {
          system: 'urn:cn-health-data:synthetic-mrn',
          value: vpCase.localization.mrn,
          use: 'usual',
        },
      ],
      nature: vpCase.nature,
      classification: exportClassification,
      localization: {
        province: vpCase.localization.province,
        city: vpCase.localization.city,
        district: vpCase.localization.district,
        postalCode: vpCase.localization.postalCode,
        insuranceDisplay: vpCase.localization.insuranceDisplay,
      },
    })

    // Strictly ZERO Case Truth: only visible external history + Patient resource
    const visibleFhirResources = [
      ...(patientEntry !== undefined
        ? [{
            sourceReference: patientEntry.fullUrl,
            resourceType: 'Patient',
            resource: { ...patientEntry.resource },
          }]
        : []),
      ...compiled.goldenCase.externalHistory.visibleResources.map(item => ({
        sourceReference: item.sourceReference,
        resourceType: item.resourceType,
        resource: { ...item.resource },
      })),
    ]

    const timelineEvents: ClinicalTimelineEvent[] = []
    for (const item of vpCase.backbone.pastHistory) {
      const occurredAt = toIsoDateTime(item.date, exportedAt)
      timelineEvents.push(clinicalTimelineEventSchema.parse({
        id: `hist-${item.id}`,
        subjectId: patientId,
        stage: 'history',
        category: item.category,
        occurredAt,
        recordedAt: occurredAt,
        resourceRef: `Condition/${item.id}`,
        nature: vpCase.nature,
        derivation: mapDerivationToPolicy(item.derivation),
        certainty: 'confirmed',
        summary: item.summary,
      }))
    }
    for (const diag of vpCase.backbone.diagnoses) {
      if (!diag.visibleInHistory) continue
      const occurredAt = toIsoDateTime(diag.onsetDate, exportedAt)
      timelineEvents.push(clinicalTimelineEventSchema.parse({
        id: `diag-${diag.id}`,
        subjectId: patientId,
        stage: 'history',
        category: 'condition',
        occurredAt,
        recordedAt: occurredAt,
        resourceRef: `Condition/${diag.id}`,
        nature: vpCase.nature,
        derivation: mapDerivationToPolicy(diag.derivation),
        certainty: 'confirmed',
        summary: diag.localizedDisplay ?? diag.display,
      }))
    }
    for (const lab of vpCase.backbone.labs) {
      if (lab.visibleInHistory !== true) continue
      const occurredAt = toIsoDateTime(lab.collectedAt, exportedAt)
      timelineEvents.push(clinicalTimelineEventSchema.parse({
        id: `lab-${lab.id}`,
        subjectId: patientId,
        stage: 'history',
        category: 'laboratory',
        occurredAt,
        recordedAt: occurredAt,
        resourceRef: `Observation/${lab.id}`,
        nature: vpCase.nature,
        derivation: mapDerivationToPolicy(lab.derivation),
        certainty: 'confirmed',
        summary: `${lab.localizedDisplay ?? lab.display}: ${lab.value} ${lab.unit}`,
      }))
    }
    for (const med of vpCase.backbone.medications) {
      const occurredAt = toIsoDateTime(med.startedAt, exportedAt)
      timelineEvents.push(clinicalTimelineEventSchema.parse({
        id: `med-${med.id}`,
        subjectId: patientId,
        stage: 'history',
        category: 'medication',
        occurredAt,
        recordedAt: occurredAt,
        resourceRef: `MedicationRequest/${med.id}`,
        nature: vpCase.nature,
        derivation: mapDerivationToPolicy(med.derivation),
        certainty: 'confirmed',
        summary: `${med.localizedDisplay ?? med.display}${med.dosage !== undefined ? ` (${med.dosage})` : ''}`,
      }))
    }
    for (const proc of vpCase.backbone.procedures) {
      const occurredAt = toIsoDateTime(proc.performedAt, exportedAt)
      timelineEvents.push(clinicalTimelineEventSchema.parse({
        id: `proc-${proc.id}`,
        subjectId: patientId,
        stage: 'history',
        category: 'procedure',
        occurredAt,
        recordedAt: occurredAt,
        resourceRef: `Procedure/${proc.id}`,
        nature: vpCase.nature,
        derivation: mapDerivationToPolicy(proc.derivation),
        certainty: 'confirmed',
        summary: proc.localizedDisplay ?? proc.display,
      }))
    }

    const fieldDerivations: PatientRecordFieldDerivationEntry[] = [
      patientRecordFieldDerivationEntrySchema.parse({
        resourceType: 'Patient',
        fieldPath: 'localization.cn-identity',
        derivation: 'synthetic',
        nature: vpCase.nature,
        sourceSystem: 'clinmesh-cn-identity-localizer',
      }),
      ...vpCase.backbone.pastHistory.map(item => patientRecordFieldDerivationEntrySchema.parse({
        resourceType: 'Condition',
        fieldPath: `pastHistory.${item.id}`,
        derivation: mapDerivationToPolicy(item.derivation),
        nature: vpCase.nature,
      })),
      ...vpCase.backbone.diagnoses
        .filter(diag => diag.visibleInHistory)
        .map(diag => patientRecordFieldDerivationEntrySchema.parse({
          resourceType: 'Condition',
          fieldPath: `diagnoses.${diag.id}`,
          derivation: mapDerivationToPolicy(diag.derivation),
          nature: vpCase.nature,
        })),
      ...vpCase.backbone.labs
        .filter(lab => lab.visibleInHistory === true)
        .map(lab => patientRecordFieldDerivationEntrySchema.parse({
          resourceType: 'Observation',
          fieldPath: `labs.${lab.id}`,
          derivation: mapDerivationToPolicy(lab.derivation),
          nature: vpCase.nature,
        })),
      ...vpCase.backbone.medications.map(med => patientRecordFieldDerivationEntrySchema.parse({
        resourceType: 'MedicationRequest',
        fieldPath: `medications.${med.id}`,
        derivation: mapDerivationToPolicy(med.derivation),
        nature: vpCase.nature,
      })),
      ...vpCase.backbone.procedures.map(proc => patientRecordFieldDerivationEntrySchema.parse({
        resourceType: 'Procedure',
        fieldPath: `procedures.${proc.id}`,
        derivation: mapDerivationToPolicy(proc.derivation),
        nature: vpCase.nature,
      })),
    ]

    const byResourceType: Record<string, number> = {}
    for (const entry of visibleFhirResources) {
      byResourceType[entry.resourceType] = (byResourceType[entry.resourceType] ?? 0) + 1
    }
    const byStage: Record<string, number> = {}
    const stageSet = new Set<ClinicalTimelineEvent['stage']>()
    for (const event of timelineEvents) {
      stageSet.add(event.stage)
      byStage[event.stage] = (byStage[event.stage] ?? 0) + 1
    }

    const occurredTimes = timelineEvents
      .map(event => event.occurredAt)
      .filter((ts): ts is string => ts !== undefined)
      .toSorted()
    const recordedTimes = timelineEvents.map(event => event.recordedAt).toSorted()

    const payloadFiles: PatientRecordPayloadFile[] = []
    const writtenFiles: Array<{ readonly path: string; readonly sha256: string; readonly byteLength: number }> = []

    const putRecordJsonFile = async (relPath: string, payload: unknown): Promise<void> => {
      const bytes = textEncoder.encode(`${JSON.stringify(payload, null, 2)}\n`)
      const meta = await this.#blobStore!.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: 'application/json',
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType: 'application/json',
        format: 'json',
      })
      writtenFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
      })
    }

    await putRecordJsonFile('patient.json', patientSubject)
    await putRecordJsonFile('fhir-visible.json', visibleFhirResources)
    await putRecordJsonFile('timeline.json', timelineEvents)
    await putRecordJsonFile('field-derivations.json', fieldDerivations)

    const snapshotContentHash = canonicalJsonHash({
      recordId,
      version,
      patientSubject,
      visibleFhirResources,
      timelineEvents,
      fieldDerivations,
    })

    const strippedHiddenCount =
      compiled.goldenCase.caseTruth.hiddenResources.length
      + vpCase.interactiveTruth.imagingBindings.length
      + vpCase.interactiveTruth.pathologyBindings.length

    const recordManifest = patientRecordManifestSchema.parse({
      schemaVersion: PATIENT_RECORD_SCHEMA_VERSION,
      recordId,
      version,
      workspaceId: actor.workspaceId,
      sourceEpoch: actor.epoch,
      patientId,
      nature: vpCase.nature,
      classification: exportClassification,
      usagePolicy,
      coverage: {
        stages: [...stageSet],
        resourceTypes: Object.keys(byResourceType).toSorted(),
        hasConsultations: false,
        hasMediaRefs: false,
        ...(occurredTimes[0] !== undefined ? { earliestOccurredAt: occurredTimes[0] } : {}),
        ...(recordedTimes.at(-1) !== undefined ? { latestRecordedAt: recordedTimes.at(-1) } : {}),
      },
      counts: {
        timelineEvents: timelineEvents.length,
        fhirResources: visibleFhirResources.length,
        consultations: 0,
        mediaRefs: 0,
        fieldDerivations: fieldDerivations.length,
        byResourceType,
        byStage,
      },
      files: payloadFiles,
      mediaRefs: [],
      redactionReport: {
        strippedCaseTruth: true,
        strippedPrivateMediaBindings: true,
        strippedCredentials: true,
        strippedKeyCount: strippedHiddenCount,
        redactedSecretCount: 0,
      },
      contentHash: snapshotContentHash,
      createdAt: exportedAt,
    })

    await putRecordJsonFile('patient-record.json', recordManifest)

    const assetManifest = clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: recordId,
      version,
      category: 'personal-health',
      packKind: 'patient-record-snapshot',
      title: `${vpCase.title} · Patient Record Snapshot`,
      description: input.description
        ?? vpCase.description
        ?? `Redacted clinmesh.patient-record.v1 snapshot exported from Virtual Patient ${vpCase.id} (zero Case Truth)`,
      classification: exportClassification,
      origin: exportOrigin,
      nature: vpCase.nature,
      usagePolicy,
      ...(deidentification !== undefined ? { deidentification } : {}),
      source: {
        publisher: 'clinmesh-virtual-patient-studio',
        sourceId: `${actor.workspaceId}:${vpCase.id}:v${vpCase.version}`,
        retrievedAt: exportedAt,
      },
      license: exportLicense,
      storage: {
        format: PATIENT_RECORD_SCHEMA_VERSION,
        uri: storageUri,
      },
      clinicalMetadata: {
        country: 'CN',
        locale: 'zh-CN',
        population: vpCase.backbone.specialtyTags.join(', ') || 'general',
      },
      lineage: {
        snapshotId: snapshotContentHash,
      },
      createdAt: exportedAt,
    })

    const packManifest = clinMeshPackManifestSchema.parse({
      schemaVersion: 'clinmesh.pack.v1',
      packId: recordId,
      version,
      packKind: 'patient-record-snapshot',
      assetManifest,
      payloadFiles: payloadFiles.map(({ format: _omitFormat, ...rest }) => rest),
      mediaRefs: [],
      createdAt: exportedAt,
    })

    const manifestBytes = textEncoder.encode(`${JSON.stringify(packManifest, null, 2)}\n`)
    const manifestMeta = await this.#blobStore.put(manifestBlobKey, manifestBytes, {
      contentType: 'application/json',
    })

    const registeredAssetManifest = clinMeshAssetManifestSchema.parse({
      ...assetManifest,
      storage: {
        ...assetManifest.storage,
        sha256: manifestMeta.sha256,
        byteLength: manifestMeta.byteLength,
      },
    })
    this.#catalogStore.registerAsset(registeredAssetManifest)

    return exportVirtualPatientRecordResponseSchema.parse({
      virtualPatientId: vpCase.id,
      schemaVersion: PATIENT_RECORD_SCHEMA_VERSION,
      recordId,
      version,
      packKind: 'patient-record-snapshot',
      nature: vpCase.nature,
      classification: exportClassification,
      assetId: recordId,
      blobKey: manifestBlobKey,
      storageUri,
      contentHash: snapshotContentHash,
      strippedCaseTruth: true,
      files: [
        ...writtenFiles,
        {
          path: 'manifest.json',
          sha256: manifestMeta.sha256,
          byteLength: manifestMeta.byteLength,
        },
      ],
      exportedAt,
    })
  }

  /**
   * Idempotently seeds 3 curated, 100%-synthetic Chinese clinical teaching virtual patients
   * (Cardiology NSTEMI/PCI, Endocrinology T2DM+CKD, Pulmonology CAP) when a workspace has 0 cases.
   */
  seedStarterCases(workspaceId: string): { readonly created: number; readonly total: number } {
    const existing = this.#repo.list(workspaceId, {})
    if (existing.length > 0) {
      return { created: 0, total: existing.length }
    }

    const systemAdmin: ActorContext = {
      actorId: 'system-starter-seed',
      workspaceId,
      epoch: 'epoch-1',
      organizationId: 'org-clinmesh',
      locationId: 'loc-admin',
      practitionerId: 'prac-system',
      practitionerRoleId: 'pr-admin',
      roleCode: 'administrator',
      scenarioRunId: 'starter-seed',
    }

    const starters: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly description: string
      readonly specialtyTags: readonly string[]
      readonly rawText: string
      readonly seed: string
    }> = [
      {
        id: 'vp-starter-cardio-nstemi',
        title: '心血管内科 · 急性非 ST 段抬高型心肌梗死（NSTEMI / PCI 评估）',
        description: '预置示范教学虚拟患者（纯合成三段式病例）：劳力性胸痛加重伴高敏肌钙蛋白升高，用于冠脉造影与双联抗血小板临床训练。',
        specialtyTags: ['心血管内科', '急性冠脉综合征'],
        seed: 'starter-cardio-nstemi-v1',
        rawText: '64-year-old male presenting with exertional chest tightness and diaphoresis for 2 days. Past medical history of essential hypertension and dyslipidemia. Blood pressure 152/92 mmHg, heart rate 88 bpm. Labs: High-sensitivity troponin I 412 ng/L, LDL-C 3.9 mmol/L, Serum creatinine 92 umol/L, Potassium 4.1 mmol/L. Primary diagnosis: Non-ST-elevation myocardial infarction (I21.4).',
      },
      {
        id: 'vp-starter-endo-t2dm-ckd',
        title: '内分泌与肾内科 · 2 型糖尿病合并慢性肾脏病（CKD 3b 期）',
        description: '预置示范教学虚拟患者（纯合成三段式病例）：血糖控制欠佳伴蛋白尿与 eGFR 下降，用于 SGLT2i / GLP-1RA 心肾保护用药调整训练。',
        specialtyTags: ['内分泌科', '肾脏内科'],
        seed: 'starter-endo-t2dm-ckd-v1',
        rawText: '58-year-old female with 10-year history of type 2 diabetes mellitus presenting with foamy urine and mild bilateral ankle edema for 3 weeks. Blood pressure 146/86 mmHg, BMI 28.4 kg/m2. Labs: HbA1c 8.4%, Fasting glucose 9.8 mmol/L, eGFR 41 mL/min/1.73m2, UACR 320 mg/g, Serum potassium 4.5 mmol/L. Primary diagnosis: Type 2 diabetes mellitus with diabetic chronic kidney disease (E11.22).',
      },
      {
        id: 'vp-starter-resp-cap-fever',
        title: '呼吸与危重症 · 社区获得性肺炎（高热门诊首诊评估）',
        description: '预置示范教学虚拟患者（纯合成三段式病例）：高热、咳嗽咳黄痰 4 天伴白细胞及 CRP 升高，用于 CURB-65 评分与经验性抗感染决策训练。',
        specialtyTags: ['呼吸内科', '发热门诊'],
        seed: 'starter-resp-cap-fever-v1',
        rawText: '46-year-old male presenting with fever up to 39.2 C, productive cough with yellow sputum, and right-sided pleuritic chest pain for 4 days. Respiratory rate 22/min, SpO2 95% on room air, Blood pressure 124/78 mmHg. Labs: WBC 14.6 x10^9/L, Neutrophils 84%, CRP 96 mg/L, Procalcitonin 1.4 ng/mL. Primary diagnosis: Community-acquired pneumonia (J18.9).',
      },
    ]

    let created = 0
    for (const starter of starters) {
      if (this.#repo.get(workspaceId, starter.id) !== undefined) continue
      try {
        const draft = draftVirtualPatientOverlay({
          origin: 'authored-synthetic',
          title: starter.title,
          specialtyTags: [...starter.specialtyTags],
          rawText: starter.rawText,
          seed: starter.seed,
        })
        this.create(systemAdmin, {
          id: starter.id,
          title: starter.title,
          description: starter.description,
          backbone: draft.backbone,
          localization: draft.localization,
          interactiveTruth: draft.interactiveTruth,
        })
        created += 1
      } catch {
        // Non-fatal: skip if already exists or schema check rejects
      }
    }

    return { created, total: this.#repo.list(workspaceId, {}).length }
  }

  bootstrapStarterCases(actor: ActorContext): VirtualPatientListResponse {
    assertAdministrator(actor, '初始化示范虚拟患者')
    this.seedStarterCases(actor.workspaceId)
    return this.list(actor, {})
  }
}
