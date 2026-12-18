import { describe, expect, it, vi } from 'vitest'
import {
  ChatCompletionsError,
  OpenAIChatCompletionsClient,
} from '../src/infrastructure/ai/openai-chat-completions.ts'

const secret = 'test-secret-that-must-not-escape'
const completionInput = {
  jsonSchema: {
    additionalProperties: false,
    properties: { chiefComplaint: { type: 'string' } },
    required: ['chiefComplaint'],
    type: 'object',
  },
  model: 'fake-brief-model',
  schemaName: 'patient_brief',
  systemPrompt: 'Return one synthetic Patient Brief.',
  userPayload: { patient: { age: 50 } },
}

describe('OpenAI-compatible Chat Completions client', () => {
  it('按需读取结构化增量并保留模型用量，忽略推理内容，拒绝截断的响应', async () => {
    const text = '{"chiefComplaint":"耳鸣"}'
    const onTextDelta = vi.fn()
    let truncate = false
    let finish = 'stop'
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret, baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } })
        const events = [
          { choices: [{ index: 0, delta: { reasoning_content: '内部思考' } }] },
          { choices: [{ index: 0, delta: { content: text.slice(0, -2) } }] },
          { choices: [{ index: 0, delta: { content: text.slice(-2) } }] },
          ...truncate ? [] : [
            { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
            { choices: [], usage: { prompt_tokens: 10, completion_tokens: 12 } },
          ],
        ]
        const stream = events.map(event => `data: ${JSON.stringify({ model: 'actual', ...event })}\n\n`).join('')
        return new Response(stream + (truncate ? '' : 'data: [DONE]\n\n'), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const validate = vi.fn(() => true)
    const result = await client.completeJson({ ...completionInput, onTextDelta, validate })
    expect(validate).toHaveBeenCalledWith({ chiefComplaint: '耳鸣' })
    expect(result).toEqual({ model: 'actual', content: text })
    expect(onTextDelta.mock.calls).toEqual([[text.slice(0, -2)], [text.slice(-2)]])
    const settle = vi.fn()
    const onRequestComplete = vi.fn()
    finish = 'length'
    await expect(client.completeJson({
      ...completionInput, onTextDelta, validate, onRequestComplete,
      usageRecorder: { begin: () => 'attempt', checkpoint: vi.fn(), settle },
      usageContext: { workspaceId: 'w', epoch: 'e', taskId: 't', stage: 'previsit', trigger: 'manual', sources: [] },
    })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    expect(settle).toHaveBeenCalledWith('attempt', expect.objectContaining({
      status: 'failed', usage: expect.objectContaining({ inputTokens: 10, outputTokens: 12 }),
    }))
    expect(onRequestComplete).toHaveBeenCalledOnce()
    expect(validate).toHaveBeenCalledOnce()
    truncate = true
    await expect(client.completeJson({ ...completionInput, onTextDelta })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
  })

  it('网关仅拒绝流式参数时在原预算内使用同一结构的普通 JSON 请求', async () => {
    const bodies: unknown[] = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret, baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        if (bodies.length === 1) return Response.json({ error: { param: 'stream_options' } }, { status: 400 })
        return Response.json({ choices: [{ message: { content: '{}' } }] })
      },
    })
    const onTextDelta = vi.fn()
    await expect(client.completeJson({ ...completionInput, onTextDelta, maxAttempts: 2 })).resolves.toMatchObject({ content: '{}' })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toMatchObject({ response_format: { type: 'json_schema' } })
    expect(bodies[1]).not.toHaveProperty('stream')
    expect(onTextDelta).toHaveBeenCalledWith(null)
  })

  it('counts the schema and prompt in a task input limit before sending a request', async () => {
    const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: '{}' } }] }))
    const client = new OpenAIChatCompletionsClient({ apiKey: secret, baseUrl: 'https://openrouter.example/api/v1', fetch })
    await expect(client.completeJson({ ...completionInput, maxInputBytes: 200,
      jsonSchema: { description: '合'.repeat(100) } })).rejects.toMatchObject({ code: 'AI_REQUEST_TOO_LARGE' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rechecks the serialized task budget before a larger format fallback', async () => {
    const bodies: string[] = []
    const client = new OpenAIChatCompletionsClient({ apiKey: secret, baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        bodies.push(String(init?.body))
        return Response.json({ choices: [{ message: { content: '{invalid' } }] })
      },
    })
    const bytes = Buffer.byteLength(JSON.stringify({
      messages: [{ role: 'system', content: completionInput.systemPrompt }, { role: 'user', content: JSON.stringify(completionInput.userPayload) }],
      model: completionInput.model, temperature: 0, response_format: { type: 'json_schema',
        json_schema: { name: completionInput.schemaName, schema: completionInput.jsonSchema, strict: true } },
    }))
    await expect(client.completeJson({ ...completionInput, maxInputBytes: bytes })).rejects.toMatchObject({ code: 'AI_REQUEST_TOO_LARGE' })
    expect(bodies).toHaveLength(1)
    expect(Buffer.byteLength(bodies[0]!)).toBe(bytes)
  })

  it('limits realtime structured output to the initial request and one format repair', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    const client = new OpenAIChatCompletionsClient({ apiKey: secret, baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        signals.push(init?.signal)
        return Response.json({ choices: [{ message: { content: '{"unexpected":true}' } }] })
      },
    })
    await expect(client.completeJson({ ...completionInput, maxAttempts: 2,
      validate: value => typeof value === 'object' && value !== null && 'chiefComplaint' in value,
    })).rejects.toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    expect(signals).toHaveLength(2)
    expect(signals[0]).toBe(signals[1])
  })
  it('uses one fixed JSON-schema request and returns bounded message content', async () => {
    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1/',
      fetch: async (input, init) => {
        requestUrl = String(input)
        requestInit = init
        return Response.json({
          choices: [{ message: { content: '{"chiefComplaint":"头晕"}', role: 'assistant' } }],
          model: 'resolved-brief-model',
        })
      },
    })

    await expect(client.completeJson(completionInput)).resolves.toEqual({
      content: '{"chiefComplaint":"头晕"}',
      model: 'resolved-brief-model',
    })
    expect(requestUrl).toBe('https://openrouter.example/api/v1/chat/completions')
    expect(new Headers(requestInit?.headers).get('authorization')).toBe(`Bearer ${secret}`)
    expect(JSON.parse(String(requestInit?.body))).toMatchObject({
      model: 'fake-brief-model',
      response_format: {
        json_schema: { name: 'patient_brief', strict: true },
        type: 'json_schema',
      },
      temperature: 0,
    })
  })

  it('normalizes one JSON code block returned by the primary schema request', async () => {
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async () => Response.json({
        choices: [{ message: { content: '```json\n{"chiefComplaint":"头晕"}\n```' } }],
      }),
    })

    await expect(client.completeJson(completionInput)).resolves.toMatchObject({
      content: '{"chiefComplaint":"头晕"}',
    })
  })

  it('uses the required schema tool when the primary response is not JSON', async () => {
    const bodies: unknown[] = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        if (bodies.length === 1) {
          return Response.json({ choices: [{ message: { content: 'I will explain the result.' } }] })
        }
        return Response.json({
          choices: [{
            message: {
              content: null,
              tool_calls: [{
                function: {
                  arguments: '{"chiefComplaint":"头晕"}',
                  name: 'patient_brief',
                },
                type: 'function',
              }],
            },
          }],
        })
      },
    })

    await expect(client.completeJson(completionInput)).resolves.toMatchObject({
      content: '{"chiefComplaint":"头晕"}',
    })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toHaveProperty('tool_choice')
  })

  it('prefers valid required-tool arguments over non-JSON message content', async () => {
    const bodies: unknown[] = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        if (bodies.length === 1) return new Response('{}', { status: 400 })
        return Response.json({
          choices: [{
            message: {
              content: ' ',
              role: 'assistant',
              tool_calls: [{
                function: {
                  arguments: '{"chiefComplaint":"头晕"}',
                  name: 'patient_brief',
                },
                id: 'synthetic-tool-call',
                type: 'function',
              }],
            },
          }],
          model: 'resolved-tool-model',
        })
      },
    })

    await expect(client.completeJson(completionInput)).resolves.toEqual({
      content: '{"chiefComplaint":"头晕"}',
      model: 'resolved-tool-model',
    })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toMatchObject({
      model: 'fake-brief-model',
      tool_choice: { function: { name: 'patient_brief' }, type: 'function' },
      tools: [{
        function: {
          name: 'patient_brief',
          parameters: completionInput.jsonSchema,
        },
        type: 'function',
      }],
    })
    expect(bodies[1]).not.toHaveProperty('response_format')
  })

  it('falls through to the prompt strategy when the required tool returns schema-invalid JSON', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (bodies.length === 1) return new Response('{}', { status: 400 })
        if (bodies.length === 2) {
          return Response.json({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  function: {
                    arguments: '{"chiefComplaint":""}',
                    name: 'patient_brief',
                  },
                  type: 'function',
                }],
              },
            }],
          })
        }
        return Response.json({
          choices: [{ message: { content: '```json\n{"chiefComplaint":"头晕"}\n```' } }],
          model: 'resolved-prompt-model',
        })
      },
    })

    await expect(client.completeJson({
      ...completionInput,
      validate: value => (value as { chiefComplaint?: unknown }).chiefComplaint !== '',
    })).resolves.toEqual({
      content: '{"chiefComplaint":"头晕"}',
      model: 'resolved-prompt-model',
    })
    expect(bodies).toHaveLength(3)
    expect(bodies[2]).not.toHaveProperty('response_format')
    expect(bodies[2]).not.toHaveProperty('tools')
  })

  it('rejects with AI_RESPONSE_INVALID when every strategy returns schema-invalid JSON', async () => {
    let requests = 0
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        void JSON.parse(String(init?.body))
        requests += 1
        if (requests === 1) return new Response('{}', { status: 400 })
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                function: { arguments: '{"chiefComplaint":""}', name: 'patient_brief' },
                type: 'function',
              }],
            },
          }],
        })
      },
    })

    const error = await client.completeJson({
      ...completionInput,
      validate: value => (value as { chiefComplaint?: unknown }).chiefComplaint !== '',
    }).then(() => undefined, (value: unknown) => value)

    expect(error).toBeInstanceOf(ChatCompletionsError)
    expect(error).toMatchObject({ code: 'AI_RESPONSE_INVALID' })
    expect(requests).toBe(3)
  })

  it('skips the JSON-schema request for a model that previously rejected it', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const toolCallResponse = () => Response.json({
      choices: [{
        message: {
          content: null,
          tool_calls: [{
            function: { arguments: '{"chiefComplaint":"头晕"}', name: 'patient_brief' },
            type: 'function',
          }],
        },
      }],
    })
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (bodies.length === 1) return new Response('{}', { status: 400 })
        return toolCallResponse()
      },
    })

    await expect(client.completeJson(completionInput)).resolves.toMatchObject({
      content: '{"chiefComplaint":"头晕"}',
    })
    expect(bodies).toHaveLength(2)

    await expect(client.completeJson(completionInput)).resolves.toMatchObject({
      content: '{"chiefComplaint":"头晕"}',
    })
    expect(bodies).toHaveLength(3)
    expect(bodies[2]).toHaveProperty('tool_choice')
    expect(bodies[2]).not.toHaveProperty('response_format')
  })

  it('reports the path that produced the structured result and why earlier paths were rejected', async () => {
    const warnings: string[] = []
    const infos: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((value: unknown) => {
      warnings.push(String(value))
    })
    const infoSpy = vi.spyOn(console, 'info').mockImplementation((value: unknown) => {
      infos.push(String(value))
    })
    try {
      const bodies: Array<Record<string, unknown>> = []
      const client = new OpenAIChatCompletionsClient({
        apiKey: secret,
        baseUrl: 'https://openrouter.example/api/v1',
        fetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          if (bodies.length === 1) return new Response('{}', { status: 400 })
          if (bodies.length === 2) {
            return Response.json({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [{
                    function: { arguments: '{"chiefComplaint":""}', name: 'patient_brief' },
                    type: 'function',
                  }],
                },
              }],
            })
          }
          return Response.json({
            choices: [{ message: { content: '```json\n{"chiefComplaint":"头晕"}\n```' } }],
          })
        },
      })

      await expect(client.completeJson({
        ...completionInput,
        validate: value => (value as { chiefComplaint?: unknown }).chiefComplaint !== '',
      })).resolves.toMatchObject({ content: '{"chiefComplaint":"头晕"}' })

      expect(warnings.some(value => value.includes('JSON-schema') && value.includes('400'))).toBe(true)
      expect(warnings.some(value => value.includes('required tool') && value.includes('schema validation'))).toBe(true)
      expect(infos.some(value => value.includes('prompt request'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
      infoSpy.mockRestore()
    }
  })

  it.each([null, ''])('uses prompt-constrained JSON when the required tool returns no usable arguments (%s)', async argumentsValue => {
    const bodies: Array<Record<string, unknown>> = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (bodies.length === 1) return new Response('{}', { status: 400 })
        if (bodies.length === 2) {
          return Response.json({
            choices: [{ message: {
              content: null,
              ...(argumentsValue === null ? {} : {
                tool_calls: [{
                  function: { arguments: argumentsValue, name: 'patient_brief' },
                  type: 'function',
                }],
              }),
            } }],
          })
        }
        return Response.json({
          choices: [{ message: { content: '```json\n{"chiefComplaint":"头晕"}\n```' } }],
          model: 'resolved-prompt-model',
        })
      },
    })

    await expect(client.completeJson(completionInput)).resolves.toEqual({
      content: '{"chiefComplaint":"头晕"}',
      model: 'resolved-prompt-model',
    })
    expect(bodies).toHaveLength(3)
    expect(bodies[2]).not.toHaveProperty('response_format')
    expect(bodies[2]).not.toHaveProperty('tools')
    expect(JSON.stringify(bodies[2]?.messages)).toContain('additionalProperties')
  })

  it.each([
    {
      code: 'AI_REQUEST_FAILED',
      fetch: async () => new Response('provider body with secret-like text', { status: 429 }),
      options: {},
    },
    {
      code: 'AI_RESPONSE_INVALID',
      fetch: async () => new Response('{not-json', { status: 200 }),
      options: {},
    },
    {
      code: 'AI_RESPONSE_TOO_LARGE',
      fetch: async () => Response.json({ choices: [{ message: { content: 'x'.repeat(1_000) } }] }),
      options: { maxResponseBytes: 100 },
    },
  ])('returns $code without exposing credentials', async ({ code, fetch, options }) => {
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch,
      ...options,
    })
    const error = await client.completeJson(completionInput).catch(value => value)

    expect(error).toBeInstanceOf(ChatCompletionsError)
    expect(error).toMatchObject({ code })
    expect(JSON.stringify(error)).not.toContain(secret)
    expect(String(error)).not.toContain(secret)
  })

  it('classifies an aborted request as a timeout', async () => {
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
      timeoutMs: 5,
    })

    await expect(client.completeJson(completionInput)).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
    })
  })
})
