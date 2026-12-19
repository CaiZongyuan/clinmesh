import { z } from 'zod'

// 严格输出用必填的可空字段表达缺省。旧工具仍可省略字段，检验业务层继续用 undefined。
export function optionalModelField<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined)
}

export function strictOutputSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, {
    io: 'input',
    override({ jsonSchema: node }) {
      delete node.default
      // 结构化输出不支持 URI 格式，解码时仍由 Zod 验证。
      if (node.format === 'uri') delete node.format
      if (node.properties) {
        node.additionalProperties = false
        node.required = Object.keys(node.properties)
      }
    },
  })
}
