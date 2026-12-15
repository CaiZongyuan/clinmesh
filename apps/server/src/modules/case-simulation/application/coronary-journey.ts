import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import { coronarySelectionSchema, coronaryVersion, type CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import { compileAuthoredCasePack } from '../domain/authored-case-pack-compiler.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { exertionalChestSymptoms } from '../domain/dsap-golden-case-pack.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'

const clinic = 'CLINIC-CARD-CAD'
const visitTypeId = 'visit-specialist-cad'

const packages = { ai: 'chest-outpatient-ai', human: 'chest-outpatient-human' }
export const humanPatientPackage = packages.human
export const simulatedPatientPackage = packages.ai
const findings: Record<CoronarySelection['draftId'], string> = {
  'chest-a': '左前降支近段混合斑块，局部管腔中度狭窄。左主干、回旋支及右冠状动脉未见明显狭窄。建议结合症状及功能评估。',
  'chest-b': '左主干、前降支、回旋支及右冠状动脉管腔未见明显狭窄，未见明确斑块。',
}

export function coronaryMaterial(source?: { packageId: string; packageVersion: string; draftId: string }) {
  if (!source || !Object.values(packages).includes(source.packageId) || source.packageVersion !== coronaryVersion) return undefined
  const draft = coronarySelectionSchema.shape.draftId.parse(source.draftId)
  return {
    institution: '青川市第二医院（合成）', date: '2026-08-20',
    title: '冠脉 CTA 文字报告', page: 2, finding: findings[draft],
    stenosis: draft === 'chest-a' ? 'moderate' as const : 'none-significant' as const,
  }
}

export function coronaryPack(actor: ActorContext, selection?: CoronarySelection) {
  const draftId = selection?.draftId ?? coronarySelectionSchema.shape.draftId.options[0]!
  const scope = canonicalJsonHash([actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId, selection]).slice(0, 32)
  const base = exertionalChestSymptoms
  return compileAuthoredCasePack({
    id: packages[selection?.participation ?? 'human'],
    version: coronaryVersion, name: '活动后胸闷', nameEn: 'Exertional chest tightness',
    cases: [{
      ...base, id: draftId, title: '快走及上坡时胸闷三周', titleEn: 'Three weeks of exertional chest tightness',
      patient: { ...base.patient, id: 'chest-' + scope },
      indexConditions: [{ id: 'tightness', system: 'http://hl7.org/fhir/sid/icd-10', code: 'R07.4', display: '胸部不适待查' }],
      persona: { version: 'chest-persona-v1', content: {
        ...base.persona.content,
        knownHistorySummary: base.persona.content.knownHistorySummary + '手头有一份近期外院冠脉 CTA 纸质资料，还没请医生解读。',
      } },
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
      return registered(actor) ? { packageIds: Object.values(packages), visitTypeId } : undefined
    },
    replay(from: ActorContext, to: ActorContext) {
      if (registered(from)) install(to)
    },
  }
}
