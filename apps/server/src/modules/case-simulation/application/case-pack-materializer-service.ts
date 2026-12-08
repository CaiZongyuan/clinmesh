import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  casePackSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  type ClinMeshPackManifest,
} from '@clinmesh/contracts/data-foundation'
import { verifyBundleDirectory } from '@clinmesh/data-foundation/distribution'
import {
  fhirInputBundleSchema,
  goldenCaseArtifactSchema,
} from '@clinmesh/data-foundation/fhir-pipeline'
import { z } from 'zod'
import type { ActorContext, CommandEffect, CommandExecutor } from '../../../kernel/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'
import {
  defaultGoldenCaseCompiler,
  GoldenCaseCompileError,
} from '../domain/golden-case-compiler.ts'
import { contentAddressedBatchId, createSyntheticPatientProfiles } from '../domain/synthetic-patient-profile.ts'
import type { PatientPersonaRepository } from '../infra/persona-repository.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import type { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'

export interface ResolvedInstalledCasePack {
  readonly packId: string
  readonly version: string
  readonly packKind: ClinMeshPackManifest['packKind']
  readonly bundleDir: string
  readonly payloadDir: string
  readonly manifest: ClinMeshPackManifest
}

export type InstalledCasePackResolver = (
  packId: string,
  version: string,
) => Promise<ResolvedInstalledCasePack>

export const materializeCasePackRequestSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  expectedEpoch: z.string().trim().min(1).max(128).optional(),
}).strict()

export type MaterializeCasePackRequest = z.infer<typeof materializeCasePackRequestSchema>

export const materializedCasePackResultSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  caseId: z.string().min(1),
  profileId: z.string().min(1),
  caseRevision: z.number().int().positive(),
  activeBriefRevision: z.number().int().positive(),
  status: z.enum(['brief-ready', 'started', 'completed']),
  caseType: z.enum(['follow-up', 'new-problem', 'preventive']),
  visibleHistoryCount: z.number().int().nonnegative(),
  sourceNamespace: z.string().min(1),
}).strict()

export type MaterializedCasePackResult = z.infer<typeof materializedCasePackResultSchema>

export class CasePackMaterializerService {
  readonly #commands: CommandExecutor
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #cases: SyntheticCaseRepository
  readonly #personas: PatientPersonaRepository
  readonly #resolveInstalledPack: InstalledCasePackResolver | undefined

  constructor(deps: {
    readonly commands: CommandExecutor
    readonly profiles: SyntheticPatientProfileRepository
    readonly cases: SyntheticCaseRepository
    readonly personas: PatientPersonaRepository
    readonly resolveInstalledPack?: InstalledCasePackResolver | undefined
  }) {
    this.#commands = deps.commands
    this.#profiles = deps.profiles
    this.#cases = deps.cases
    this.#personas = deps.personas
    this.#resolveInstalledPack = deps.resolveInstalledPack
  }

  async materialize(input: {
    readonly context: ActorContext
    readonly packId: string
    readonly version: string
    readonly expectedEpoch?: string | undefined
    readonly idempotencyKey: string
  }) {
    if (input.context.roleCode !== 'administrator') {
      throw new AuthoredCasePackError(
        'ROLE_NOT_ALLOWED',
        '只有管理员可以从已拉取的 Case Pack 物化病例',
        403,
      )
    }
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== input.context.epoch) {
      throw new AuthoredCasePackError(
        'CASE_PACK_EPOCH_CONFLICT',
        '病例包物化意图所属数据世代已变化',
        409,
      )
    }
    if (this.#resolveInstalledPack === undefined) {
      throw new AuthoredCasePackError(
        'CASE_PACK_RESOLVER_UNAVAILABLE',
        '未配置已安装病例包解析器',
        409,
      )
    }

    const req = materializeCasePackRequestSchema.parse({
      packId: input.packId,
      version: input.version,
      ...(input.expectedEpoch === undefined ? {} : { expectedEpoch: input.expectedEpoch }),
    })

