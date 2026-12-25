import type { SessionContext } from '@clinmesh/contracts/his'
import {
  previsitServiceModelsResponseSchema,
  validatePrevisitServiceModelResponseSchema,
  type PrevisitServiceCapability,
  type PrevisitServiceModelMode,
  type PrevisitServiceModelPatchEntry,
  type PrevisitServiceModelsResponse,
  type PrevisitServiceProvider,
  type ValidatePrevisitServiceModelResponse,
} from '@clinmesh/contracts/previsit-monitor'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  EyeIcon,
  EyeOffIcon,
  PlugZapIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'

interface CapabilityMeta {
  readonly id: PrevisitServiceCapability
  readonly labelZh: string
  readonly labelEn: string
  readonly descZh: string
  readonly descEn: string
  readonly providers: ReadonlyArray<{ value: PrevisitServiceProvider; labelZh: string; labelEn: string }>
}

const CAPABILITY_LIST: readonly CapabilityMeta[] = [
  {
    id: 'intake',
    labelZh: '问诊模型（intake）',
    labelEn: 'Intake model',
    descZh: '用于患者多步预问诊对话、追问规划与结构化事实提取。',
    descEn: 'Used for multi-step previsit dialogue and structured fact extraction.',
    providers: [
      { value: 'openai-compatible', labelZh: 'OpenAI 兼容接口', labelEn: 'OpenAI-compatible' },
      { value: 'anthropic', labelZh: 'Anthropic (Claude)', labelEn: 'Anthropic' },
      { value: 'gemini', labelZh: 'Google Gemini', labelEn: 'Google Gemini' },
      { value: 'mock', labelZh: '受控模拟 (Mock)', labelEn: 'Mock provider' },
    ],
  },
  {
    id: 'vision',
    labelZh: '资料视觉识别（vision）',
    labelEn: 'Vision recognition',
    descZh: '用于外院化验单、处方与药盒包装的受控图文识别。',
    descEn: 'Used for controlled recognition of uploaded reports and medication boxes.',
    providers: [
      { value: 'openai-compatible', labelZh: 'OpenAI 兼容接口', labelEn: 'OpenAI-compatible' },
      { value: 'anthropic', labelZh: 'Anthropic (Claude)', labelEn: 'Anthropic' },
      { value: 'gemini', labelZh: 'Google Gemini', labelEn: 'Google Gemini' },
      { value: 'mock', labelZh: '受控模拟 (Mock)', labelEn: 'Mock provider' },
    ],
  },
  {
    id: 'stt',
    labelZh: '语音听写（stt）',
    labelEn: 'Speech-to-text (STT)',
    descZh: '用于患者端按住说话与单次语音听写转写。',
    descEn: 'Used for patient-channel voice dictation.',
    providers: [
      { value: 'bailian', labelZh: '阿里云百炼语音', labelEn: 'Bailian STT' },
      { value: 'mock', labelZh: '受控模拟 (Mock)', labelEn: 'Mock provider' },
    ],
  },
  {
    id: 'tts',
    labelZh: '语音朗读（tts）',
    labelEn: 'Text-to-speech (TTS)',
    descZh: '用于患者端问题与确认提示的语音播报。',
    descEn: 'Used for patient-channel speech playback.',
    providers: [
      { value: 'bailian', labelZh: '阿里云百炼语音', labelEn: 'Bailian TTS' },
      { value: 'mock', labelZh: '受控模拟 (Mock)', labelEn: 'Mock provider' },
    ],
  },
]

interface DraftServiceState {
  mode: PrevisitServiceModelMode
  provider: PrevisitServiceProvider
  modelId: string
  baseUrl: string
  apiKeyDraft: string
  clearApiKey: boolean
  showKey: boolean
}

type DraftMap = Record<PrevisitServiceCapability, DraftServiceState>

function createInitialDraft(data?: PrevisitServiceModelsResponse): DraftMap {
  const build = (cap: CapabilityMeta): DraftServiceState => {
    const entry = data?.services[cap.id]
    return {
      mode: entry?.mode ?? 'inherit',
      provider: entry?.provider ?? cap.providers[0]!.value,
      modelId: entry?.modelId ?? '',
      baseUrl: entry?.baseUrl ?? '',
      apiKeyDraft: '',
      clearApiKey: false,
      showKey: false,
    }
  }
  return {
    intake: build(CAPABILITY_LIST[0]!),
    vision: build(CAPABILITY_LIST[1]!),
    stt: build(CAPABILITY_LIST[2]!),
    tts: build(CAPABILITY_LIST[3]!),
  }
}

