import { previsitSwatchToneSchema, previsitWidgetSchema, type PrevisitWidget } from '@clinmesh/contracts/patient-channel'
import { PREVISIT_DURATIONS, PREVISIT_SEVERITY_LEVELS } from '@clinmesh/contracts/previsit-visual-catalog'
import { z } from 'zod'
import { previsitFactFieldSchema, type Interpretation } from './previsit-intent.ts'
import { allergyHistoryWidget, dizzinessChoice, presetChoice, presets } from './previsit-question-tools.ts'

// The provider sees only the inputs specific to this tool. Bounds stay on the server.
function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  build: (input: z.output<S>) => PrevisitWidget | undefined,
) {
  const parameters = z.toJSONSchema(schema, {
    target: 'draft-7',
    override({ jsonSchema }) {
      delete jsonSchema.minLength
      delete jsonSchema.maxLength
      delete jsonSchema.minItems
      delete jsonSchema.maxItems
    },
  })
  delete parameters.$schema
  return {
    definition: { name, description, parameters },
    execute(args: unknown) {
      const input = schema.safeParse(args)
      return input.success ? previsitWidgetSchema.safeParse(build(input.data)).data : undefined
    },
  }
}

const empty = z.strictObject({})
const title = z.string().trim().min(1).max(40)
const field = previsitFactFieldSchema.optional()
const choice = z.strictObject({ title, options: z.array(title).min(2).max(6), field })
const color = z.strictObject({
  title,
  options: z.array(z.strictObject({ title, swatch: previsitSwatchToneSchema })).min(2).max(6),
})

function display(text: string) {
  return text.replace(/<=/gu, '≤').replace(/>=/gu, '≥').replace(/<(?=\s*\d)/gu, '＜').replace(/>(?=\s*\d)/gu, '＞')
}

function distinct(labels: string[]) {
  const keys = labels.map(text => display(text).normalize('NFKC').replace(/[\s，,。！？!?.、·/／()（）【】[\]「」“”"'-]+/gu, '').toLowerCase())
  return keys.every(Boolean) && new Set(keys).size === labels.length
}

function customChoice(name: string, description: string, multi: boolean) {
  return tool(name, description, choice, input => {
    if (!distinct(input.options)) return undefined
    return {
      id: name, kind: 'choice_cards', title: display(input.title), multi, layout: multi ? 'cards' : 'capsules',
      options: input.options.map((label, index) => ({ id: name + '_' + index, title: display(label) })),
    }
  })
}

const tools = [
  ...presets.filter(name => name !== 'ask_yes_no').map(name =>
    tool(name, presetChoice(name)!.title, empty, () => presetChoice(name))),
  tool('ask_yes_no', '单一是非问题，title 写核对主题，field 可选填对应事实字段。复合症状请用具体选项。', z.strictObject({ title, field }),
    input => presetChoice('ask_yes_no', display(input.title))),
  tool('ask_dizziness', '区分头晕、天旋地转、两者都有、都没有或不确定', empty, dizzinessChoice),
  tool('ask_allergy', '核对药物或食物过敏史', empty, allergyHistoryWidget),
  tool('ask_chronic', '核对既往慢性病史，具体病名可另行补充', empty, () => ({
    id: 'tail_chronic', kind: 'choice_cards', title: '既往慢病史', layout: 'capsules', multi: false,
    options: [
      { id: 'ch_none', title: '无常见慢病', chronicStatus: 'none' },
      { id: 'ch_yes', title: '有慢性病', chronicStatus: 'reported', chronicItems: ['具体病名待核实'] },
      { id: 'ch_unsure', title: '不确定', chronicStatus: 'unanswered', findingLabel: '既往病史', findingValue: '不确定' },
    ],
  })),
  tool('ask_medication', '核对本次来院前是否用过药，具体药名可另行补充', empty, () => ({
    id: 'tail_pre_med', kind: 'choice_cards', title: '诊前用药', layout: 'capsules', multi: false,
    options: [
      { id: 'pm_none', title: '未自行用药', preVisitMedication: '未自行用药' },
      { id: 'pm_yes', title: '已用药', preVisitMedication: '已用药，药名待核实' },
      { id: 'pm_unsure', title: '不确定', findingLabel: '诊前用药', findingValue: '不确定' },
    ],
  })),
  customChoice('ask_choice', '单选。title 写问题主题，options 写 2 至 6 个不同的简短回答。', false),
  customChoice('ask_multi_choice', '多选。title 写问题主题，options 写 2 至 6 个可同时成立的回答。', true),
  tool('ask_body_location', '选择不适部位。front 正面，back 背面，abdomen 腹部。',
    z.strictObject({ region: z.enum(['front', 'back', 'abdomen']) }), ({ region }) => ({
      id: 'ask_body_location', kind: 'body_atlas', title: '不适部位', defaultView: region,
    })),
  tool('ask_timeline', '核对从发病至今的病程范围，单次时长用 ask_duration。', empty, () => ({
    id: 'ask_timeline', kind: 'timeline_pills', title: '从发病到现在有多久了？',
    durationOptions: [...PREVISIT_DURATIONS], timingOptions: [],
  })),
  tool('ask_severity', '自评疼痛 pain、不适程度 symptom，或填写实测体温 temperature。',
    z.strictObject({ scale: z.enum(['pain', 'symptom', 'temperature']) }), ({ scale }) => {
      const temperature = scale === 'temperature'
      return {
        id: 'ask_severity', kind: 'scale_slider', scaleType: scale,
        title: temperature ? '实测体温' : scale === 'pain' ? '疼痛程度' : '不适程度',
        min: temperature ? 35 : 0, max: temperature ? 42 : 10, step: temperature ? 0.5 : 1,
        defaultValue: temperature ? 37 : 5, unit: temperature ? '℃' : '分',
        ticks: temperature ? [35, 37, 39, 42].map(value => ({ value, label: value + '℃' }))
          : PREVISIT_SEVERITY_LEVELS.map(({ max, label }) => ({ value: max, label })),
      }
    }),
  tool('ask_color', '选择外观颜色，提供 2 至 6 项中文描述及对应颜色。', color, input => {
    if (!distinct(input.options.map(item => item.title))) return undefined
    return {
      id: 'ask_color', kind: 'swatch_select', title: display(input.title), multi: false,
      options: input.options.map((item, index) => ({ id: 'color_' + index, title: display(item.title), swatch: item.swatch })),
    }
  }),
]

export const widgetDefinitions: { name: string; description: string; parameters: object }[] = tools.map(tool => tool.definition)

export function executeWidgetTool(name: string, args: unknown): PrevisitWidget | undefined {
  return tools.find(tool => tool.definition.name === name)?.execute(args)
}

export function widgetTargetField(args: unknown): Interpretation['nextField'] | undefined {
  if (!args || typeof args !== 'object' || !('field' in args)) return undefined
  const parsed = previsitFactFieldSchema.safeParse(args.field)
  return parsed.success && parsed.data ? parsed.data : undefined
}