    const resolved = await this.#resolveInstalledPack(req.packId, req.version)
    if (resolved.packKind !== 'case-pack') {
      throw new AuthoredCasePackError(
        'PACK_KIND_MISMATCH',
        `数据包 ${req.packId}@${req.version} 类型为 "${resolved.packKind}"，仅允许物化 "case-pack"`,
        409,
      )
    }

    // Independently verify bundle integrity before parsing payload files.
    const verifiedBundle = await verifyBundleDirectory(resolved.bundleDir)
    const verifiedManifest = verifiedBundle.manifest

    const rawCasePack = JSON.parse(
      await readFile(join(resolved.payloadDir, 'case-pack.json'), 'utf8'),
    ) as unknown
    const casePack = casePackSchema.parse(rawCasePack)

    const rawGoldenCase = JSON.parse(
      await readFile(join(resolved.payloadDir, 'golden-case.json'), 'utf8'),
    ) as unknown
    const goldenCase = goldenCaseArtifactSchema.parse(rawGoldenCase)

    // Enforce strict cross-file parity across verified manifest.json, resolved catalog manifest, case-pack.json, and golden-case.json.
    const verifiedAsset = verifiedManifest.assetManifest
    const resolvedAsset = resolved.manifest.assetManifest
    const mismatches: string[] = []
    if (verifiedManifest.packId !== resolved.manifest.packId || verifiedManifest.version !== resolved.manifest.version) {
      mismatches.push(
        `verified bundle identity ${verifiedManifest.packId}@${verifiedManifest.version} differs from resolved ${resolved.manifest.packId}@${resolved.manifest.version}`,
      )
    }
    if (
      verifiedAsset.classification !== resolvedAsset.classification
      || verifiedAsset.origin !== resolvedAsset.origin
    ) {
      mismatches.push(
        'verified manifest.json asset metadata differs from resolved catalog manifest',
      )
    }
    if (casePack.packId !== verifiedManifest.packId || casePack.version !== verifiedManifest.version) {
      mismatches.push(
        `case-pack.json identity ${casePack.packId}@${casePack.version} differs from manifest ${verifiedManifest.packId}@${verifiedManifest.version}`,
      )
    }
    if (goldenCase.packId !== verifiedManifest.packId || goldenCase.packVersion !== verifiedManifest.version) {
      mismatches.push(
        `golden-case.json identity ${goldenCase.packId}@${goldenCase.packVersion} differs from manifest ${verifiedManifest.packId}@${verifiedManifest.version}`,
      )
    }
    if (casePack.classification !== verifiedAsset.classification) {
      mismatches.push(
        `case-pack.json classification "${casePack.classification}" differs from manifest "${verifiedAsset.classification}"`,
      )
    }
    if (goldenCase.classification !== verifiedAsset.classification) {
      mismatches.push(
        `golden-case.json classification "${goldenCase.classification}" differs from manifest "${verifiedAsset.classification}"`,
      )
    }
    if (verifiedAsset.origin === undefined) {
      mismatches.push('manifest.json assetManifest is missing required origin for case-pack materialization')
    } else {
      if (casePack.origin !== verifiedAsset.origin) {
        mismatches.push(
          `case-pack.json origin "${casePack.origin}" differs from manifest "${verifiedAsset.origin}"`,
        )
      }
      if (goldenCase.origin !== verifiedAsset.origin) {
        mismatches.push(
          `golden-case.json origin "${goldenCase.origin}" differs from manifest "${verifiedAsset.origin}"`,
        )
      }
    }
    if (casePack.origin !== goldenCase.origin) {
      mismatches.push(
        `case-pack.json origin "${casePack.origin}" differs from golden-case.json "${goldenCase.origin}"`,
      )
    }
    const canonicalAttestation = (
      entry: {
        readonly attestedAt: string
        readonly attestedBy: string
        readonly method: string
        readonly noDirectIdentifiers: boolean
        readonly notes?: string | undefined
      } | undefined,
    ): string | undefined => (entry === undefined
      ? undefined
      : JSON.stringify({
          attestedAt: entry.attestedAt,
          attestedBy: entry.attestedBy,
          method: entry.method,
          noDirectIdentifiers: entry.noDirectIdentifiers,
          ...(entry.notes === undefined ? {} : { notes: entry.notes }),
        }))
    const manifestAttest = canonicalAttestation(verifiedAsset.deidentification)
    const resolvedAttest = canonicalAttestation(resolvedAsset.deidentification)
    const casePackAttest = canonicalAttestation(casePack.deidentification)
    const goldenCaseAttest = canonicalAttestation(goldenCase.deidentification)
    const requiresAttestation =
      verifiedAsset.origin === 'deidentified-real'
      || casePack.origin === 'deidentified-real'
      || goldenCase.origin === 'deidentified-real'
      || verifiedAsset.classification === 'controlled-deidentified'
      || verifiedAsset.classification === 'public-deidentified'
      || manifestAttest !== undefined
      || casePackAttest !== undefined
      || goldenCaseAttest !== undefined
    if (requiresAttestation) {
      if (manifestAttest === undefined) {
        mismatches.push('manifest.json is missing required deidentification attestation')
      }
      if (casePackAttest === undefined) {
        mismatches.push('case-pack.json is missing required deidentification attestation')
      }
      if (goldenCaseAttest === undefined) {
        mismatches.push('golden-case.json is missing required deidentification attestation')
      }
      if (manifestAttest !== undefined && resolvedAttest !== manifestAttest) {
        mismatches.push('verified manifest.json deidentification attestation differs from catalog manifest')
      }
      if (manifestAttest !== undefined && casePackAttest !== undefined && manifestAttest !== casePackAttest) {
        mismatches.push('case-pack.json deidentification attestation differs from manifest.json')
      }
      if (manifestAttest !== undefined && goldenCaseAttest !== undefined && manifestAttest !== goldenCaseAttest) {
        mismatches.push('golden-case.json deidentification attestation differs from manifest.json')
      }
    }
    if (mismatches.length > 0) {
      throw new AuthoredCasePackError(
        'CASE_PACK_METADATA_MISMATCH',
        `病例包 ${req.packId}@${req.version} 内部元数据与已验证 manifest.json 不一致：${mismatches.join('; ')}`,
        409,
      )
    }

