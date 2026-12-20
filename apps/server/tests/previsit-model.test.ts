import { afterEach, expect, it, vi } from 'vitest'
import { ClinMeshProviderRegistry, type PrevisitStructuredUsageRecorder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { runServerPrevisitStep, type PrevisitModelStep } from '../src/infrastructure/ai/previsit-model.ts'

const config = { apiKey: 'synthetic', baseUrl: 'https://example.invalid/v1', timeoutMs: 1000, maxResponseBytes: 8192 }

function setup() {
  const controller = new AbortController()
  const text: string[] = []
  const step: PrevisitModelStep = {
    context: {
      tools: [{ name: 'ask_onset', description: '询问起病时间', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: '合成输入', timestamp: 1 }],
    },
    signal: controller.signal,
    usageContext: { stage: 'previsit', workspaceId: 'workspace-demo', epoch: 'demo', trigger: 'manual', taskId: 'synthetic-step', sources: [] },
    onText: delta => text.push(delta),
  }
  const usage: PrevisitStructuredUsageRecorder = {
    run: async (_, signal, execute) => execute(signal!),
    begin: vi.fn(() => 'synthetic-attempt'),
    settle: vi.fn(),
  }
  return { step, controller, text, usage }
}

function completion(tool: boolean) {
  const delta = tool
    ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ask_onset', arguments: '{}' } }] }
    : { content: '什么时候开始的？' }
  const body = {
    id: 'synthetic', model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: tool ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
  return new Response('data: ' + JSON.stringify(body) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
}

afterEach(() => vi.unstubAllGlobals())

it('服务端模型携带原生工具声明和执行结果，每个请求单独计量', async () => {
  const { step, text, usage } = setup()
  const requests: unknown[] = []
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(url, init).json())
    return completion(requests.length === 1)
  })
  const first = await runServerPrevisitStep(config, 'test', step, usage)
  expect(first.stopReason).toBe('toolUse')
  expect(first.content).toMatchObject([{ type: 'toolCall', id: 'call_1', name: 'ask_onset', arguments: {} }])
  expect(text).toEqual([])
  step.context.messages.push(first, {
    role: 'toolResult', toolCallId: 'call_1', toolName: 'ask_onset',
    content: [{ type: 'text', text: '合成结果' }], timestamp: 2, isError: false,
  })
  const second = await runServerPrevisitStep(config, 'test', step, usage)
  expect(second.stopReason).toBe('stop')
  expect(text.join('')).toBe('什么时候开始的？')
  expect(requests[0]).toMatchObject({ tools: [{ type: 'function', function: { name: 'ask_onset' } }] })
  expect(requests[1]).toMatchObject({ messages: expect.arrayContaining([
    expect.objectContaining({ role: 'tool', tool_call_id: 'call_1', content: '合成结果' }),
  ]) })
  expect(usage.begin).toHaveBeenCalledTimes(2)
  expect(usage.settle).toHaveBeenCalledTimes(2)
  expect(usage.settle).toHaveBeenCalledWith('synthetic-attempt', expect.objectContaining({
    status: 'succeeded', usage: expect.objectContaining({ totalTokens: 15 }),
  }))
})

it('请求已取消时不创建计费尝试，超出响应大小时只记一次失败', async () => {
  const { step, controller, usage } = setup()
  const fetch = vi.fn(async () => completion(true))
  vi.stubGlobal('fetch', fetch)
  await expect(runServerPrevisitStep({ ...config, maxResponseBytes: 1 }, 'test', step, usage)).rejects.toThrow()
  expect(usage.settle).toHaveBeenCalledWith('synthetic-attempt', expect.objectContaining({ status: 'failed' }))
  controller.abort()
  await expect(runServerPrevisitStep(config, 'test', step, usage)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledOnce()
  expect(usage.begin).toHaveBeenCalledOnce()
})

it('工作台模型走已有绑定与地址许可检查，返回工具调用后释放临时会话', async () => {
  const { step, usage } = setup()
  const registry = new ClinMeshProviderRegistry({ serverDefault: { ...config, provider: 'openai-compatible', defaultModel: 'test' } })
  try {
    const resolved = registry.resolveTurnConfig('patient')!
    const release = vi.spyOn(registry, 'releaseTurn')
    const fetch = vi.fn(async () => completion(true))
    vi.stubGlobal('fetch', fetch)
    await expect(registry.runPrevisitStep({ ...resolved, baseUrl: 'http://127.0.0.1' }, step, usage)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    const reply = await registry.runPrevisitStep(resolved, step, usage)
    expect(reply.content[0]).toMatchObject({ type: 'toolCall', name: 'ask_onset' })
    expect(release).toHaveBeenCalledOnce()
    expect(usage.settle).toHaveBeenCalledOnce()
  } finally {
    await registry.close()
  }
})

it('服务端与工作台模型均按厂商关闭隐藏思考，并在 OpenAI 上传递短时缓存会话键', async () => {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(await new Request(url, init).json() as Record<string, unknown>)
    return completion(true)
  })
  const cases: Array<{ baseUrl: string; modelId: string; cacheRetention?: 'none' | 'short'; sessionId?: string }> = [
    { baseUrl: 'https://gateway.invalid/v1', modelId: 'zhipu/glm-5.3-flash' },
    { baseUrl: 'https://gateway.invalid/v1', modelId: 'glm-4.7-flash' },
    { baseUrl: 'https://gateway.invalid/v1', modelId: 'qwen3-8b' },
    { baseUrl: 'https://gateway.invalid/v1', modelId: 'deepseek-reasoner' },
    { baseUrl: 'https://openrouter.ai/api/v1', modelId: 'qwen/qwen3-32b' },
    { baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4o-mini', cacheRetention: 'short', sessionId: 'previsit:cache-key' },
    { baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4o-mini', cacheRetention: 'none', sessionId: 'previsit:cache-key' },
  ]
  for (const item of cases) {
    const { step, usage } = setup()
    await runServerPrevisitStep(
      { ...config, baseUrl: item.baseUrl },
      item.modelId,
      { ...step, cacheRetention: item.cacheRetention, sessionId: item.sessionId },
      usage,
    )
  }
  expect(bodies[0]?.thinking).toEqual({ type: 'disabled' })
  expect(bodies[1]?.thinking).toEqual({ type: 'disabled' })
  expect(bodies[2]?.enable_thinking).toBe(false)
  expect(bodies[3]?.thinking).toEqual({ type: 'disabled' })
  expect(bodies[4]?.reasoning).toEqual({ effort: 'none' })
  expect(bodies[5]?.thinking).toBeUndefined()
  expect(bodies[5]?.enable_thinking).toBeUndefined()
  expect(bodies[5]?.prompt_cache_key).toBe('previsit:cache-key')
  expect(bodies[6]?.prompt_cache_key).toBeUndefined()

  const registry = new ClinMeshProviderRegistry({ serverDefault: { ...config, baseUrl: 'https://gateway.invalid/v1', provider: 'openai-compatible', defaultModel: 'qwen3-32b' } })
  try {
    const resolved = registry.resolveTurnConfig('patient')!
    const { step, usage } = setup()
    await registry.runPrevisitStep(resolved, { ...step, sessionId: 'previsit:byok-key' }, usage)
    expect(bodies.at(-1)?.enable_thinking).toBe(false)
  } finally {
    await registry.close()
  }
})
