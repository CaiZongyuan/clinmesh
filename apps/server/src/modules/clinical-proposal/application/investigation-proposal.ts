import { laboratoryBatchItemSchema, validateChangesetGroupPayload, type ClinicalChangesetInvestigationKind } from '@clinmesh/contracts/clinical-proposal'
import { laboratoryServiceSnapshotSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { laboratoryCatalogConfigSchema } from '../../diagnostics/index.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import { ClinicalProposalError } from '../domain/errors.ts'

const serviceConfig = z.object({ laboratoryService: laboratoryServiceSnapshotSchema })

export function assertInvestigationProposal(
  payload: Record<string, unknown>,
  investigationKind: ClinicalChangesetInvestigationKind | null,
  path: string,
  catalog: HospitalCatalogRepository | undefined,
  { workspaceId, epoch }: { workspaceId: string; epoch: string },
  rowId?: string,
) {
  const validation = validateChangesetGroupPayload('investigation-batch', payload, { investigationKind })
  if (!validation.success) {
    throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', path + '：' + validation.issues.join('；'), 400)
  }
  if (investigationKind !== 'laboratory') return
  for (const item of laboratoryBatchItemSchema.array().parse(validation.data.items)) {
    if (rowId !== undefined && rowId !== item.rowId) continue
    const service = catalog?.findDoctorOrderableLaboratoryService(workspaceId, epoch, item.catalogItemId)
    const local = service ? undefined : catalog?.findActiveOutpatientLaboratoryCatalogItem(workspaceId, epoch, item.catalogItemId)
    const allowed = service
      ? serviceConfig.parse(JSON.parse(service.config_json)).laboratoryService.allowedIndicationCodes
      : local && laboratoryCatalogConfigSchema.parse(JSON.parse(local.config_json ?? '{}')).allowedIndicationCodes
    if (!allowed) {
      throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', path + '.catalogItemId 未找到可开立的检验目录项', 400)
    }
    if (!allowed.includes(item.indicationCode)) {
      throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', path + '.indicationCode 必须选自 ' + allowed.join('、'), 400)
    }
  }
}
