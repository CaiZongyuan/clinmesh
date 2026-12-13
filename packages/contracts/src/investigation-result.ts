import { z } from 'zod'

export const investigationCodeableValueSchema = z.object({
  code: z.string().min(1).max(256),
  display: z.string().min(1).max(1_000),
  system: z.string().url(),
}).strict()

export const investigationResultContentSchema = z.object({
  conclusion: z.string().trim().min(1).max(1_000),
  results: z.array(z.object({
    code: z.string().min(1).max(256),
    critical: z.boolean().optional(),
    display: z.string().min(1).max(1_000),
    interpretation: z.enum(['normal', 'abnormal', 'high', 'low']),
    referenceRange: z.object({
      high: z.number().finite().optional(),
      low: z.number().finite().optional(),
      text: z.string().min(1).max(500),
    }).strict(),
    source: z.enum([
      'adult-reference-baseline',
      'case-truth-exact',
      'investigation-agent',
    ]).optional(),
    unit: z.object({
      code: z.string().min(1).max(128),
      display: z.string().min(1).max(128),
      system: z.literal('http://unitsofmeasure.org'),
    }).strict().optional(),
    value: z.union([
      z.boolean(),
      z.number().finite(),
      z.string().min(1).max(1_000),
      investigationCodeableValueSchema,
    ]),
  }).strict()).min(1).max(128),
}).strict().superRefine((content, context) => {
  const codes = new Set<string>()
  content.results.forEach((result, index) => {
    if (codes.has(result.code)) {
      context.addIssue({
        code: 'custom',
        message: 'Investigation result codes must be unique',
        path: ['results', index, 'code'],
      })
    }
    codes.add(result.code)
    if (result.critical !== undefined && typeof result.value !== 'number') {
      context.addIssue({
        code: 'custom',
        message: 'Only a quantitative Investigation result can declare a critical flag',
        path: ['results', index, 'critical'],
      })
    }
    if (
      typeof result.value === 'number'
      && result.referenceRange.low === undefined
      && result.referenceRange.high === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'A quantitative Investigation result requires a numeric reference boundary',
        path: ['results', index, 'referenceRange'],
      })
    }
    if (
      result.referenceRange.low !== undefined
      && result.referenceRange.high !== undefined
      && result.referenceRange.low > result.referenceRange.high
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Investigation reference range low must not exceed high',
        path: ['results', index, 'referenceRange'],
      })
    }
  })
})
