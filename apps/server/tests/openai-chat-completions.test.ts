import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultDeploymentPolicy } from '@clinmesh/contracts/runtime-assembly'
import {
  ChatCompletionRequestControlError,
  ChatCompletionsError,
  OpenAIChatCompletionsClient,
  createAbortReason,
  resolveSuppressedReasoningEffort,
} from '../src/infrastructure/ai/openai-chat-completions.ts'
import { DeploymentPolicyError, DeploymentPolicyService } from '../src/kernel/deployment-policy.ts'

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

  it('仅对同模型、同名且内容相同的结构跳过已拒绝的 JSON-schema 请求', async () => {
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
        if (bodies.length > 3) return Response.json({ choices: [{ message: { content: '{"chiefComplaint":"头晕"}' } }] })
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
    for (const input of [
      { ...completionInput, schemaName: 'another_brief' },
      { ...completionInput, jsonSchema: { ...completionInput.jsonSchema, description: '已修订' } },
      { ...completionInput, model: 'another-model' },
    ]) {
      await client.completeJson(input)
      expect(bodies.at(-1)).toMatchObject({ response_format: { json_schema: { name: input.schemaName, schema: input.jsonSchema } } })
    }
    expect(bodies).toHaveLength(6)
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

  it.each([307, 308] as const)(
    'refuses HTTP %i redirects without contacting the redirect target and enforces egress policy on redirect location',
    async (redirectStatus) => {
      let targetRequests = 0
      const targetServer = createServer((_req, res) => {
        targetRequests += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '{"chiefComplaint":"不应泄露"}' } }] }))
      })
      await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', () => resolve()))
      const targetPort = (targetServer.address() as AddressInfo).port
      const targetUrl = `http://127.0.0.1:${targetPort}/v1/chat/completions`

      let redirectLocation = targetUrl
      const gatewayServer = createServer((_req, res) => {
        res.writeHead(redirectStatus, { location: redirectLocation })
        res.end()
      })
      await new Promise<void>(resolve => gatewayServer.listen(0, '127.0.0.1', () => resolve()))
      const gatewayPort = (gatewayServer.address() as AddressInfo).port
      const gatewayBaseUrl = `http://127.0.0.1:${gatewayPort}/v1`

      try {
        // 1. 即使目标地址同为本机回环且未配置策略回调，也必须拒绝 3xx 重定向且目标服务收到零请求。
        const directClient = new OpenAIChatCompletionsClient({
          apiKey: secret,
          baseUrl: gatewayBaseUrl,
        })
        await expect(directClient.completeJson(completionInput)).rejects.toMatchObject({
          code: 'AI_REQUEST_FAILED',
          httpStatus: redirectStatus,
        })
        expect(targetRequests).toBe(0)

        // 2. 注入出口策略回调拦截重定向至未登记外部主机（或被拒主机）时，抛出受控策略错误且目标服务收到零请求。
        const policy = new DeploymentPolicyService({
          worldMode: 'live',
          initialPolicy: {
            ...createDefaultDeploymentPolicy('live'),
            externalLlm: false,
          },
          onPremLlmEndpoints: [gatewayBaseUrl],
        })
        const policyClient = new OpenAIChatCompletionsClient({
          apiKey: secret,
          baseUrl: gatewayBaseUrl,
          assertEndpointAllowed: (url) => {
            if (url !== undefined && url.port === String(targetPort)) {
              throw new DeploymentPolicyError({
                policyKey: 'external-llm',
                worldMode: 'live',
                message: '调用院外大模型已被部署策略关闭，仅允许访问服务端登记的院内推理端点。',
              })
            }
            policy.assertLlmEndpointAllowed({
              baseUrl: url === undefined ? gatewayBaseUrl : url.toString(),
            })
          },
        })
        const rejectedToTarget = await policyClient.completeJson(completionInput).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(rejectedToTarget).toBeInstanceOf(ChatCompletionRequestControlError)
        expect((rejectedToTarget as ChatCompletionRequestControlError).cause).toBeInstanceOf(DeploymentPolicyError)
        expect(targetRequests).toBe(0)

        // 3. 院内网关重定向至公网 LLM 端点时，由真实 DeploymentPolicyService.assertLlmEndpointAllowed 拦截。
        redirectLocation = 'https://api.openai.com/v1/chat/completions'
        const realPolicyClient = new OpenAIChatCompletionsClient({
          apiKey: secret,
          baseUrl: gatewayBaseUrl,
          assertEndpointAllowed: (url) => {
            policy.assertLlmEndpointAllowed({
              baseUrl: url === undefined ? gatewayBaseUrl : url.toString(),
            })
          },
        })
        const rejectedExternal = await realPolicyClient.completeJson(completionInput).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(rejectedExternal).toBeInstanceOf(ChatCompletionRequestControlError)
        expect((rejectedExternal as ChatCompletionRequestControlError).cause).toBeInstanceOf(DeploymentPolicyError)
        expect(((rejectedExternal as ChatCompletionRequestControlError).cause as DeploymentPolicyError).policyKey).toBe('external-llm')
        expect(targetRequests).toBe(0)
      } finally {
        await new Promise<void>(resolve => gatewayServer.close(() => resolve()))
        await new Promise<void>(resolve => targetServer.close(() => resolve()))
      }
    },
  )

  it('feeds structured validate mismatch feedback into system prompt while keeping user payload JSON intact', async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> })
        return Response.json({
          choices: [{
            message: {
              content: bodies.length === 1
                ? JSON.stringify({ chiefComplaint: '' })
                : JSON.stringify({ chiefComplaint: '活动后胸闷' }),
            },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 12, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 0 } },
        })
      },
    })
    let telemetry: unknown
    const result = await client.completeJson({
      ...completionInput,
      maxAttempts: 2,
      validate: value => {
        const obj = value as { chiefComplaint?: string }
        if (!obj.chiefComplaint) {
          return { ok: false, reason: 'chiefComplaint 不能为空', issues: [{ code: 'custom', path: 'chiefComplaint' }] }
        }
        return { ok: true }
      },
      onTelemetry: entry => { telemetry = entry },
    })
    expect(result.content).toBe('{"chiefComplaint":"活动后胸闷"}')
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.messages[0]!.content).toContain('chiefComplaint 不能为空')
    expect(JSON.parse(bodies[1]!.messages.at(-1)!.content)).toEqual(completionInput.userPayload)
    expect(telemetry).toMatchObject({
      attempts: 2,
      inputTokens: 12,
      outputTokens: 8,
      reasoningTokens: 0,
      finishReason: 'stop',
      stopKind: 'succeeded',
    })
  })

  it('uses max_completion_tokens & suppressed reasoning for confirmed models and falls back on HTTP 400', async () => {
    expect(resolveSuppressedReasoningEffort('gpt-5.6-luna')).toBe('minimal')
    expect(resolveSuppressedReasoningEffort('o3-mini')).toBe('low')
    expect(resolveSuppressedReasoningEffort('gemini-2.5-flash')).toBe('none')
    expect(resolveSuppressedReasoningEffort('custom-local-model')).toBeUndefined()

    const bodies: Array<Record<string, unknown>> = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        bodies.push(body)
        if ('max_completion_tokens' in body) return new Response('{}', { status: 400 })
        return Response.json({ choices: [{ message: { content: '{"chiefComplaint":"头晕"}' } }] })
      },
    })
    await expect(client.completeJson({
      ...completionInput,
      model: 'gpt-5.6-luna',
      maxOutputTokens: 512,
      reasoningEffort: 'minimal',
      maxAttempts: 2,
    })).resolves.toMatchObject({ content: '{"chiefComplaint":"头晕"}' })
    expect(bodies[0]).toMatchObject({ max_completion_tokens: 512, reasoning_effort: 'minimal' })
    expect(bodies[1]).toMatchObject({ max_tokens: 512 })
    expect(bodies[1]).not.toHaveProperty('reasoning_effort')

    const genericBodies: Array<Record<string, unknown>> = []
    const genericClient = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        genericBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return Response.json({ choices: [{ message: { content: '{"chiefComplaint":"头晕"}' } }] })
      },
    })
    await genericClient.completeJson({
      ...completionInput,
      model: 'custom-local-model',
      maxOutputTokens: 256,
      reasoningEffort: 'none',
    })
    expect(genericBodies[0]).toMatchObject({ max_tokens: 256, temperature: 0 })
    expect(genericBodies[0]).not.toHaveProperty('reasoning_effort')
  })

  it('distinguishes timeout from explicit supersede/cancel in error and telemetry', async () => {
    const events: string[] = []
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
      }),
      timeoutMs: 1000,
    })

    const timedOut = await client.completeJson({
      ...completionInput,
      timeoutMs: 10,
      onTelemetry: t => events.push(t.stopKind),
    }).catch(err => err)
    expect(timedOut).toMatchObject({ code: 'AI_TIMEOUT', cancelled: false, abortReason: 'timeout' })

    const controller = new AbortController()
    const promise = client.completeJson({
      ...completionInput,
      signal: controller.signal,
      onTelemetry: t => events.push(t.stopKind),
    }).catch(err => err)
    setTimeout(() => controller.abort(createAbortReason('superseded')), 10)
    const superseded = await promise
    expect(superseded).toMatchObject({ code: 'AI_TIMEOUT', cancelled: true, abortReason: 'superseded' })
    expect(events).toEqual(['timeout', 'superseded'])
  })

  it('counts sequential budget-param HTTP 400 and json_schema HTTP 400 without firing onSchemaRejected twice or looping past maxAttempts', async () => {
    let fetchCalls = 0
    let schemaRejectedCalls = 0
    const client = new OpenAIChatCompletionsClient({
      apiKey: secret,
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (_url, init) => {
        fetchCalls += 1
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        if (body.reasoning_effort !== undefined || body.max_completion_tokens !== undefined) {
          return new Response(JSON.stringify({ error: { message: 'unsupported optional param' } }), { status: 400 })
        }
        if (body.response_format !== undefined) {
          return new Response(JSON.stringify({ error: { message: 'unsupported json_schema' } }), { status: 400 })
        }
        return Response.json({
          choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'patient_brief', arguments: '{"chiefComplaint":"头晕"}' } }] } }],
        })
      },
      timeoutMs: 1000,
    })

    const res = await client.completeJson({
      ...completionInput,
      model: 'gpt-5.6-luna',
      maxAttempts: 1,
      maxOutputTokens: 256,
      reasoningEffort: 'none',
      onSchemaRejected: () => { schemaRejectedCalls += 1 },
    })
    expect(JSON.parse(res.content)).toEqual({ chiefComplaint: '头晕' })
    expect(schemaRejectedCalls).toBe(1)
    expect(fetchCalls).toBe(3)
  })
})
