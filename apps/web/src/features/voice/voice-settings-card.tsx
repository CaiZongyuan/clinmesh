import type { SessionContext } from '@clinmesh/contracts/his'
import type { VoiceId } from '@clinmesh/contracts/voice'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Switch } from '@clinmesh/ui/components/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  MicIcon,
  ShieldCheckIcon,
  SquareIcon,
  Trash2Icon,
  Volume2Icon,
} from 'lucide-react'
import { useState } from 'react'
import {
  deleteVoiceCredential,
  getServerCredentialsStatus,
  isDeploymentPolicyAllowedInMatrix,
  runtimeCapabilityQueryKeys,
  saveVoiceCredential,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { WorkspaceCard } from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { useSpeechPlayback } from './use-speech-playback.ts'
import { useVoiceConfig } from './use-voice-config.ts'
import {
  updateVoiceSettings,
  useVoiceSettings,
  type PreferredVoiceSetting,
} from './voice-settings-storage.ts'

const SPEECH_RATE_OPTIONS = [
  { value: '0.85', labelZh: '0.85x（稍慢，清晰）', labelEn: '0.85x (Slower)' },
  { value: '1', labelZh: '1.0x（标准语速）', labelEn: '1.0x (Standard)' },
  { value: '1.15', labelZh: '1.15x（高效）', labelEn: '1.15x (Brisk)' },
  { value: '1.3', labelZh: '1.3x（快速）', labelEn: '1.3x (Fast)' },
] as const

export function VoiceSettingsCard({
  locale,
  session,
}: {
  locale: WorkspaceLocale
  session?: Pick<SessionContext, 'enabledModules'> | null | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const settings = useVoiceSettings()
  const { config, moduleDisabled, policyDisabled } = useVoiceConfig(session)
  const capabilitiesQuery = useRuntimeCapabilities(!moduleDisabled)
  const byokAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'byok-model-keys')

  const [tokenDraft, setTokenDraft] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [credentialFeedback, setCredentialFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null)

  const credentialsQuery = useQuery({
    queryKey: runtimeCapabilityQueryKeys.credentials,
    queryFn: ({ signal }) => getServerCredentialsStatus(signal),
    enabled: !moduleDisabled,
    retry: false,
  })

  const voiceCredential = credentialsQuery.data?.voice

  const saveKeyMutation = useMutation({
    mutationFn: () => saveVoiceCredential({
      apiKey: tokenDraft.trim(),
      ...(settings.workspace.trim().length > 0 ? { workspace: settings.workspace.trim() } : {}),
    }),
    onSuccess: async () => {
      setTokenDraft('')
      setCredentialFeedback({
        kind: 'success',
        message: zh
          ? '百炼 API Key 已加密写入服务端独立凭据文件，浏览器不保存密钥。'
          : 'Bailian API key encrypted and saved on server; nothing stored in browser storage.',
      })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeCapabilityQueryKeys.credentials }),
        queryClient.invalidateQueries({ queryKey: ['voice-config'] }),
        queryClient.invalidateQueries({ queryKey: ['previsit-service-models'] }),
      ])
    },
    onError: (error) => {
      setCredentialFeedback({
        kind: 'error',
        message: error instanceof Error
          ? error.message
          : (zh ? '保存百炼语音密钥失败。' : 'Failed to save Bailian voice key.'),
      })
    },
  })

  const deleteKeyMutation = useMutation({
    mutationFn: () => deleteVoiceCredential(),
    onSuccess: async () => {
      setTokenDraft('')
      setCredentialFeedback({
        kind: 'success',
        message: zh ? '已从服务端凭据文件清除个人百炼语音密钥。' : 'Removed personal Bailian voice key from server store.',
      })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeCapabilityQueryKeys.credentials }),
        queryClient.invalidateQueries({ queryKey: ['voice-config'] }),
        queryClient.invalidateQueries({ queryKey: ['previsit-service-models'] }),
      ])
    },
    onError: (error) => {
      setCredentialFeedback({
        kind: 'error',
        message: error instanceof Error
          ? error.message
          : (zh ? '清除百炼语音密钥失败。' : 'Failed to clear Bailian voice key.'),
      })
    },
  })

  const speech = useSpeechPlayback({
    ttsProvider: config.ttsProvider,
    locale,
    resetKey: 'voice-settings-test',
    policyDisabled,
    browserFallbackAllowed: config.browserFallbackAllowed,
    voices: config.voices,
    ttsOptions: config.ttsOptions,
  })

  if (moduleDisabled) return null

  const voiceItems = [
    {
      value: 'auto',
      label: config.ttsOptions.includes('patient-demographics')
        ? (zh ? '自动按患者性别与年龄匹配（推荐）' : 'Auto-match patient gender & age (Recommended)')
        : (zh ? '使用服务默认音色' : 'Use service default voice'),
    },
    ...config.voices.map(item => ({
      value: item.id,
      label: zh ? item.nameZh : item.nameEn,
    })),
  ]

  const sampleText = zh
    ? '您好医生，语音合成与实时转写已就绪。'
    : 'Hello doctor, speech synthesis and realtime dictation are ready.'

  return (
    <WorkspaceCard
      title={(
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5" id="settings-voice-heading">
            <MicIcon aria-hidden="true" className="size-4" />
            <span>{zh ? '语音交互（识别、合成与浏览器回退）' : 'Voice (Recognition, Playback & Browser Fallback)'}</span>
          </h2>
          {policyDisabled ? (
            <Badge data-testid="voice-policy-disabled-badge" variant="destructive">
              <LockIcon aria-hidden="true" className="size-3" />
              {zh ? '已被部署策略关闭' : 'Closed by deployment policy'}
            </Badge>
          ) : config.sttAvailable || config.ttsAvailable ? (
            <Badge variant="secondary">
              <ShieldCheckIcon aria-hidden="true" className="size-3" />
              {zh ? `服务端能力：识别${config.sttAvailable ? '可用' : '不可用'} · 合成${config.ttsAvailable ? '可用' : '不可用'}` : `Server capabilities: STT ${config.sttAvailable} · TTS ${config.ttsAvailable}`}
            </Badge>
          ) : (
            <Badge variant="outline">
              {config.browserFallbackAllowed
                ? (zh ? '浏览器内置 Web Speech 回退' : 'Browser Web Speech fallback')
                : (zh ? '语音能力尚不可用' : 'Voice capability unavailable')}
            </Badge>
          )}
        </div>
      )}
    >
      <div className="flex flex-col gap-4" data-testid="voice-settings-card">
        {policyDisabled ? (
          <Alert data-testid="voice-policy-disabled-alert" variant="destructive">
            <LockIcon aria-hidden="true" />
            <AlertTitle>{zh ? '云语音与浏览器内置语音识别已被部署策略关闭' : 'Cloud & browser voice closed by deployment policy'}</AlertTitle>
            <AlertDescription className="text-xs">
              {zh
                ? '当前部署策略已关闭云语音（阿里云百炼）与浏览器内置语音识别（SpeechRecognition / speechSynthesis）。如需开启，请由管理员前往「设置 → 模块装配与分层数据包 → 部署策略」调整。'
                : 'Cloud voice (Bailian) and browser speech recognition are closed by deployment policy. Ask an administrator to update Deployment Policy if needed.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {!config.browserFallbackAllowed && (config.sttAvailable || config.ttsAvailable) ? (
          <Alert data-testid="voice-browser-fallback-disabled">
            <LockIcon aria-hidden="true" />
            <AlertDescription className="text-xs">
              {zh ? '浏览器语音回退已关闭；识别与播放仅使用当前可用的服务端能力。' : 'Browser voice fallback is closed; recognition and playback use available server capabilities.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {!byokAllowed ? (
          <Alert data-testid="voice-byok-policy-disabled-alert">
            <LockIcon aria-hidden="true" />
            <AlertDescription className="text-xs">
              {zh
                ? '自带模型密钥（BYOK）已被部署策略关闭，个人百炼 API Key 录入已禁用。'
                : 'BYOK model/voice keys are closed by deployment policy.'}
            </AlertDescription>
          </Alert>
        ) : null}

        <FieldSet className="rounded-md border bg-muted/20 p-3" disabled={policyDisabled}>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <FieldLabel htmlFor="voice-auto-speak-switch">
                {zh ? '问诊时自动朗读患者回复' : 'Auto-speak patient replies'}
              </FieldLabel>
              <FieldDescription>
                {zh
                  ? '开启后，门诊问诊收到新的患者回复会自动语音播报；医生开口说话或按住说话时将自动打断（Barge-in）。'
                  : 'Automatically reads newly received patient replies during consultation, with automatic barge-in when the clinician starts speaking.'}
              </FieldDescription>
            </div>
            <Switch
              aria-label={zh ? '问诊时自动朗读患者回复' : 'Auto-speak patient replies'}
              checked={settings.autoSpeakPatient}
              disabled={policyDisabled}
              id="voice-auto-speak-switch"
              onCheckedChange={(checked) => {
                updateVoiceSettings(current => ({ ...current, autoSpeakPatient: checked }))
              }}
            />
          </div>
        </FieldSet>

        <FieldGroup className="gap-3">
          <Field data-agent-hidden="" data-testid="voice-credential-form">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FieldLabel htmlFor="voice-bailian-token-input">
                {zh ? '阿里云百炼 API Key（服务端加密存储，可选 BYOK）' : 'Alibaba Bailian API Key (Server Encrypted, optional BYOK)'}
              </FieldLabel>
              {voiceCredential?.configured ? (
                <Badge className="font-mono text-[11px]" data-testid="voice-server-credential-badge" variant="secondary">
                  <ShieldCheckIcon aria-hidden="true" className="size-3" />
                  {zh ? `服务端已加密保存 ${voiceCredential.keyPreview ?? ''}` : `Encrypted on server ${voiceCredential.keyPreview ?? ''}`}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                className="min-w-[14rem] flex-1"
                data-agent-hidden=""
                data-agent-secret=""
                disabled={!config.browserFallbackAllowed || !byokAllowed || saveKeyMutation.isPending}
                id="voice-bailian-token-input"
                onChange={(event) => {
                  setTokenDraft(event.currentTarget.value)
                  setCredentialFeedback(null)
                }}
                placeholder={voiceCredential?.configured
                  ? (zh ? '输入新密钥以覆盖服务端加密凭据（浏览器不留存明文）' : 'Enter a new key to replace the server-stored key')
                  : config.serverTokenConfigured
                    ? (zh ? '服务端已配置 BAILIAN_TOKEN；输入后提交可保存个人加密覆盖密钥' : 'Server BAILIAN_TOKEN is configured; submit here to save a personal override')
                    : (zh ? 'sk-...（提交后加密保存至服务端独立凭据文件）' : 'sk-... (encrypted and stored on the server)')}
                spellCheck={false}
                type={showToken ? 'text' : 'password'}
                value={tokenDraft}
              />
              <Button
                aria-label={showToken
                  ? (zh ? '隐藏百炼 API Key' : 'Hide Bailian API key')
                  : (zh ? '显示百炼 API Key' : 'Show Bailian API key')}
                aria-pressed={showToken}
                data-agent-hidden=""
                disabled={!config.browserFallbackAllowed || !byokAllowed}
                onClick={() => setShowToken(prev => !prev)}
                size="icon"
                type="button"
                variant="outline"
              >
                {showToken ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
              </Button>
              <Button
                data-agent-confirm={zh ? '确认将百炼语音 API Key 加密保存到服务端' : 'Confirm encrypting and saving Bailian voice API key to server'}
                data-agent-hidden=""
                data-testid="voice-save-credential-btn"
                disabled={!config.browserFallbackAllowed || !byokAllowed || tokenDraft.trim().length === 0 || saveKeyMutation.isPending}
                onClick={() => saveKeyMutation.mutate()}
                size="sm"
                type="button"
                variant="secondary"
              >
                {saveKeyMutation.isPending
                  ? (zh ? '保存中…' : 'Saving…')
                  : (zh ? '加密保存到服务端' : 'Save to Server')}
              </Button>
              {voiceCredential?.configured ? (
                <Button
                  data-agent-confirm={zh ? '确认清除服务端已保存的百炼语音 API Key' : 'Confirm clearing stored Bailian voice API key from server'}
                  data-agent-hidden=""
                  data-testid="voice-delete-credential-btn"
                  disabled={deleteKeyMutation.isPending}
                  onClick={() => deleteKeyMutation.mutate()}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '清除密钥' : 'Clear'}</span>
                </Button>
              ) : null}
            </div>
            <FieldDescription>
              {zh
                ? '密钥提交后经 AES-256-GCM 加密写入服务端独立凭据文件，绝不保存在浏览器 localStorage / sessionStorage、SQLite 或日志中。'
                : 'Keys are encrypted (AES-256-GCM) into a dedicated server-side credential file and are never saved in browser storage, SQLite, or logs.'}
            </FieldDescription>
          </Field>

          {credentialFeedback !== null ? (
            <Alert variant={credentialFeedback.kind === 'error' ? 'destructive' : 'default'}>
              {credentialFeedback.kind === 'error'
                ? <CircleAlertIcon aria-hidden="true" />
                : <CheckCircle2Icon aria-hidden="true" className="text-success" />}
              <AlertDescription className="text-xs">{credentialFeedback.message}</AlertDescription>
            </Alert>
          ) : null}

          <Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FieldLabel htmlFor="voice-bailian-workspace-input">
                {zh ? '百炼业务空间 ID（可选，X-DashScope-WorkSpace）' : 'Bailian Workspace ID (Optional)'}
              </FieldLabel>
              {settings.workspace.length > 0 ? (
                <Button
                  onClick={() => updateVoiceSettings(current => ({ ...current, workspace: '' }))}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon aria-hidden="true" className="size-3.5" />
                  {zh ? '清除本地业务空间' : 'Clear local workspace'}
                </Button>
              ) : null}
            </div>
            <Input
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              disabled={!config.browserFallbackAllowed || !byokAllowed}
              id="voice-bailian-workspace-input"
              onChange={(event) => {
                const nextValue = event.currentTarget.value
                updateVoiceSettings(current => ({ ...current, workspace: nextValue }))
              }}
              placeholder={zh ? '默认主空间可留空' : 'Leave empty for default workspace'}
              spellCheck={false}
              value={settings.workspace}
            />
          </Field>

          <div className="grid gap-3 md:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="voice-preferred-speaker-select">
                {zh ? '患者合成音色' : 'Patient TTS Voice'}
              </FieldLabel>
              <WorkspaceSelect
                disabled={policyDisabled || config.ttsProvider !== 'server'}
                id="voice-preferred-speaker-select"
                items={voiceItems}
                onValueChange={(value) => {
                  if (value !== null) {
                    updateVoiceSettings(current => ({
                      ...current,
                      preferredVoice: value as PreferredVoiceSetting,
                    }))
                  }
                }}
                value={config.voices.some(voice => voice.id === settings.preferredVoice) ? settings.preferredVoice : 'auto'}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="voice-speech-rate-select">
                {zh ? '朗读语速' : 'Speech Rate'}
              </FieldLabel>
              <WorkspaceSelect
                disabled={policyDisabled || (config.ttsProvider === 'server' && !config.ttsOptions.includes('rate'))}
                id="voice-speech-rate-select"
                items={SPEECH_RATE_OPTIONS.map(item => ({
                  value: item.value,
                  label: zh ? item.labelZh : item.labelEn,
                }))}
                onValueChange={(value) => {
                  const parsed = Number(value)
                  if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2) {
                    updateVoiceSettings(current => ({ ...current, speechRate: parsed }))
                  }
                }}
                value={config.ttsProvider === 'server' && !config.ttsOptions.includes('rate') ? '1' : String(settings.speechRate)}
              />
              {config.ttsProvider === 'server' && !config.ttsOptions.includes('rate') ? (
                <FieldDescription>{zh ? '当前合成服务使用默认语速，不支持调整。' : 'This speech service uses its default rate.'}</FieldDescription>
              ) : null}
            </Field>
          </div>
        </FieldGroup>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="voice-test-tts-btn"
            disabled={policyDisabled || config.ttsProvider === 'unavailable'}
            onClick={() => {
              void speech.toggleSpeak('voice-settings-sample', sampleText, {
                voice: settings.preferredVoice === 'auto' ? undefined : settings.preferredVoice as VoiceId,
                rate: settings.speechRate,
              })
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {speech.isSpeaking
              ? <SquareIcon aria-hidden="true" className="size-3.5 fill-current" data-icon="inline-start" />
              : <Volume2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />}
            {speech.isSpeaking
              ? (zh ? '停止试听' : 'Stop preview')
              : (zh ? '试听语音合成' : 'Test speech playback')}
          </Button>
          <span className="text-xs text-muted-foreground">
            {policyDisabled
              ? (zh ? '当前状态：已被部署策略关闭' : 'Status: Closed by deployment policy')
              : (zh
                  ? `当前引擎：识别 ${config.sttProvider} · 合成 ${config.ttsProvider}`
                  : `Active engines: STT ${config.sttProvider} · TTS ${config.ttsProvider}`)}
          </span>
        </div>

        {speech.error !== null ? (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertDescription className="text-xs">{speech.error}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </WorkspaceCard>
  )
}
