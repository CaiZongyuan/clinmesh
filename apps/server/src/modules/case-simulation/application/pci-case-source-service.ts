import {
  pciCaseSourceSchema,
  type pciCaseSourcePrepareRequestSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import type { z } from 'zod'
import type { ActorContext, CommandEffect, CommandExecutor } from '../../../kernel/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { compileGoldenCase } from '../domain/golden-case-compiler.ts'
import {
  buildFixedPciCaseSource,
  PCI_CASE_SOURCE_PACKAGE,
  PciCaseSourceError,
} from '../domain/pci-case-source.ts'
import { pciDataPackage } from '../../inpatient/index.ts'
import { pciPatientPersonaTemplate } from '../domain/pci-patient-persona.ts'
import { contentAddressedBatchId, createSyntheticPatientProfiles } from '../domain/synthetic-patient-profile.ts'
import type { PatientPersonaRepository } from '../infra/persona-repository.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import type { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'

export { PciCaseSourceError }

export class PciCaseSource {
  constructor(
    readonly commands: CommandExecutor,
    readonly profiles: SyntheticPatientProfileRepository,
    readonly cases: SyntheticCaseRepository,
    readonly personas: PatientPersonaRepository,
  ) {}

  prepare(
    context: ActorContext,
    input: z.infer<typeof pciCaseSourcePrepareRequestSchema>['input'],
    idempotencyKey: string,
  ) {
    const source = buildFixedPciCaseSource()
    return this.commands.execute({
      context,
      input,
      idempotencyKey,
      idempotencyScope: 'workspace',
      operation: 'synthetic-case.pci-source.prepare',
      expectedVersions: {},
      dataSchema: pciCaseSourceSchema,
      authorize: () => {
        if (context.roleCode !== 'administrator') {
          throw new PciCaseSourceError('ROLE_NOT_ALLOWED', '只有管理员可以准备固定 PCI 病例来源', 403)
        }
        if (input.expectedEpoch !== context.epoch) {
          throw new PciCaseSourceError('PCI_SOURCE_EPOCH_CONFLICT', '病例来源准备意图所属数据世代已变化', 409)
        }
      },
    }, () => {
      const fixedProfile = createSyntheticPatientProfiles({
        batchId: contentAddressedBatchId(`${PCI_CASE_SOURCE_PACKAGE.id}:${PCI_CASE_SOURCE_PACKAGE.version}:case-source`, source.hash),
        batchName: '固定 PCI 黄金病例来源',
        createdAt: new Date().toISOString(),
        sources: [source],
        workspaceId: context.workspaceId,
        authoring: {
          packageId: PCI_CASE_SOURCE_PACKAGE.id,
          packageVersion: PCI_CASE_SOURCE_PACKAGE.version,
          draftId: pciDataPackage.caseDraft.id,
        },
      })[0]!
      let syntheticCase = this.cases.getByProfile(context.workspaceId, fixedProfile.profileId)
      const created = syntheticCase === undefined
      const effects: CommandEffect[] = []
      if (syntheticCase === undefined) {
        const restored = this.profiles.createBatch([fixedProfile], context.actorId)
        let profile = this.profiles.get(context.workspaceId, fixedProfile.profileId)!
        const retired = this.cases.getByProfileRevision(context.workspaceId, profile.profileId, profile.revision)
        if (retired !== undefined) {
          profile = { ...profile, revision: profile.revision + 1, updatedAt: new Date().toISOString() }
          if (!this.profiles.update(profile, profile.revision - 1, context.actorId)) {
            throw new PciCaseSourceError('PCI_SOURCE_REVISION_CONFLICT', '固定病例档案修订已变化', 409)
          }
        }
        const goldenCase = compileGoldenCase({
          bundle: source.raw,
          format: 'fhir-r4-bundle',
          origin: 'authored-synthetic',
          provenance: {
            origin: 'authored-synthetic',
            releaseVersion: PCI_CASE_SOURCE_PACKAGE.version,
            sourceId: `${PCI_CASE_SOURCE_PACKAGE.id}:${pciDataPackage.caseDraft.id}`,
          },
        })
        syntheticCase = this.cases.createFromProfile({
          actorId: context.actorId,
          profile,
          compiled: goldenCase.indexCase,
        })
        effects.push({
          kind: restored.length === 0 && retired === undefined ? 'created' : 'updated',
          reference: `SyntheticPatientProfile/${profile.profileId}`,
          versionId: String(profile.revision),
        })
      }
      // 已选用或已消费的病例保持原样；旧版未选用的人工修订优先于模板。
      const needsSelection = syntheticCase.activeBriefRevision === null && syntheticCase.status === 'brief-pending'
      const pendingJob = syntheticCase.status === 'started'
        ? undefined
        : this.personas.getPendingJob(context.workspaceId, syntheticCase.caseId)
      if (pendingJob !== undefined && (pendingJob.status === 'running' || !needsSelection)) {
        throw new PciCaseSourceError(
          'PCI_SOURCE_PERSONA_RUNNING',
          '患者档案有未完成的生成任务，请等待原任务结束后重新准备',
          409,
        )
      }
      if (needsSelection) {
        const now = new Date().toISOString()
        const stopped = this.personas.failQueuedForCase({
          workspaceId: context.workspaceId,
          caseId: syntheticCase.caseId,
          now,
          error: {
            code: 'PERSONA_JOB_SUPERSEDED',
            message: '固定病例准备已替代尚未开始的患者档案生成任务',
          },
        })
        effects.push(...stopped.map(job => ({
          kind: 'updated' as const,
          reference: `PatientPersonaJob/${job.jobId}`,
          versionId: 'failed',
        })))
        let persona = this.personas.listRevisions(context.workspaceId, syntheticCase.caseId)!.items[0]
        if (persona === undefined) {
          persona = this.personas.createRevision({
            workspaceId: context.workspaceId,
            caseId: syntheticCase.caseId,
            createdAt: now,
            content: pciPatientPersonaTemplate.content,
            model: 'clinmesh-authored-template',
            promptVersion: pciPatientPersonaTemplate.version,
            promptHash: canonicalJsonHash(pciPatientPersonaTemplate),
            inputHash: canonicalJsonHash({
              sourceHash: source.hash,
              authoring: fixedProfile.source.authoring,
            }),
            outputHash: canonicalJsonHash(pciPatientPersonaTemplate.content),
          })
          effects.push({
            kind: 'created',
            reference: `PatientPersona/${syntheticCase.caseId}/${persona.revision}`,
            versionId: String(persona.revision),
          })
        }
        const selected = this.personas.selectRevision({
          workspaceId: context.workspaceId,
          caseId: syntheticCase.caseId,
          now,
          personaRevision: persona.revision,
          expectedCaseRevision: syntheticCase.revision,
        })
        if (selected === undefined) {
          throw new PciCaseSourceError('PCI_SOURCE_REVISION_CONFLICT', '固定病例档案修订已变化', 409)
        }
        syntheticCase = selected
        effects.push({
          kind: created ? 'created' : 'updated',
          reference: `SyntheticCase/${syntheticCase.caseId}`,
          versionId: String(syntheticCase.revision),
        })
      }
      return {
        data: {
          case: syntheticCase,
          profileId: fixedProfile.profileId,
          sourceHash: source.hash,
          packageVersion: PCI_CASE_SOURCE_PACKAGE.version,
        },
        effects,
      }
    })
  }
}