    const rawCaseSource = JSON.parse(
      await readFile(join(resolved.payloadDir, casePack.caseSource.sourcePath), 'utf8'),
    ) as unknown
    const caseSourceBundle = fhirInputBundleSchema.parse(rawCaseSource)

    const bundleFormat = casePack.caseSource.format === 'fhir-r5-bundle'
      ? ('fhir-r5-bundle' as const)
      : ('fhir-r4-bundle' as const)
    const originForCompiler = goldenCase.origin === 'reference-standard'
      ? ('open-dataset' as const)
      : goldenCase.origin

    // Re-compile through GoldenCaseCompiler to guarantee Case Truth isolation,
    // de-identification attestation, and zero persona diagnosis leak.
    let compiledGolden
    try {
      compiledGolden = defaultGoldenCaseCompiler.compile({
        bundle: caseSourceBundle,
        format: bundleFormat,
        indexEncounterReference: goldenCase.caseTruth.indexEncounterReference,
        origin: originForCompiler,
        persona: goldenCase.persona.content,
        provenance: {
          origin: originForCompiler,
          sourceId: goldenCase.caseId,
          datasetId: goldenCase.packId,
          releaseVersion: goldenCase.packVersion,
          ...(goldenCase.deidentification !== undefined
            ? {
                deidentificationAttestationRef: `${goldenCase.deidentification.attestedBy}@${goldenCase.deidentification.attestedAt}`,
              }
            : {}),
        },
      })
    } catch (error) {
      if (error instanceof GoldenCaseCompileError) {
        throw new AuthoredCasePackError(error.code, error.message, 409)
      }
      throw error
    }

    const sourceHash = canonicalJsonHash(caseSourceBundle)

