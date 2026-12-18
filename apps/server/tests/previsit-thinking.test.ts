import { expect, it } from 'vitest'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'

it('仅给预问诊 GLM 请求和对应格式重试关闭思考', async () => {
  const bodies: Record<string, unknown>[] = []
  const client = new OpenAIChatCompletionsClient({
    apiKey: 'synthetic',
    baseUrl: 'https://example.invalid/v1',
    fetch: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ choices: [{ message: { content: bodies.length === 1 ? 'invalid' : '{}' } }] })
    },
  })
  const input = {
    model: 'zhipu/glm-5.3-flash',
    schemaName: 'previsit_intake_assist',
    jsonSchema: {},
    systemPrompt: 'Synthetic intake',
    userPayload: {},
    maxAttempts: 2 as const,
    validate: (value: unknown) => typeof value === 'object' && value !== null,
  }
  const usageContext = {
    stage: 'previsit' as const, workspaceId: 'workspace-demo', epoch: 'demo',
    trigger: 'manual' as const, taskId: 'sample', sources: [],
  }
  await client.completeJson({ ...input, usageContext })
  await client.completeJson({ ...input, usageContext, schemaName: 'patient_brief' })
  await client.completeJson({ ...input, usageContext, model: 'other' })
  await client.completeJson(input)
  expect(bodies.map(body => body.thinking)).toEqual([
    { type: 'disabled' }, { type: 'disabled' }, undefined, undefined, undefined,
  ])
})
