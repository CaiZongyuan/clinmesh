// @vitest-environment jsdom

import type { SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type DeploymentPolicyKey,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArtifactRemotesSettingsPage } from './artifact-remotes-settings-page.tsx'
import type {
  CatalogAssetRecord,
  DiscoveredPackRecord,
  PackListView,
  RedactedRemoteView,
  RemoteUpsertInput,
} from '../../features/data-governance/schemas.ts'

function makeAdminSession(): SessionContext {
  return {
    actor: {
      actorId: 'actor-administrator',
      epoch: 'epoch-1',
      locationId: 'location-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerRoleId: 'practitioner-role-administrator',
      roleCode: 'administrator',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [{
      code: 'administrator',
      id: 'practitioner-role-administrator',
      locationId: 'location-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
    }],
    user: {
      email: 'admin@demo.clinmesh.local',
      id: 'user-administrator',
      name: '合成管理员',
    },
  }
}

const SYNTHETIC_ASSET: CatalogAssetRecord = {
  assetId: 'cn-renhe-general',
  version: '2026-12-01.r1',
  registeredAt: '2026-12-02T00:00:00.000Z',
  manifest: {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'cn-renhe-general',
    version: '2026-12-01.r1',
    category: 'hospital',
    packKind: 'hospital-config-pack',
    title: 'ClinMesh 临床仿真医院配置包',
    classification: 'synthetic',
    origin: 'authored-synthetic',
    source: { publisher: 'ClinMesh', sourceId: 'cn-renhe-general' },
    license: { id: 'MIT', redistribution: true },
    storage: { format: 'clinmesh.hospital-pack.v1', uri: 'data/hospital-packs/cn-renhe-general/pack.json' },
    createdAt: '2026-12-01T00:00:00.000Z',
  },
}

const RESTRICTED_CASE_ASSET: CatalogAssetRecord = {
  assetId: 'restricted-deid-cases',
  version: '1.0.0',
  registeredAt: '2026-12-02T00:00:00.000Z',
  manifest: {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'restricted-deid-cases',
    version: '1.0.0',
    category: 'simulation',
    packKind: 'case-pack',
    title: '受控去标识化临床病例包',
    classification: 'controlled-deidentified',
    origin: 'deidentified-real',
    source: { publisher: 'Hospital IRB', sourceId: 'irb-001' },
    license: { id: 'LicenseRef-Internal-IRB', redistribution: false },
    deidentification: {
      attestedBy: 'Privacy Officer',
      attestedAt: '2026-12-01T00:00:00.000Z',
      method: 'Safe Harbor',
      noDirectIdentifiers: true,
    },
    storage: { format: 'clinmesh.case-pack.v1', uri: 'pack://restricted-deid-cases@1.0.0' },
    createdAt: '2026-12-01T00:00:00.000Z',
  },
}

const EMPTY_PACKS: PackListView = {
  installed: [],
  active: [],
  workspaceDeclarative: [
    {
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      packKind: 'hospital-config-pack',
      contentHash: 'b'.repeat(64),
    },
  ],
}

function buildCapabilitiesMatrix(
  overrides: Partial<Record<DeploymentPolicyKey, boolean>> = {},
): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    })),
    plugins: [
      { moduleId: 'drg-cn', enabled: true },
      { moduleId: 'remote-distribution', enabled: true },
      { moduleId: 'voice', enabled: true },
      { moduleId: 'fhir-interop', enabled: true },
      { moduleId: 'collaboration-canvas', enabled: false },
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: false },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: overrides[item] ?? true,
    })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function renderRemotesPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ArtifactRemotesSettingsPage locale="zh-CN" session={makeAdminSession()} />
    </QueryClientProvider>,
  )
}