function buildPatchForCapability(draft: DraftServiceState): PrevisitServiceModelPatchEntry {
  if (draft.mode === 'inherit') {
    return {
      mode: 'inherit',
      ...(draft.clearApiKey ? { clearApiKey: true } : {}),
    }
  }
  return {
    mode: 'custom',
    provider: draft.provider,
    modelId: draft.modelId.trim() || null,
    baseUrl: draft.baseUrl.trim() || null,
    ...(draft.apiKeyDraft.trim().length > 0 ? { apiKey: draft.apiKeyDraft.trim() } : {}),
    ...(draft.clearApiKey ? { clearApiKey: true } : {}),
  }
}

function sourceBadgeLabel(
  source: PrevisitServiceModelsResponse['effective'][PrevisitServiceCapability]['effectiveSource'],
  zh: boolean,
): string {
  switch (source) {
    case 'custom':
      return zh ? '独立配置生效' : 'Custom'
    case 'inherited-server-default':
      return zh ? '继承服务端默认' : 'Inherited server default'
    case 'inherited-voice-default':
      return zh ? '复用系统语音' : 'Inherited ClinMesh voice'
    case 'inherited-mock':
      return zh ? '继承受控模拟' : 'Inherited controlled'
    case 'unconfigured':
      return zh ? '未配置' : 'Unconfigured'
  }
}

