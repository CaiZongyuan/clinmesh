import { OPENUI_LIBRARY_VERSION, type OpenUiPatientBodyRegionId } from '@clinmesh/contracts/openui'
import type { Card } from '@clinmesh/contracts/patient-channel'
import { validateClinMeshOpenUiProgram } from '@clinmesh/openui/validator'
import { conversation, type Turn } from '../domain/previsit.ts'

function quoteStr(text: string): string {
  return JSON.stringify(text.replace(/[\r\n]+/g, ' ').trim())
}

function formatOptions(options: ReadonlyArray<{ readonly id: string; readonly label: string }>): string {
  return `[${options.map(item => `{id: ${quoteStr(item.id)}, label: ${quoteStr(item.label)}}`).join(', ')}]`
}

function inferKnownPrimaryRegions(turns: readonly Turn[]): OpenUiPatientBodyRegionId[] {
  const text = conversation(turns).map(entry => entry.answer).join('。')
  const matched: OpenUiPatientBodyRegionId[] = []
  if (/胸骨后|胸口正中|胸前正中/.test(text)) matched.push('chest-center')
  else if (/左胸|心前区|左侧胸/.test(text)) matched.push('chest-left')
  else if (/右胸|右侧胸/.test(text)) matched.push('chest-right')
  else if (/胸口|心口|胸部/.test(text)) matched.push('chest-center')
  if (/上腹|剑突下/.test(text)) matched.push('epigastric')
  return matched
}

export function containsPatientConfirmCard(program: string): boolean {
  return /\bConfirmCard\s*\(/.test(program)
}

/**
 * 为明确的临床预问诊缺口确定性地构建经过校验的 `cm-openui-v2` 交互组件程序。
 * 开放式主诉、具体药名、过敏描述及最终核对页（由宿主统一渲染 ConfirmCard）返回 undefined。
 */
export function buildControlledPrevisitOpenUi(
  card: Pick<Card, 'id' | 'item' | 'question'>,
  turns: readonly Turn[],
): { readonly openuiProgram: string; readonly openuiLibraryVersion: typeof OPENUI_LIBRARY_VERSION } | undefined {
  const prompt = quoteStr(card.question)
  let program: string | undefined

  switch (card.item) {
    case 'now': {
      const options = formatOptions([
        { id: 'now-absent', label: '现在没有不舒服' },
        { id: 'now-present', label: '现在还在不舒服' },
        { id: 'unsure', label: '说不太清' },
      ])
      program = `root = Col([w])\nw = ChoiceCards(${prompt}, ${options}, false)`
      break
    }
    case 'site': {
      program = `root = Col([w])\nw = BodyAtlas(${prompt}, true, [], "确认所选部位", "primary")`
      break
    }
    case 'radiation': {
      const primaryRegions = inferKnownPrimaryRegions(turns)
      const regionsArg = `[${primaryRegions.map(id => quoteStr(id)).join(', ')}]`
      program = `root = Col([w])\nw = BodyAtlas(${prompt}, true, ${regionsArg}, "确认放射部位", "radiation", "没有牵扯到其他位置")`
      break
    }
    case 'associated': {
      const options = formatOptions([
        { id: 'dyspnea', label: '喘不上气 / 气短' },
        { id: 'sweating', label: '出冷汗' },
        { id: 'palpitation', label: '心慌' },
        { id: 'dizziness', label: '头晕' },
        { id: 'nausea', label: '恶心' },
        { id: 'none', label: '以上都没有' },
        { id: 'unsure', label: '记不清' },
      ])
      program = `root = Col([w])\nw = ChoiceCards(${prompt}, ${options}, true, "确认伴随症状")`
      break
    }
    case 'risk-factors':
    case 'riskFactors': {
      const options = formatOptions([
        { id: 'hypertension', label: '高血压' },
        { id: 'diabetes', label: '糖尿病' },
        { id: 'dyslipidemia', label: '血脂偏高' },
        { id: 'smoking', label: '平时吸烟' },
        { id: 'family-cad', label: '亲属早发心脏病' },
        { id: 'none', label: '以上都没有' },
        { id: 'unsure', label: '记不清' },
      ])
      program = `root = Col([w])\nw = ChoiceCards(${prompt}, ${options}, true, "确认相关情况")`
      break
    }
    case 'frequency': {
      const options = formatOptions([
        { id: 'rare', label: '偶尔 1 次' },
        { id: 'weekly-2-3', label: '每周 2～3 次' },
        { id: 'daily', label: '几乎每天都有' },
        { id: 'multi-daily', label: '一天好几次' },
        { id: 'unsure', label: '记不清' },
      ])
      program = `root = Col([w])\nw = TimelinePills(${prompt}, ${options})`
      break
    }
    case 'duration': {
      const options = formatOptions([
        { id: 'seconds', label: '几秒钟' },
        { id: 'min-2-5', label: '2～5 分钟' },
        { id: 'min-5-15', label: '5～15 分钟' },
        { id: 'min-over-15', label: '15 分钟以上' },
        { id: 'continuous', label: '一直持续' },
        { id: 'unsure', label: '记不清' },
      ])
      program = `root = Col([w])\nw = TimelinePills(${prompt}, ${options})`
      break
    }
    case 'onset': {
      const options = formatOptions([
        { id: 'today', label: '今天开始' },
        { id: 'days', label: '2～3 天' },
        { id: 'week', label: '近 1 周' },
        { id: 'weeks', label: '2～4 周' },
        { id: 'months', label: '1 个月以上' },
        { id: 'unsure', label: '记不清' },
      ])
      program = `root = Col([w])\nw = TimelinePills(${prompt}, ${options})`
      break
    }
    case 'severity': {
      program = `root = Col([w])\nw = ScaleSlider(${prompt}, 0, 10, "分", "没有不适", "非常难受")`
      break
    }
    default:
      return undefined
  }

  const validated = validateClinMeshOpenUiProgram(program, {
    mode: 'final',
    libraryVersion: OPENUI_LIBRARY_VERSION,
    profile: 'patient-previsit',
  })
  if (!validated.ok) return undefined
  return {
    openuiProgram: program,
    openuiLibraryVersion: OPENUI_LIBRARY_VERSION,
  }
}
