import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import type { HospitalCatalogRepository } from '../../hospital-catalog/index.ts'
import { compiledDsapExtraGoldenCasePack } from '../domain/dsap-golden-case-pack.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'

const clinic = 'CLINIC-CARD-CAD'
const visitTypeId = 'visit-specialist-cad'

export function coronaryGoldenCase() {
  const entry = compiledDsapExtraGoldenCasePack.cases.find(item => item.definition.id === 'fh-premature-cad-clue-v1')
  if (!entry) throw new AuthoredCasePackError('GOLDEN_CASE_UNAVAILABLE', '冠心病门诊案例未安装', 409)
  return entry
}

export function coronaryJourney(
  catalog: HospitalCatalogRepository | undefined,
) {
  function registered({ workspaceId, epoch }: ActorContext) {
    return catalog?.findActiveOutpatientCatalogItem(workspaceId, epoch, visitTypeId, 'visit-type')?.code === clinic
  }

  function install(actor: ActorContext): CommandEffect[] {
    if (registered(actor)) return []
    const { workspaceId, epoch } = actor
    const standard = catalog?.findActiveOutpatientCatalogItem(workspaceId, epoch, 'visit-general', 'visit-type')
    if (!catalog || !standard || catalog.findOutpatientCatalogItemById(workspaceId, epoch, visitTypeId)) {
      throw new AuthoredCasePackError('GOLDEN_CASE_CATALOG_CONFLICT', '请核对普通号和冠心病专病号配置', 409)
    }
    catalog.seedEpochOutpatientCatalog(workspaceId, epoch, [
      [visitTypeId, 'visit-type', clinic, '冠心病专病门诊', 'Coronary disease clinic', standard.price_fen, '{}'],
    ])
    return [{ kind: 'created', reference: 'OutpatientCatalogItem/' + visitTypeId, versionId: '1' }]
  }

  return {
    prepare: install,
    preferredRegistration(actor: ActorContext) {
      return registered(actor) ? { sourceHash: coronaryGoldenCase().source.hash, visitTypeId } : undefined
    },
    replay(from: ActorContext, to: ActorContext) {
      if (registered(from)) install(to)
    },
  }
}