export function PrevisitServiceModelsCard({
  locale,
  session,
}: {
  locale: WorkspaceLocale
  session?: SessionContext | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const isAdministrator = session?.actor.roleCode === 'administrator'
  const queryKey = ['previsit-service-models', session?.actor.workspaceId ?? ''] as const

  const [drafts, setDrafts] = useState<DraftMap>(() => createInitialDraft())
  const [saveFeedback, setSaveFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null)
  const [validationResults, setValidationResults] = useState<
    Partial<Record<PrevisitServiceCapability, ValidatePrevisitServiceModelResponse>>
  >({})

  const configQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiGet('/api/his/v1/previsit/service-models', previsitServiceModelsResponseSchema, signal),
    enabled: isAdministrator,
    retry: false,
  })

  useEffect(() => {
    if (configQuery.data) {
      setDrafts(createInitialDraft(configQuery.data))
    }
  }, [configQuery.data])

  const saveMutation = useMutation({
    mutationFn: () => apiMutation(
      '/api/his/v1/previsit/service-models',
      previsitServiceModelsResponseSchema,
      {
        services: {
          intake: buildPatchForCapability(drafts.intake),
          vision: buildPatchForCapability(drafts.vision),
          stt: buildPatchForCapability(drafts.stt),
          tts: buildPatchForCapability(drafts.tts),
        },
      },
      { method: 'PUT' },
    ),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKey, updated)
      setDrafts(createInitialDraft(updated))
      setSaveFeedback({
        kind: 'success',
        message: zh
          ? '预问诊四类服务模型配置已保存；API 密钥仅保存在服务端加密凭据存储，不会回显明文。'
          : 'Previsit service model settings saved; keys remain server-side only.',
      })
    },
    onError: (error) => {
      setSaveFeedback({
        kind: 'error',
        message: error instanceof Error
          ? error.message
          : (zh ? '保存预问诊服务模型配置失败。' : 'Failed to save previsit service model settings.'),
      })
    },
  })

  const validateMutation = useMutation({
    mutationFn: (capability: PrevisitServiceCapability) => apiMutation(
      '/api/his/v1/previsit/service-models',
      validatePrevisitServiceModelResponseSchema,
      {
        capability,
        override: buildPatchForCapability(drafts[capability]),
      },
      { method: 'POST' },
    ),
    onSuccess: (result) => {
      setValidationResults(prev => ({ ...prev, [result.capability]: result }))
    },
    onError: (error, capability) => {
      setValidationResults(prev => ({
        ...prev,
        [capability]: {
          ok: false,
          capability,
          mode: drafts[capability].mode,
          effectiveSource: drafts[capability].mode === 'custom' ? 'custom' : 'unconfigured',
          effectiveProvider: null,
          effectiveModelId: null,
          effectiveBaseUrlHost: null,
          latencyMs: 0,
          verifiedBy: 'unconfigured',
          message: error instanceof Error
            ? error.message
            : (zh ? '受控校验请求失败。' : 'Validation request failed.'),
          errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
        },
      }))
    },
  })

  if (!isAdministrator) return null

  const updateDraft = (capability: PrevisitServiceCapability, patch: Partial<DraftServiceState>) => {
    setSaveFeedback(null)
    setDrafts(prev => ({
      ...prev,
      [capability]: { ...prev[capability], ...patch },
    }))
  }

  return (
    <div data-agent-hidden="" data-testid="previsit-service-models-card">
      <WorkspaceCard
        description={
          zh
            ? '为预问诊四项能力（问诊、资料视觉识别、听写、朗读）分别配置「继承系统默认」或「独立服务商/模型/端点」，复用受控代理、SSRF 防护与服务端加密凭据。'
            : 'Configure intake, vision, STT, and TTS independently or inherit system defaults with SSRF guard and encrypted server credentials.'
        }
        title={zh ? '预问诊四类服务模型配置' : 'Previsit Service Models'}
      >
        {configQuery.isError ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>{zh ? '配置读取失败' : 'Failed to load configuration'}</AlertTitle>
            <AlertDescription className="text-xs">
              {configQuery.error instanceof Error
                ? configQuery.error.message
                : (zh ? '无法读取预问诊四类服务模型配置。' : 'Unable to load previsit service models.')}
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-4">
            {CAPABILITY_LIST.map(cap => {
              const draft = drafts[cap.id]
              const stored = configQuery.data?.services[cap.id]
              const effective = configQuery.data?.effective[cap.id]
              const result = validationResults[cap.id]
              const isValidatingThis = validateMutation.isPending && validateMutation.variables === cap.id
              return (
                <FieldSet
                  className="rounded-md border bg-muted/15 p-3"
                  data-testid={`previsit-service-row-${cap.id}`}
                  key={cap.id}
                >
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <FieldLegend className="mb-0 text-sm">
                        {zh ? cap.labelZh : cap.labelEn}
                      </FieldLegend>
                      <FieldDescription>{zh ? cap.descZh : cap.descEn}</FieldDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {effective ? (
                        <Badge variant={effective.available ? 'secondary' : 'outline'}>
                          {sourceBadgeLabel(effective.effectiveSource, zh)}
                          {effective.effectiveProvider ? ` · ${effective.effectiveProvider}` : ''}
                          {effective.effectiveModelId ? ` / ${effective.effectiveModelId}` : ''}
                        </Badge>
                      ) : null}
                      {stored?.hasApiKey && !draft.clearApiKey ? (
                        <Badge className="font-mono text-[0.6875rem]" variant="outline">
                          <ShieldCheckIcon aria-hidden="true" className="size-3" />
                          {stored.apiKeyPreview ?? '****'}
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  <FieldGroup className="gap-3">
                    <Field>
                      <FieldLabel htmlFor={`previsit-mode-${cap.id}`}>
                        {zh ? '配置模式' : 'Mode'}
                      </FieldLabel>
                      <WorkspaceSelect
                        id={`previsit-mode-${cap.id}`}
                        items={[
                          {
                            value: 'inherit',
                            label: cap.id === 'vision'
                              ? (zh ? '未启用（不复用对话模型）' : 'Disabled (opt-in required)')
                              : (zh ? '继承系统默认' : 'Inherit system default'),
                          },
                          { value: 'custom', label: zh ? '独立配置' : 'Custom configuration' },
                        ]}
                        onValueChange={value => {
                          if (value === 'inherit' || value === 'custom') {
                            updateDraft(cap.id, { mode: value })
                          }
                        }}
                        value={draft.mode}
                      />
                      {draft.mode === 'inherit' ? (
                        <FieldDescription>
                          {cap.id === 'stt' || cap.id === 'tts'
                            ? (zh
                                ? '自动复用下方 ClinMesh「语音交互」已保存的阿里云百炼或服务端语音配置；未配置云端语音时回退浏览器内置语音。'
                                : 'Automatically reuses the ClinMesh Voice settings card below (Bailian / server voice); falls back to browser speech if unconfigured.')
                            : cap.id === 'vision'
                              ? (zh
                                  ? '资料图片绝不自动发往通用对话模型；如需启用预问诊资料视觉识别，请切换为「独立配置」并显式指定专用多模态视觉模型（或受控模拟）。'
                                  : 'Patient images are never forwarded to the generic chat model; switch to Custom to explicitly enable a dedicated multimodal vision model (or controlled mock).')
                              : (zh
                                  ? '自动复用 ClinMesh 系统默认对话模型通道。'
                                  : 'Reuses the default ClinMesh chat model channel.')}
                        </FieldDescription>
                      ) : null}
                    </Field>

                    {draft.mode === 'custom' ? (
                      <div className="grid gap-3 md:grid-cols-2">
                        <Field>
                          <FieldLabel htmlFor={`previsit-provider-${cap.id}`}>
                            {zh ? '服务商' : 'Provider'}
                          </FieldLabel>
                          <WorkspaceSelect
                            id={`previsit-provider-${cap.id}`}
                            items={[
                              ...cap.providers.map(p => ({
                                value: p.value,
                                label: zh ? p.labelZh : p.labelEn,
                              })),
                              ...(!cap.providers.some(p => p.value === draft.provider)
                                ? [{
                                    value: draft.provider,
                                    label: zh ? `${draft.provider}（暂未接入语音网关）` : `${draft.provider} (unsupported)`,
                                  }]
                                : []),
                            ]}
                            onValueChange={value => {
                              if (value) updateDraft(cap.id, { provider: value as PrevisitServiceProvider })
                            }}
                            value={draft.provider}
                          />
                        </Field>

                        <Field>
                          <FieldLabel htmlFor={`previsit-model-${cap.id}`}>
                            {zh ? '模型 ID' : 'Model ID'}
                          </FieldLabel>
                          <Input
                            autoCapitalize="none"
                            autoComplete="off"
                            autoCorrect="off"
                            id={`previsit-model-${cap.id}`}
                            onChange={event => updateDraft(cap.id, { modelId: event.currentTarget.value })}
                            placeholder={cap.id === 'stt'
                              ? (zh ? '如 paraformer-realtime-v2' : 'e.g. paraformer-realtime-v2')
                              : cap.id === 'tts'
                                ? (zh ? '如 cosyvoice-v2' : 'e.g. cosyvoice-v2')
                                : (zh ? '如 gpt-5-mini / qwen-vl-max' : 'Model identifier')}
                            spellCheck={false}
                            value={draft.modelId}
                          />
                        </Field>

                        <Field>
                          <FieldLabel htmlFor={`previsit-baseurl-${cap.id}`}>
                            {cap.id === 'stt' || cap.id === 'tts'
                              ? (zh ? '百炼业务空间 ID 或 wss:// 地址（可选）' : 'Bailian workspace ID or wss:// URL (optional)')
                              : (zh ? '服务端点（可选，受 SSRF 防护）' : 'Endpoint URL (optional)')}
                          </FieldLabel>
                          <Input
                            autoCapitalize="none"
                            autoComplete="off"
                            autoCorrect="off"
                            id={`previsit-baseurl-${cap.id}`}
                            onChange={event => updateDraft(cap.id, { baseUrl: event.currentTarget.value })}
                            placeholder={cap.id === 'stt' || cap.id === 'tts'
                              ? (zh ? '默认主空间可留空' : 'Optional workspace ID or wss:// endpoint')
                              : 'https://api.example.com/v1'}
                            spellCheck={false}
                            type={cap.id === 'stt' || cap.id === 'tts' ? 'text' : 'url'}
                            value={draft.baseUrl}
                          />
                        </Field>

                        <Field data-agent-hidden="">
                          <FieldLabel htmlFor={`previsit-apikey-${cap.id}`}>
                            {zh ? 'API Key（仅写入服务端）' : 'API Key (server-side only)'}
                          </FieldLabel>
                          <div className="flex items-center gap-1.5">
                            <Input
                              autoCapitalize="none"
                              autoComplete="off"
                              autoCorrect="off"
                              className="min-w-0 flex-1"
                              data-agent-hidden=""
                              data-agent-secret=""
                              id={`previsit-apikey-${cap.id}`}
                              onChange={event => updateDraft(cap.id, {
                                apiKeyDraft: event.currentTarget.value,
                                clearApiKey: false,
                              })}
                              placeholder={stored?.hasApiKey
                                ? (zh ? '留空沿用已保存密钥' : 'Leave blank to keep stored key')
                                : (zh ? '输入后随保存加密写入服务端' : 'Encrypted on server when saved')}
                              spellCheck={false}
                              type={draft.showKey ? 'text' : 'password'}
                              value={draft.apiKeyDraft}
                            />
                            <Button
                              aria-label={draft.showKey
                                ? (zh ? `隐藏 ${cap.id} API Key` : `Hide ${cap.id} API key`)
                                : (zh ? `显示 ${cap.id} API Key` : `Show ${cap.id} API key`)}
                              data-agent-hidden=""
                              onClick={() => updateDraft(cap.id, { showKey: !draft.showKey })}
                              size="icon"
                              type="button"
                              variant="outline"
                            >
                              {draft.showKey ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                            </Button>
                            {stored?.hasApiKey ? (
                              <Button
                                aria-label={zh ? `清除 ${cap.id} 已存密钥` : `Clear stored key for ${cap.id}`}
                                data-agent-hidden=""
                                data-agent-responsibility=""
                                onClick={() => updateDraft(cap.id, { clearApiKey: true, apiKeyDraft: '' })}
                                size="icon"
                                type="button"
                                variant="ghost"
                              >
                                <Trash2Icon aria-hidden="true" className="size-3.5" />
                              </Button>
                            ) : null}
                          </div>
                        </Field>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        agentResponsibility
                        data-testid={`previsit-service-validate-${cap.id}`}
                        disabled={isValidatingThis}
                        onClick={() => validateMutation.mutate(cap.id)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {isValidatingThis
                          ? <RefreshCwIcon aria-hidden="true" className="size-3 animate-spin" data-icon="inline-start" />
                          : <PlugZapIcon aria-hidden="true" className="size-3" data-icon="inline-start" />}
                        {zh ? '受控校验' : 'Validate'}
                      </Button>
                      {result ? (
                        <span
                          className={result.ok ? 'text-xs text-success' : 'text-xs text-destructive'}
                          data-testid={`previsit-service-validate-result-${cap.id}`}
                          role="status"
                        >
                          {result.ok ? '✓ ' : '✗ '}
                          {result.message}
                          {result.effectiveProvider ? ` · ${result.effectiveProvider}` : ''}
                          {result.effectiveModelId ? `/${result.effectiveModelId}` : ''}
                          {` (${result.latencyMs}ms)`}
                        </span>
                      ) : null}
                    </div>
                  </FieldGroup>
                </FieldSet>
              )
            })}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                data-agent-confirm={zh ? '确认保存预问诊四类服务模型配置' : 'Confirm saving previsit service model configuration'}
                data-agent-hidden=""
                data-testid="previsit-service-models-save-btn"
                disabled={configQuery.isLoading || saveMutation.isPending}
                onClick={() => saveMutation.mutate()}
                size="sm"
                type="button"
              >
                {saveMutation.isPending
                  ? (zh ? '保存中…' : 'Saving…')
                  : (zh ? '保存预问诊服务模型配置' : 'Save previsit service models')}
              </Button>
              {configQuery.data ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  v{configQuery.data.version}
                </span>
              ) : null}
            </div>

            {saveFeedback ? (
              <Alert variant={saveFeedback.kind === 'error' ? 'destructive' : 'default'}>
                {saveFeedback.kind === 'error'
                  ? <CircleAlertIcon aria-hidden="true" />
                  : <CheckCircle2Icon aria-hidden="true" className="text-success" />}
                <AlertDescription className="text-xs">{saveFeedback.message}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}
      </WorkspaceCard>
    </div>
  )
}
