import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import { coronarySelectionSchema, coronaryVersion, type CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import { compileAuthoredCasePack } from '../domain/authored-case-pack-compiler.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { coronaryGoldenCases, isChestCt3dGoldenCase } from '../domain/coronary-golden-cases.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'

const clinic = 'CLINIC-CARD-CAD'
const visitTypeId = 'visit-specialist-cad'

const packagesByMode = {
  'ai:ai': 'chest-outpatient-ai',
  'human:human': 'chest-outpatient-human',
  'human:ai': 'chest-outpatient-ai-previsit-human',
  'ai:human': 'chest-outpatient-human-previsit-ai',
} as const

export const humanPatientPackage = packagesByMode['human:human']
export const simulatedPatientPackage = packagesByMode['ai:ai']
export const chestCt3dPackage = 'chest-ct-3d-instant'
const allCoronaryPackageIds: readonly string[] = Object.values(packagesByMode)

export function isFaceToFaceCoronaryPackage(packageId: string | undefined): boolean {
  return packageId === packagesByMode['human:human'] || packageId === packagesByMode['ai:human']
}

export function isSimulatedPrevisitCoronaryPackage(packageId: string | undefined): boolean {
  return packageId === packagesByMode['ai:ai'] || packageId === packagesByMode['ai:human']
}

export function coronaryMaterial(source?: { visitDate: string; packageId: string; packageVersion: string; draftId: string }) {
  if (!source || !allCoronaryPackageIds.includes(source.packageId) || source.packageVersion !== coronaryVersion) return undefined
  const draft = coronarySelectionSchema.shape.draftId.parse(source.draftId)
  const golden = coronaryGoldenCases(source.visitDate)[draft]
  if (!golden.outsideMaterial) return undefined
  const { name, gender, birthDate } = golden.authoredCase.patient
  return { ...golden.outsideMaterial, identity: { name, gender, birthDate } }
}

export function coronaryScope(actor: ActorContext, selection?: CoronarySelection) {
  return canonicalJsonHash([actor.workspaceId, actor.epoch, actor.actorId, selection?.draftId, selection?.runId]).slice(0, 32)
}

export function coronaryPack(scope: string, date: string, selection?: CoronarySelection) {
  const draftId = selection?.draftId ?? coronarySelectionSchema.shape.draftId.options[0]!
  const participation = selection?.participation ?? 'human'
  const previsitMode = selection?.previsitMode ?? participation
  const instantCt = isChestCt3dGoldenCase(draftId)
  const packageId = instantCt ? chestCt3dPackage : packagesByMode[`${previsitMode}:${participation}`]
  const definition = coronaryGoldenCases(date)[draftId].authoredCase
  return compileAuthoredCasePack({
    id: packageId,
    version: coronaryVersion,
    name: instantCt ? '胸部影像门诊演示' : '心血管内科门诊评估',
    nameEn: instantCt ? 'Chest CT 3D outpatient demo' : 'Cardiology outpatient assessment',
    cases: [{
      ...definition,
      id: draftId,
      patient: { ...definition.patient, id: `${draftId}-${scope}` },
    }],
  })
}

export function coronaryJourney(
  catalog: HospitalCatalogRepository | undefined,
) {
  function registered({ workspaceId, epoch }: ActorContext) {
    return catalog?.findActiveOutpatientCatalogItem(workspaceId, epoch, visitTypeId, 'visit-type')?.code === clinic
  }

  function install(actor: ActorContext): CommandEffect[] {
    const { workspaceId, epoch } = actor
    const effects: CommandEffect[] = []
    if (catalog && !catalog.findOutpatientCatalogItemById(workspaceId, epoch, 'department-cardiology')) {
      catalog.seedEpochOutpatientCatalog(workspaceId, epoch, [
        ['department-cardiology', 'department', 'CARD', '心血管内科', 'Cardiology', 0, '{"registrationAvailable":true}'],
      ])
      effects.push({ kind: 'created', reference: 'OutpatientCatalogItem/department-cardiology', versionId: '1' })
    }
    if (registered(actor)) return effects
    const standard = catalog?.findActiveOutpatientCatalogItem(workspaceId, epoch, 'visit-general', 'visit-type')
    if (!catalog || !standard || catalog.findOutpatientCatalogItemById(workspaceId, epoch, visitTypeId)) {
      throw new AuthoredCasePackError('GOLDEN_CASE_CATALOG_CONFLICT', '请核对普通号和冠心病专病号配置', 409)
    }
    catalog.seedEpochOutpatientCatalog(workspaceId, epoch, [
      [visitTypeId, 'visit-type', clinic, '冠心病专病门诊', 'Coronary disease clinic', standard.price_fen, '{}'],
    ])
    effects.push({ kind: 'created', reference: 'OutpatientCatalogItem/' + visitTypeId, versionId: '1' })
    return effects
  }

  return {
    prepare: install,
    preferredRegistration(actor: ActorContext) {
      return registered(actor) ? { packageIds: [...allCoronaryPackageIds], visitTypeId } : undefined
    },
    replay(from: ActorContext, to: ActorContext) {
      if (registered(from)) install(to)
    },
  }
}
