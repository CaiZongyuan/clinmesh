import { z } from 'zod'
import { visitFactVocabulary, visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'

const change = z.strictObject({
  ...visitFactWriteSchema.shape.changes.element.shape,
  subject: visitFactWriteSchema.shape.changes.element.shape.subject.optional(),
  quote: z.string().trim().min(1).max(4000),
}).omit({ sources: true })

// 诊中实时增量抽取严格要求 subject 必填且保留完整跨字段约束；预问诊兼容入口仍沿用上方 change。
const strictChange = z.strictObject({
  ...visitFactWriteSchema.shape.changes.element.shape,
  quote: z.string().trim().min(1).max(4000),
}).omit({ sources: true })

function inVocabulary(concept: string): concept is keyof typeof visitFactVocabulary.shape {
  return Object.hasOwn(visitFactVocabulary.shape, concept)
}

function validAdditional(primary?: string, items?: string[]): boolean {
  return !items || (primary !== undefined && new Set([primary, ...items]).size === items.length + 1)
}

const qualifierCodes = {
  trigger: '诱因编码。日常出行或生活用力统一用 exertion，无论强度。明确体育运动后才用 exercise，情绪用 emotion。',
  additionalTriggers: '同一事实除主诱因 trigger 外的其他诱因，逐项沿用其编码，无对应编码才填原话。',
  additionalCharacters: '同一事实除主要性质 character 外的其他性质，逐项沿用其编码，无对应编码才填原话。',
  relief: '缓解方式编码。停止活动或休息后缓解统一用 rest。',
  character: '性质编码。既往发作也必须保留已描述的性质。发紧或闷用 tightness，压迫感用 pressure，疼痛用 pain。',
  context: '情境编码。坐位用 sitting。',
  timing: '时段编码。晨起用 morning。',
  location: '部位编码。左肩用 left-shoulder，右下腹用 right-lower-abdomen。',
  source: '信息来源编码。体检用 checkup。',
  current: '目前是否仍有该行为。已戒除时填 false，行为史 status 仍为 present。',
  adherence: '服用情况编码。按时用 regular，不规律用 irregular。',
  example: '活动情境编码。爬楼用 stairs。',
} satisfies Partial<Record<keyof typeof change.shape.q.shape, string>>

// 严格输出要求每个属性必填。仅将原合同可省略的字段编码为可空，解码时仍保留 time、gap 等有业务含义的 null。
// 共享写入合同中的跨字段 refine 不会自动投影。每个词表概念仅暴露它允许的限定，解码阶段显式补回全部 4 项跨字段校验。
const currentState = '仅当原话明确指向说话当下才记录 .now。一般症状陈述、近期发作或描述发作时的情况都不代表此刻仍在发作。'
const knownChanges = Object.entries(visitFactVocabulary.shape).map(([concept, q]) =>
  strictChange.extend({
    concept: concept.endsWith('.now') ? z.enum([concept]).describe(currentState) : z.enum([concept]),
    conceptName: z.null(), q,
  }))
const customChange = strictChange.extend({ conceptName: strictChange.shape.conceptName.unwrap() })
const wireChanges = z.array(z.union([...knownChanges, customChange])).max(64)
export function factJsonSchema(wireSchema: z.ZodType, guide?: z.ZodType) {
  return z.toJSONSchema(wireSchema, {
    override({ jsonSchema: node, zodSchema }) {
      if (Object.is(zodSchema, guide)) node.maxLength = 16
      // 模型服务不支持 JS 的 Unicode Script 属性。展开 Unicode 17.0 的 Han 字符范围，入库仍走原 Zod。
      if (node.pattern === '\\p{Script=Han}') {
        node.pattern = '[⺀-⺙⺛-⻳⼀-⿕々〇〡-〩〸-〻㐀-䶿一-鿿豈-舘並-龎𖿢-𖿣𖿰-𖿶𠀀-𪛟𪜀-𫠝𫠠-𬺭𬺰-𮯠𮯰-𮹝丽-𪘀𰀀-𱍊𱍐-𳑹]'
      }
      if (!node.properties) return
      for (const [key, property] of Object.entries(node.properties)) {
        if (!node.required?.includes(key) && typeof property !== 'boolean') {
          node.properties[key] = { anyOf: [property, { type: 'null' }] }
        }
      }
      node.required = Object.keys(node.properties)
      if ('factId' in node.properties) {
        const { factId, conceptName, quote } = node.properties
        if (typeof factId === 'object') factId.description = '新增必须为 null，不生成编号。仅修订时从 visitFacts.facts 复制原编号。'
        if (typeof conceptName === 'object') conceptName.description = '已有词表键一律为 null，仅自建键填中文名。'
        if (typeof quote === 'object') quote.description = '从本轮 text 原样复制连续原话，完整保留措辞、数字和标点。多个分句共同支持时复制整段 text，不重写句末标点。'
      }
      if (zodSchema === strictChange.shape.q || zodSchema === change.shape.q || Object.values(visitFactVocabulary.shape).some(q => q === zodSchema)) {
        for (const [key, description] of Object.entries(qualifierCodes)) {
          const field = node.properties[key]
          if (field && typeof field === 'object') field.description = description
        }
      }
    },
  })
}

function omitNulls(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => item !== null || !keys.includes(key)))
}

const decodedChange = z.preprocess(value => omitNulls(value, ['factId', 'conceptName', 'unknownReason']), strictChange.extend({
  q: z.preprocess(value => {
    const q = omitNulls(value, Object.keys(strictChange.shape.q.shape))
    if (!q || typeof q !== 'object' || Array.isArray(q)) return q
    return Object.fromEntries(Object.entries(q).map(([key, item]) => [
      key, omitNulls(item, item && typeof item === 'object' && 'numeric' in item ? ['text'] : ['approx']),
    ]))
  }, strictChange.shape.q),
})).refine(({ status, unknownReason }) => unknownReason === undefined || status === 'unknown', {
  path: ['unknownReason'], message: '仅不详状态可标明未知或拒答原因',
}).refine(({ concept, conceptName }) => inVocabulary(concept) ? conceptName === undefined : conceptName !== undefined, {
  path: ['conceptName'], message: '词表外概念必须提供中文名称，词表内概念统一使用词表名称',
}).refine(({ concept, q }) => !inVocabulary(concept) || visitFactVocabulary.shape[concept].safeParse(q).success, {
  path: ['q'], message: '限定与词表概念不符',
}).refine(({ q }) => validAdditional(q.trigger, q.additionalTriggers) && validAdditional(q.character, q.additionalCharacters), {
  path: ['q'], message: '补充限定须有主项且各项不能重复',
})

export { change, currentState, decodedChange, omitNulls, strictChange, wireChanges }
