import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fauxAssistantMessage, fauxText, type Message } from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  exportAgentSessionResponseSchema,
  LLM_RUNTIME_HEADERS,
  uploadAgentAttachmentResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { inferModelSupportsImageInput } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { AgentAttachmentService } from '../src/modules/agent-runtime/application/agent-attachment-service.ts'
import { signIn, StubSyntheaProvider } from './fixtures/consultation.ts'

// Valid 1x1 red PNG pixel (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

const origin = 'http://localhost'
const demoPassword = 'DemoPassword123!'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function waitForIdleSession(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
) {
  for (let i = 0; i < 60; i += 1) {
    const res = await runtime.app.request(`/api/agents/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running') return detail
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Session ${sessionId} did not settle to idle`)
}

describe('Clinician Assistant multimodal image & file attachments', () => {
  it('uploads PNG/CSV/Markdown attachments, passes ImageContent + extracted text to pi-durable, projects URL-only blocks without base64, and isolates ownership', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-attachments-test-'))
    dirs.push(dir)

    const seenUserMessages: Array<Extract<Message, { role: 'user' }>['content']> = []
    const runtime = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: 'attachment-auth-secret-with-at-least-32-chars',
      cursorSecret: 'attachment-test-secret-0123456789abcdef',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword,
      migrationMode: 'apply',
      mockTokensPerSecond: 100_000,
      mockResponder: (context) => {
        const lastUser = [...context.messages].reverse().find(
          (m): m is Extract<Message, { role: 'user' }> => m.role === 'user',
        )
        if (lastUser !== undefined) {
          seenUserMessages.push(lastUser.content)
        }
        return fauxAssistantMessage([fauxText('已收到您的图片与表格附件并完成结构化分析。')])
      },
      outboxRetryDelayMs: 0,
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [origin],
    })
    runtimes.push(runtime)

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)
    const nurseCookie = await signIn(runtime, 'triage@demo.clinmesh.local', demoPassword, origin)

    // 1. Upload valid PNG image via raw stream body
    const pngRes = await runtime.app.request('/api/agents/attachments?name=lab-chart.png', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'image/png',
      },
      body: TINY_PNG_BYTES,
    })
    expect(pngRes.status).toBe(201)
    const { attachment: pngAtt } = uploadAgentAttachmentResponseSchema.parse(await pngRes.json())
    expect(pngAtt.kind).toBe('image')
    expect(pngAtt.mimeType).toBe('image/png')
    expect(pngAtt.width).toBe(1)
    expect(pngAtt.height).toBe(1)

    // Preview image endpoint returns safe headers + bytes, and blocks other actors
    const previewRes = await runtime.app.request(pngAtt.url, {
      headers: { cookie: doctorCookie },
    })
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get('content-type')).toBe('image/png')
    expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(previewRes.headers.get('content-security-policy')).toContain('sandbox')

    const crossActorRes = await runtime.app.request(pngAtt.url, {
      headers: { cookie: nurseCookie },
    })
    expect(crossActorRes.status).toBe(404)

    // 2. Upload CSV file via multipart/form-data
    const csvForm = new FormData()
    csvForm.append(
      'file',
      new File(['cohort,hba1c,egfr\nA,6.8,88\nB,8.4,54\n'], 'cohort.csv', { type: 'text/csv' }),
    )
    const csvRes = await runtime.app.request('/api/agents/attachments', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
      },
      body: csvForm,
    })
    expect(csvRes.status).toBe(201)
    const { attachment: csvAtt } = uploadAgentAttachmentResponseSchema.parse(await csvRes.json())
    expect(csvAtt.kind).toBe('table')
    expect(csvAtt.rowCount).toBe(2)
    expect(csvAtt.columnCount).toBe(3)

    // 3. Reject dangerous / spoofed / empty files fail-closed
    const svgRes = await runtime.app.request('/api/agents/attachments?name=xss.svg', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'image/svg+xml' },
      body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    })
    expect(svgRes.status).toBe(400)

    const fakePdfRes = await runtime.app.request('/api/agents/attachments?name=fake.pdf', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/pdf' },
      body: 'NOT_A_REAL_PDF_HEADER',
    })
    expect(fakePdfRes.status).toBe(400)

    const binaryTxtRes = await runtime.app.request('/api/agents/attachments?name=binary.txt', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'text/plain' },
      body: new Uint8Array([0x61, 0x00, 0x62, 0x00]),
    })
    expect(binaryTxtRes.status).toBe(400)

    // 4. Create clinician session & send attachment-only message (empty content allowed when attachmentIds present)
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({
        content: '',
        attachmentIds: [pngAtt.attachmentId, csvAtt.attachmentId],
      }),
    })
    expect(sendRes.status).toBe(202)

    const settled = await waitForIdleSession(runtime, doctorCookie, sessionId)

    // Model received multimodal UserMessage with both TextContent (extracted CSV table) and ImageContent
    expect(seenUserMessages.length).toBeGreaterThanOrEqual(1)
    const firstModelInput = seenUserMessages[0]!
    expect(Array.isArray(firstModelInput)).toBe(true)
    if (Array.isArray(firstModelInput)) {
      const imageParts = firstModelInput.filter(part => part.type === 'image')
      const textParts = firstModelInput.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      expect(imageParts).toHaveLength(1)
      expect(imageParts[0]?.mimeType).toBe('image/png')
      expect(textParts.map(p => p.text).join('\n')).toContain('cohort, hba1c, egfr')
      expect(textParts.map(p => p.text).join('\n')).toContain('8.4')
    }

    // Session JSON projection has clean attachment blocks and ZERO raw base64 or <clinmesh-attachment> XML
    const detailJsonText = JSON.stringify(settled)
    expect(detailJsonText).not.toContain('iVBORw0KGgo')
    expect(detailJsonText).not.toContain('<clinmesh-attachment')
    expect(settled.session.title).toContain('lab-chart.png')

    const userMessage = settled.messages.find(m => m.role === 'user')
    expect(userMessage).toBeDefined()
    const projectedAttachments = userMessage!.blocks.filter(b => b.type === 'attachment')
    expect(projectedAttachments).toHaveLength(2)
    const projectedImg = projectedAttachments.find(a => a.kind === 'image')
    expect(projectedImg?.url).toContain(`/api/agents/sessions/${sessionId}/entries/`)

    // Immutable entry image endpoint serves the committed PNG bytes
    const entryImgRes = await runtime.app.request(projectedImg!.url, {
      headers: { cookie: doctorCookie },
    })
    expect(entryImgRes.status).toBe(200)
    expect(entryImgRes.headers.get('content-type')).toBe('image/png')
    expect(entryImgRes.headers.get('cache-control')).toContain('immutable')

    // Markdown export formats attachments cleanly without base64 or XML
    const exportRes = await runtime.app.request(`/api/agents/sessions/${encodeURIComponent(sessionId)}/export`, {
      headers: { cookie: doctorCookie },
    })
    expect(exportRes.status).toBe(200)
    const exported = exportAgentSessionResponseSchema.parse(await exportRes.json())
    expect(exported.markdown).toContain('lab-chart.png')
    expect(exported.markdown).toContain('cohort.csv')
    expect(exported.markdown).not.toContain('iVBORw0KGgo')
    expect(exported.markdown).not.toContain('<clinmesh-attachment')
  })

  it('omits ImageContent pixels cleanly for text-only models while preserving attachment metadata', async () => {
    expect(inferModelSupportsImageInput('claude-sonnet-4-6')).toBe(true)
    expect(inferModelSupportsImageInput('gpt-4o')).toBe(true)
    expect(inferModelSupportsImageInput('gemini-2.5-pro')).toBe(true)
    expect(inferModelSupportsImageInput('deepseek-reasoner')).toBe(false)
    expect(inferModelSupportsImageInput('custom-model', false)).toBe(false)

    const svc = new AgentAttachmentService()
    try {
      const uploaded = await svc.uploadAttachment({
        workspaceId: 'ws-1',
        actorId: 'doc-1',
        fileName: 'ecg.png',
        declaredMimeType: 'image/png',
        bytes: TINY_PNG_BYTES,
      })
      const prepared = await svc.prepareAttachmentsForTurn({
        workspaceId: 'ws-1',
        actorId: 'doc-1',
        attachmentIds: [uploaded.attachmentId],
        modelSupportsImages: false,
      })
      expect(prepared).toHaveLength(1)
      expect(prepared[0]?.imageContent).toBeUndefined()
      expect(prepared[0]?.promptBlock).toContain('不支持视觉输入')
    } finally {
      svc.close()
    }
  })
})