describe('ArtifactRemotesSettingsPage', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('creates Local, S3(R2), and Hugging Face Hub remotes with data-agent-secret password inputs and zero plaintext secret leakage', async () => {
    const remotes: RedactedRemoteView[] = []
    const upsertBodies: RemoteUpsertInput[] = []
    const s3AccessKey = 'AKIA_R2_SECRET_ACCESS_1234'
    const s3SecretKey = 'r2-ultra-secret-key-NEVER-DISPLAY'
    const hfToken = 'hf_ultra_secret_token_9999'

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/data/v1/remotes' && (!init?.method || init.method === 'GET')) {
        return Response.json({ items: remotes, total: remotes.length })
      }
      if (url.pathname === '/api/data/v1/remotes' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as RemoteUpsertInput
        upsertBodies.push(body)
        let saved: RedactedRemoteView
        if (body.credentials?.kind === 's3') {
          saved = {
            remote: body.remote,
            hasCredentials: true,
            redactedCredentials: {
              kind: 's3',
              accessKeyPreview: '****1234',
              hasSecretAccessKey: true,
              hasSessionToken: false,
            },
          }
        } else if (body.credentials?.kind === 'huggingface') {
          saved = {
            remote: body.remote,
            hasCredentials: true,
            redactedCredentials: {
              kind: 'huggingface',
              tokenPreview: '****9999',
            },
          }
        } else {
          saved = { remote: body.remote, hasCredentials: false }
        }
        remotes.push(saved)
        return Response.json(saved, { status: 201 })
      }
      if (url.pathname === '/api/assembly/v1/capabilities') return Response.json(buildCapabilitiesMatrix())
      if (url.pathname === '/api/data/v1/packs') return Response.json(EMPTY_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: [SYNTHETIC_ASSET], total: 1 })
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup({ delay: null })
    renderRemotesPage()

    // 1. Create Local remote
    await user.click(await screen.findByTestId('add-remote-btn'))
    fireEvent.change(screen.getByLabelText('仓库标识 (ID)'), { target: { value: 'local-nas' } })
    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: '院内 NAS 仓库' } })
    fireEvent.change(screen.getByLabelText('本地 / NAS 根目录 (rootDir)'), { target: { value: '.data/remotes/nas' } })
    await user.click(screen.getByTestId('save-remote-submit-btn'))
    await screen.findByTestId('remote-row-local-nas')

    // 2. Create S3 / Cloudflare R2 remote and check secret inputs
    await user.click(screen.getByTestId('add-remote-btn'))
    fireEvent.change(screen.getByLabelText('仓库标识 (ID)'), { target: { value: 'r2-private' } })
    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Cloudflare R2 私有仓' } })
    await user.click(screen.getByRole('combobox', { name: '仓库类型' }))
    await user.click(await screen.findByRole('option', { name: 'S3 / Cloudflare R2 / RustFS' }))

    fireEvent.change(screen.getByLabelText('S3 / R2 / RustFS 端点 (Endpoint URL)'), {
      target: { value: 'https://acct.r2.cloudflarestorage.com' },
    })
    fireEvent.change(screen.getByLabelText('存储桶 (Bucket)'), { target: { value: 'clinmesh-packs' } })

    const accessKeyInput = screen.getByLabelText<HTMLInputElement>('Access Key ID（私密）')
    const secretKeyInput = screen.getByLabelText<HTMLInputElement>('Secret Access Key（私密）')
    expect(accessKeyInput.type).toBe('password')
    expect(accessKeyInput.hasAttribute('data-agent-secret')).toBe(true)
    expect(secretKeyInput.type).toBe('password')
    expect(secretKeyInput.hasAttribute('data-agent-secret')).toBe(true)

    fireEvent.change(accessKeyInput, { target: { value: s3AccessKey } })
    fireEvent.change(secretKeyInput, { target: { value: s3SecretKey } })
    await user.click(screen.getByTestId('save-remote-submit-btn'))

    const r2Row = await screen.findByTestId('remote-row-r2-private')
    expect(r2Row.textContent).toContain('****1234')
    expect(document.body.textContent).not.toContain(s3AccessKey)
    expect(document.body.textContent).not.toContain(s3SecretKey)

    // 3. Create Hugging Face Hub remote and check secret input + redaction
    await user.click(screen.getByTestId('add-remote-btn'))
    fireEvent.change(screen.getByLabelText('仓库标识 (ID)'), { target: { value: 'hf-private' } })
    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Hugging Face 私有数据集' } })
    await user.click(screen.getByRole('combobox', { name: '仓库类型' }))
    await user.click(await screen.findByRole('option', { name: 'Hugging Face Hub' }))

    fireEvent.change(screen.getByLabelText('仓库名称 (org/dataset)'), {
      target: { value: 'clinmesh/hospital-packs' },
    })
    const hfTokenInput = screen.getByLabelText<HTMLInputElement>('Hugging Face Access Token（私密）')
    expect(hfTokenInput.type).toBe('password')
    expect(hfTokenInput.hasAttribute('data-agent-secret')).toBe(true)

    fireEvent.change(hfTokenInput, { target: { value: hfToken } })
    await user.click(screen.getByTestId('save-remote-submit-btn'))

    const hfRow = await screen.findByTestId('remote-row-hf-private')
    expect(hfRow.textContent).toContain('****9999')
    expect(document.body.textContent).not.toContain(hfToken)
    expect(upsertBodies).toHaveLength(3)
  })

  it('tests connection, discovers & pulls versions, and blocks controlled-deidentified push to public remote (client guard & server 403)', async () => {
    const remotes: RedactedRemoteView[] = [
      {
        remote: {
          id: 'local-private',
          label: 'Local Private',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data/remotes/private',
        },
        hasCredentials: false,
      },
      {
        remote: {
          id: 'hf-public',
          label: 'Public HF Hub',
          kind: 'huggingface',
          visibility: 'public',
          repoId: 'clinmesh/public-mirror',
          repoType: 'dataset',
          branch: 'main',
        },
        hasCredentials: true,
        redactedCredentials: { kind: 'huggingface', tokenPreview: '****4321' },
      },
    ]

    const discovered: DiscoveredPackRecord[] = [
      {
        remoteId: 'local-private',
        remoteLabel: 'Local Private',
        remoteKind: 'local',
        remoteVisibility: 'private',
        packId: 'cn-renhe-general',
        version: '2026-12-01.r1',
        packKind: 'hospital-config-pack',
        manifestSha256: 'c'.repeat(64),
        installed: false,
      },
    ]

    const calls: string[] = []
    let failNextPushWithVisibility = false

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)

      if (url.pathname === '/api/assembly/v1/capabilities') return Response.json(buildCapabilitiesMatrix())
      if (url.pathname === '/api/data/v1/remotes') return Response.json({ items: remotes, total: remotes.length })
      if (url.pathname === '/api/data/v1/packs') return Response.json(EMPTY_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') {
        return Response.json({ items: [SYNTHETIC_ASSET, RESTRICTED_CASE_ASSET], total: 2 })
      }
      if (url.pathname === '/api/data/v1/remotes/local-private/test') {
        return Response.json({
          ok: true,
          remoteId: 'local-private',
          kind: 'local',
          visibility: 'private',
          packCount: 1,
          latencyMs: 12,
        })
      }
      if (url.pathname === '/api/data/v1/remotes/local-private/packs') {
        return Response.json({ items: discovered, total: discovered.length })
      }
      if (url.pathname === '/api/data/v1/remotes/local-private/pull') {
        return Response.json({
          packId: 'cn-renhe-general',
          version: '2026-12-01.r1',
          packKind: 'hospital-config-pack',
          installDir: '.data/packs/cn-renhe-general/2026-12-01.r1',
          bundleDir: '.data/packs/cn-renhe-general/2026-12-01.r1/bundle',
          payloadDir: '.data/packs/cn-renhe-general/2026-12-01.r1/payload',
          manifest: {
            schemaVersion: 'clinmesh.pack.v1',
            packId: 'cn-renhe-general',
            version: '2026-12-01.r1',
            packKind: 'hospital-config-pack',
            assetManifest: SYNTHETIC_ASSET.manifest,
            payloadFiles: [],
            mediaRefs: [],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          registered: true,
        })
      }
      if (url.pathname === '/api/data/v1/remotes/local-private/push') {
        if (failNextPushWithVisibility) {
          return Response.json({
            error: {
              code: 'REMOTE_VISIBILITY_VIOLATION',
              message: 'Refusing to push controlled-deidentified asset to non-private remote',
              details: {
                assetId: 'cn-renhe-general',
                remoteId: 'local-private',
                reasons: ['asset classification is "controlled-deidentified" and requires a private remote'],
              },
            },
          }, { status: 403 })
        }
        return Response.json({
          remoteId: 'local-private',
          packId: 'cn-renhe-general',
          version: '2026-12-01.r1',
          packKind: 'hospital-config-pack',
          assetId: 'cn-renhe-general',
        })
      }
      if (url.pathname === '/api/data/v1/remotes/hf-public' && init?.method === 'DELETE') {
        remotes.pop()
        return Response.json({ deleted: true, remoteId: 'hf-public' })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup({ delay: null })
    renderRemotesPage()

    // Test Connection
    await user.click(await screen.findByTestId('test-remote-local-private'))
    const testResult = await screen.findByTestId('remote-test-result-local-private')
    expect(testResult.textContent).toContain('连接正常')
    expect(testResult.textContent).toContain('12 ms')

    // Discover & Pull
    await user.click(screen.getByTestId('discover-remote-versions-btn'))
    await screen.findByTestId('discovered-pack-cn-renhe-general-2026-12-01.r1')
    await user.click(screen.getByTestId('pull-pack-cn-renhe-general-2026-12-01.r1'))
    const pullAlert = await screen.findByTestId('remote-pull-success-alert')
    expect(pullAlert.textContent).toContain('cn-renhe-general@2026-12-01.r1')

    // Client-side Two-Zone Visibility Guard: select restricted-deid-cases + hf-public -> blocked & warning shown!
    await user.click(screen.getByRole('combobox', { name: '选择本地数据包' }))
    await user.click(await screen.findByRole('option', { name: 'restricted-deid-cases@1.0.0 (case-pack)' }))
    await user.click(screen.getByRole('combobox', { name: '选择目标远端仓库' }))
    await user.click(await screen.findByRole('option', { name: 'Public HF Hub (hf-public · public)' }))

    const guardAlert = await screen.findByTestId('remote-visibility-guard-alert')
    expect(guardAlert.textContent).toContain('REMOTE_VISIBILITY_VIOLATION')
    expect(guardAlert.textContent).toContain('controlled-deidentified')
    const pushBtn = screen.getByTestId('push-pack-submit-btn')
    expect(pushBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect((pushBtn as HTMLButtonElement).disabled).toBe(true)

    // Switch back to synthetic + local-private -> simulate server 403 REMOTE_VISIBILITY_VIOLATION surfacing cleanly
    await user.click(screen.getByRole('combobox', { name: '选择本地数据包' }))
    await user.click(await screen.findByRole('option', { name: 'cn-renhe-general@2026-12-01.r1 (hospital-config-pack)' }))
    await user.click(screen.getByRole('combobox', { name: '选择目标远端仓库' }))
    await user.click(await screen.findByRole('option', { name: 'Local Private (local-private · private)' }))

    failNextPushWithVisibility = true
    await user.click(pushBtn)
    const serverErrorAlert = await screen.findByTestId('remote-push-error-alert')
    expect(serverErrorAlert.textContent).toContain('REMOTE_VISIBILITY_VIOLATION')

    // Retry push successfully
    failNextPushWithVisibility = false
    await user.click(pushBtn)
    const pushSuccessAlert = await screen.findByTestId('remote-push-success-alert')
    expect(pushSuccessAlert.textContent).toContain('cn-renhe-general@2026-12-01.r1')

    // Delete Remote carries data-agent-confirm and confirms deletion
    const deleteBtn = screen.getByTestId('delete-remote-hf-public')
    expect(deleteBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(deleteBtn)
    const deleteDialog = await screen.findByRole('alertdialog')
    const confirmDelete = within(deleteDialog).getByRole('button', { name: '确认删除' })
    expect(confirmDelete.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(confirmDelete)

    await waitFor(() => {
      expect(calls).toContain('DELETE /api/data/v1/remotes/hf-public')
    })
  })

  it('redacts secret inputs from @ui-sdk/react/agent snapshot and gates push/delete behind data-agent-confirm', async () => {
    const confirmPrompts: string[] = []
    const agent = createAgent({
      allow: (step) => {
        if (!step.confirm) return true
        confirmPrompts.push(step.confirm)
        return false
      },
    })

    const remotes: RedactedRemoteView[] = [
      {
        remote: {
          id: 'local-agent-test',
          label: 'Local Agent Test',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data/remotes/agent-test',
        },
        hasCredentials: false,
      },
    ]

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/capabilities') return Response.json(buildCapabilitiesMatrix())
      if (url.pathname === '/api/data/v1/remotes') return Response.json({ items: remotes, total: 1 })
      if (url.pathname === '/api/data/v1/packs') return Response.json(EMPTY_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: [SYNTHETIC_ASSET], total: 1 })
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup({ delay: null })
    renderRemotesPage()
    await screen.findByTestId('remote-row-local-agent-test')

    // High-risk Push button must be blocked by agent allow() gate via data-agent-confirm
    const pushDenied = await agent.act({
      steps: [{ action: 'press', ref: '推送至远端' }],
    })
    expect(pushDenied.ok).toBe(false)
    expect(confirmPrompts).toContain('确认推送数据包至远端仓库')

    // Open Add Remote dialog -> switch to Hugging Face -> enter secret token -> verify agent.snapshot() redacts it
    await user.click(screen.getByTestId('add-remote-btn'))
    await user.click(screen.getByRole('combobox', { name: '仓库类型' }))
    await user.click(await screen.findByRole('option', { name: 'Hugging Face Hub' }))
    const hfTokenSecret = 'hf_agent_snapshot_must_redact_12345'
    fireEvent.change(screen.getByLabelText('Hugging Face Access Token（私密）'), {
      target: { value: hfTokenSecret },
    })

    const snapshot = agent.snapshot()
    expect(JSON.stringify(snapshot)).not.toContain(hfTokenSecret)
  })

  it('surfaces page-level destructive alert on failed remote delete and test connection, and clears stale discovered packs when switching browse remote', async () => {
    const remotes: RedactedRemoteView[] = [
      {
        remote: {
          id: 'local-alpha',
          label: 'Local Alpha',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data/remotes/alpha',
        },
        hasCredentials: false,
      },
      {
        remote: {
          id: 'local-beta',
          label: 'Local Beta',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data/remotes/beta',
        },
        hasCredentials: false,
      },
    ]

    const alphaDiscovered: DiscoveredPackRecord[] = [
      {
        remoteId: 'local-alpha',
        remoteLabel: 'Local Alpha',
        remoteKind: 'local',
        remoteVisibility: 'private',
        packId: 'cn-renhe-general',
        version: '2026-12-01.r1',
        packKind: 'hospital-config-pack',
        manifestSha256: 'd'.repeat(64),
        installed: false,
      },
    ]

    let testAttempt = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/capabilities') return Response.json(buildCapabilitiesMatrix())
      if (url.pathname === '/api/data/v1/remotes' && (!init?.method || init.method === 'GET')) {
        return Response.json({ items: remotes, total: remotes.length })
      }
      if (url.pathname === '/api/data/v1/packs') return Response.json(EMPTY_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: [SYNTHETIC_ASSET], total: 1 })
      if (url.pathname === '/api/data/v1/remotes/local-alpha/packs') {
        return Response.json({ items: alphaDiscovered, total: alphaDiscovered.length })
      }
      if (url.pathname === '/api/data/v1/remotes/local-alpha/test' && init?.method === 'POST') {
        testAttempt += 1
        if (testAttempt === 1) {
          return Response.json({
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Remote probe timed out on gateway',
            },
          }, { status: 500 })
        }
        if (testAttempt === 2) {
          throw new TypeError('Network unreachable while testing remote')
        }
        return Response.json({
          ok: true,
          remoteId: 'local-alpha',
          kind: 'local',
          visibility: 'private',
          packCount: 1,
          latencyMs: 9,
        })
      }
      if (url.pathname === '/api/data/v1/remotes/local-beta' && init?.method === 'DELETE') {
        return Response.json({
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Credential store locked during delete',
          },
        }, { status: 500 })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup({ delay: null })
    renderRemotesPage()

    await screen.findByTestId('remote-row-local-alpha')

    // 1a. Failed POST /api/data/v1/remotes/:id/test (HTTP 500) surfaces accessible page-level destructive alert
    await user.click(screen.getByTestId('test-remote-local-alpha'))
    const testErrorAlert = await screen.findByTestId('remote-action-error-alert')
    expect(testErrorAlert.getAttribute('role')).toBe('alert')
    expect(testErrorAlert.textContent).toContain('Remote probe timed out on gateway')

    // 1b. Failed POST /api/data/v1/remotes/:id/test (network error) also surfaces page-level destructive alert
    await user.click(screen.getByTestId('test-remote-local-alpha'))
    await waitFor(() => {
      expect(screen.getByTestId('remote-action-error-alert').textContent).toContain(
        'ClinMesh could not be reached',
      )
    })

    // 2. Failed DELETE /api/data/v1/remotes/:id surfaces accessible page-level destructive alert
    await user.click(screen.getByTestId('delete-remote-local-beta'))
    const deleteDialog = await screen.findByRole('alertdialog')
    await user.click(within(deleteDialog).getByRole('button', { name: '确认删除' }))
    const deleteErrorAlert = await screen.findByTestId('remote-action-error-alert')
    expect(deleteErrorAlert.getAttribute('role')).toBe('alert')
    expect(deleteErrorAlert.textContent).toContain('Credential store locked during delete')

    // 3. Subsequent successful test clears the page-level error alert
    await user.click(screen.getByTestId('test-remote-local-alpha'))
    await screen.findByTestId('remote-test-result-local-alpha')
    await waitFor(() => {
      expect(screen.queryByTestId('remote-action-error-alert')).toBeNull()
    })

    // 4. Discover packs on local-alpha, then switch Browse Remote select to local-beta -> stale pack list clears immediately
    await user.click(screen.getByTestId('discover-remote-versions-btn'))
    await screen.findByTestId('discovered-pack-cn-renhe-general-2026-12-01.r1')

    await user.click(screen.getByRole('combobox', { name: '选择要浏览的远端仓库' }))
    await user.click(await screen.findByRole('option', { name: 'Local Beta (local-beta)' }))

    await waitFor(() => {
      expect(screen.queryByTestId('discovered-packs-list')).toBeNull()
      expect(screen.queryByTestId('discovered-pack-cn-renhe-general-2026-12-01.r1')).toBeNull()
    })
  })

  it('disables push and pull buttons and shows deployment-policy-closed notices when remote-distribution policy is closed', async () => {
    const remotes: RedactedRemoteView[] = [
      {
        remote: {
          id: 'local-private',
          label: 'Local Private',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data/remotes/private',
        },
        hasCredentials: false,
      },
    ]
    const discovered: DiscoveredPackRecord[] = [
      {
        remoteId: 'local-private',
        remoteLabel: 'Local Private',
        remoteKind: 'local',
        remoteVisibility: 'private',
        packId: 'cn-renhe-general',
        version: '2026-12-01.r1',
        packKind: 'hospital-config-pack',
        manifestSha256: 'e'.repeat(64),
        installed: false,
      },
    ]
    const mutationCalls: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/capabilities') {
        return Response.json(buildCapabilitiesMatrix({ 'remote-distribution': false }))
      }
      if (url.pathname === '/api/data/v1/remotes') return Response.json({ items: remotes, total: remotes.length })
      if (url.pathname === '/api/data/v1/packs') return Response.json(EMPTY_PACKS)
      if (url.pathname === '/api/data/v1/catalog/assets') return Response.json({ items: [SYNTHETIC_ASSET], total: 1 })
      if (url.pathname === '/api/data/v1/remotes/local-private/packs') {
        return Response.json({ items: discovered, total: discovered.length })
      }
      if (url.pathname.endsWith('/push') || url.pathname.endsWith('/pull')) {
        mutationCalls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return Response.json({}, { status: 403 })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
    }))

    const user = userEvent.setup({ delay: null })
    renderRemotesPage()

    const pushBanner = await screen.findByTestId('remote-push-policy-disabled-alert')
    expect(pushBanner.textContent).toContain('已被部署策略关闭')
    const pullBanner = await screen.findByTestId('remote-pull-policy-disabled-alert')
    expect(pullBanner.textContent).toContain('已被部署策略关闭')

    const pushBtn = screen.getByTestId('push-pack-submit-btn') as HTMLButtonElement
    expect(pushBtn.disabled).toBe(true)
    expect(pushBtn.title).toContain('已被部署策略关闭')

    const discoverBtn = screen.getByTestId('discover-remote-versions-btn') as HTMLButtonElement
    await waitFor(() => {
      expect(discoverBtn.disabled).toBe(false)
    })
    await user.click(discoverBtn)
    const pullBtn = await screen.findByTestId('pull-pack-cn-renhe-general-2026-12-01.r1') as HTMLButtonElement
    expect(pullBtn.disabled).toBe(true)
    expect(pullBtn.title).toContain('已被部署策略关闭')

    fireEvent.click(pushBtn)
    fireEvent.click(pullBtn)
    expect(mutationCalls).toEqual([])
  })
})
