import type { PrevisitRegistrationContext } from '@clinmesh/contracts/patient-channel'
import type { DiseasePackDeclarationReadPort } from '../clinical-evidence/ports.ts'
import type { PatientChannelSession } from '../identity/ports.ts'

// 科室和号别均为挂号目录中的精确值。只为缺少目录编码的独立任务提供名称映射。
const departments = new Map([['心血管内科', 'CARD'], ['心内科', 'CARD'], ['全科医学科', 'GM']])
const clinics = new Map([['冠心病专病门诊', 'CLINIC-CARD-CAD']])
const strategies = new Map([
  ['CARD', '胸部不适时注意活动与休息、持续和缓解、伴随不适及其他部位的关系，区分当下与既往。仅有活动诱发不适时将活动作为该不适的 trigger，可结合走路、爬楼等日常活动前后的变化追问活动能力。患者明确描述活动能力受限或较以往下降时，才单独记录 symptom.exercise-intolerance。'],
])

export interface RegistrationKnowledge {
  registration?: PrevisitRegistrationContext | undefined
  departmentCode?: string | undefined
  clinicCode?: string | undefined
  revisit?: boolean
}

export function knowledge(port: DiseasePackDeclarationReadPort, session: PatientChannelSession,
  input: RegistrationKnowledge, collections: readonly string[]) {
  const layers: string[] = []
  const terms: string[] = []
  const departmentCode = input.departmentCode ?? departments.get(input.registration?.department ?? '')
  const clinicCode = input.clinicCode ?? clinics.get(input.registration?.slotLabel ?? '')
  if (!departmentCode) return { layers, terms }
  const strategy = strategies.get(departmentCode)
  if (strategy) layers.push('专科策略：' + strategy)
  const declarations = port.listEnabledDeclarations(session, { kind: 'department', departmentCode })
  const candidates = new Set<string>()
  for (const { manifest, preVisitQuestions } of declarations) {
    const { departmentCodes, specialtyClinicCodes } = manifest.applicability
    if (departmentCodes.length && !departmentCodes.includes(departmentCode)) continue
    const items = preVisitQuestions.filter(item => item.visitKinds.includes(input.revisit ? 'follow-up' : 'first-visit'))
    if (!items.length) continue
    terms.push(manifest.id, manifest.titleZh)
    const anchors = items.flatMap(item => item.triggerAnchors.flatMap(anchor => [...anchor.codePrefixes ?? [], ...anchor.conceptCodes ?? []]))
    for (const code of anchors) candidates.add(code)
    if ((clinicCode && specialtyClinicCodes.includes(clinicCode)) || anchors.some(code => collections.includes(code))) {
      layers.push('专病采集项（仅供按需采集，不逐项追问，不暗示诊断）：' + items.map(item => item.conceptCode).join('、'))
    }
  }
  if (candidates.size) layers.push('按当前有效的对话线索判断相关采集方向，collections 只填相关编码，无关留空。编码仅供内部选择，不向患者展示：' + [...candidates].join('、'))
  return { layers, terms }
}