    return this.#commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: materializedCasePackResultSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: {
        packId: req.packId,
        version: req.version,
        caseId: goldenCase.caseId,
        sourceHash,
      },
      operation: 'synthetic-case.case-pack.materialize',
    }, () => {
      const now = new Date().toISOString()
      const effects: CommandEffect[] = []
      const [builtProfile] = createSyntheticPatientProfiles({
        authoring: {
          draftId: goldenCase.caseId,
          packageId: req.packId,
          packageVersion: req.version,
        },
        batchId: contentAddressedBatchId(`case-pack:${req.packId}@${req.version}`, sourceHash),
        batchName: casePack.title,
        createdAt: now,
        sources: [{
          format: bundleFormat,
          hash: sourceHash,
          patientId: goldenCase.patient.id,
          raw: caseSourceBundle,
        }],
        workspaceId: input.context.workspaceId,
      })
      const fixedProfile = builtProfile!

      let syntheticCase = this.#cases.getByProfile(input.context.workspaceId, fixedProfile.profileId)
      const created = syntheticCase === undefined
      if (syntheticCase === undefined) {
        const restored = this.#profiles.createBatch([fixedProfile], input.context.actorId)
        let profile = this.#profiles.get(input.context.workspaceId, fixedProfile.profileId)!
        const retired = this.#cases.getByProfileRevision(
          input.context.workspaceId,
          profile.profileId,
          profile.revision,
        )
        if (retired !== undefined) {
          profile = { ...profile, revision: profile.revision + 1, updatedAt: now }
          if (!this.#profiles.update(profile, profile.revision - 1, input.context.actorId)) {
            throw new AuthoredCasePackError(
              'CASE_PACK_REVISION_CONFLICT',
              '病例包档案修订已变化',
              409,
            )
          }
        }
        syntheticCase = this.#cases.createFromProfile({
          actorId: input.context.actorId,
          compiled: compiledGolden.indexCase,
          profile,
        })
        effects.push({
          kind: restored.length === 0 && retired === undefined ? 'created' : 'updated',
          reference: `SyntheticPatientProfile/${profile.profileId}`,
          versionId: String(profile.revision),
        })
      }

      if (syntheticCase.activeBriefRevision === null && syntheticCase.status === 'brief-pending') {
        let persona = this.#personas.listRevisions(input.context.workspaceId, syntheticCase.caseId)?.items[0]
        if (persona === undefined) {
          persona = this.#personas.createRevision({
            caseId: syntheticCase.caseId,
            content: goldenCase.persona.content,
            createdAt: now,
            inputHash: canonicalJsonHash({
              packId: req.packId,
              version: req.version,
              sourceHash,
            }),
            model: goldenCase.persona.model,
            outputHash: canonicalJsonHash(goldenCase.persona.content),
            promptHash: goldenCase.contentHash,
            promptVersion: goldenCase.persona.version,
            workspaceId: input.context.workspaceId,
          })
          effects.push({
            kind: 'created',
            reference: `PatientPersona/${syntheticCase.caseId}/${persona.revision}`,
            versionId: String(persona.revision),
          })
        }
        const selected = this.#personas.selectRevision({
          caseId: syntheticCase.caseId,
          expectedCaseRevision: syntheticCase.revision,
          now,
          personaRevision: persona.revision,
          workspaceId: input.context.workspaceId,
        })
        if (selected === undefined) {
          throw new AuthoredCasePackError(
            'CASE_PACK_REVISION_CONFLICT',
            '病例档案修订已变化，无法自动选用患者画像',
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

      if (syntheticCase.activeBriefRevision === null) {
        throw new AuthoredCasePackError(
          'CASE_PACK_PERSONA_MISSING',
          '病例包物化后缺少已选用的患者画像修订',
          409,
        )
      }

      const status: MaterializedCasePackResult['status'] = syntheticCase.status === 'started'
        ? 'started'
        : syntheticCase.status === 'completed'
          ? 'completed'
          : 'brief-ready'

      return {
        data: {
          packId: req.packId,
          version: req.version,
          caseId: syntheticCase.caseId,
          profileId: syntheticCase.profileId,
          caseRevision: syntheticCase.revision,
          activeBriefRevision: syntheticCase.activeBriefRevision,
          status,
          caseType: syntheticCase.caseType,
          visibleHistoryCount: syntheticCase.visibleHistoryCount,
          sourceNamespace: goldenCase.sourceNamespace,
        },
        effects,
      }
    })
  }
}
