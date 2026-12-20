import {
  STAFF_PASSWORD_MAX_LENGTH,
  STAFF_PASSWORD_MIN_LENGTH,
  type StaffActivationCompleteResponse,
} from '@clinmesh/contracts/staff-accounts'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@clinmesh/ui/components/card'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { useMutation } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  KeyRoundIcon,
  LogInIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import clinmeshWordmarkUrl from '../assets/clinmesh-wordmark.webp'
import { completeStaffActivation } from './api-client.ts'
import { useWebPreferences } from './preferences-context.tsx'
import { getWorkspaceErrorMessage } from './workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from './workspace-i18n.ts'

function readInitialActivationCodeFromLocation(): { readonly code: string; readonly hasUrlCode: boolean } {
  if (typeof window === 'undefined') return { code: '', hasUrlCode: false }
  try {
    const rawHash = window.location.hash.startsWith('#')
      ? window.location.hash.slice(1)
      : window.location.hash
    const hashCode = new URLSearchParams(rawHash).get('code')?.trim() ?? ''
    if (hashCode.length > 0) {
      return { code: hashCode, hasUrlCode: true }
    }
    // 向下兼容旧版查询参数链接，仅读取一次并在挂载后立即从地址栏擦除。
    const queryCode = new URLSearchParams(window.location.search).get('code')?.trim() ?? ''
    if (queryCode.length > 0) {
      return { code: queryCode, hasUrlCode: true }
    }
    return { code: '', hasUrlCode: false }
  } catch {
    return { code: '', hasUrlCode: false }
  }
}

type ActivationInvalidField = 'code' | 'password' | 'confirmPassword' | null

function inferServerErrorField(error: unknown): ActivationInvalidField {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  const code = (error as { code?: unknown }).code
  if (code === 'ACTIVATION_CODE_INVALID' || code === 'ACTIVATION_CODE_EXPIRED') return 'code'
  if (code === 'PASSWORD_TOO_SHORT' || code === 'PASSWORD_TOO_LONG') return 'password'
  return null
}

export function StaffActivationPage({
  locale: explicitLocale,
}: {
  locale?: WorkspaceLocale
} = {}): React.JSX.Element {
  const { preferences } = useWebPreferences()
  const locale = explicitLocale ?? preferences.locale
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const navigate = useNavigate()

  const [initialLocationState] = useState(readInitialActivationCodeFromLocation)
  const [activationCode, setActivationCode] = useState(initialLocationState.code)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [clientError, setClientError] = useState<string | null>(null)
  const [invalidField, setInvalidField] = useState<ActivationInvalidField>(null)
  const [activatedResult, setActivatedResult] = useState<StaffActivationCompleteResponse | null>(null)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    if (!initialLocationState.hasUrlCode || typeof window === 'undefined') return
    try {
      window.history.replaceState(null, '', window.location.pathname)
    } catch {
      // Ignore history API restrictions in embedded environments.
    }
  }, [initialLocationState.hasUrlCode])

  const activationMutation = useMutation({
    mutationFn: () => completeStaffActivation({
      activationCode: activationCode.trim(),
      password,
    }),
    onSuccess: (result) => {
      setClientError(null)
      setInvalidField(null)
      setActivatedResult(result)
      setActivationCode('')
      setPassword('')
      setConfirmPassword('')
    },
  })

  const activeInvalidField = invalidField ?? (activationMutation.isError ? inferServerErrorField(activationMutation.error) : null)

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setClientError(null)
    setInvalidField(null)
    const trimmedCode = activationCode.trim()
    if (trimmedCode.length === 0) {
      setInvalidField('code')
      setClientError(zh ? '请输入管理员交付的一次性激活码。' : 'Enter the one-time activation code provided by your administrator.')
      return
    }
    if (password.length < STAFF_PASSWORD_MIN_LENGTH) {
      setInvalidField('password')
      setClientError(messages.passwordTooShortDescription)
      return
    }
    if (password.length > STAFF_PASSWORD_MAX_LENGTH) {
      setInvalidField('password')
      setClientError(messages.passwordTooLongDescription)
      return
    }
    if (password !== confirmPassword) {
      setInvalidField('confirmPassword')
      setClientError(zh ? '两次输入的密码不一致，请重新核对。' : 'The two password entries do not match.')
      return
    }
    activationMutation.mutate()
  }

  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-3 flex min-w-0 flex-col items-center gap-2 text-center">
            <div className="flex w-full items-center justify-center gap-3 rounded-md border border-border bg-card px-3 py-2">
              <img alt={messages.logoAlt} className="size-12 shrink-0" src={clinmeshMarkUrl} />
              <img alt="Clinmesh" className="h-auto max-h-8 min-w-0 max-w-40" src={clinmeshWordmarkUrl} />
            </div>
            <div>
              <div className="text-sm font-semibold">{messages.appName}</div>
              <div className="text-xs text-muted-foreground">{messages.productTagline}</div>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <CardTitle aria-level={1} role="heading">
              {zh ? '职工账号首次激活' : 'Activate Staff Account'}
            </CardTitle>
            <Badge variant="secondary">
              <KeyRoundIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '24 小时单次有效' : '24h single-use'}</span>
            </Badge>
          </div>
          <CardDescription>
            {zh
              ? '输入管理员交付的一次性激活码，并自行设置登录密码（至少 12 位，不限制字符类型）。管理员无法查看您的密码。'
              : 'Enter the one-time activation code issued by your administrator and set your own password (at least 12 characters, no character-class restrictions).'}
          </CardDescription>
        </CardHeader>

        <CardContent>
          {activatedResult !== null ? (
            <div className="flex flex-col gap-4" data-testid="staff-activation-success">
              <Alert role="status">
                <CheckCircle2Icon aria-hidden="true" />
                <AlertTitle>{zh ? '账号激活成功' : 'Account Activated'}</AlertTitle>
                <AlertDescription>
                  {zh
                    ? `已完成 ${activatedResult.displayName}（${activatedResult.email}）的密码设置与账号激活，已绑定 ${activatedResult.roles.length} 项岗位权限，现在可以返回登录页登录系统。`
                    : `Activation completed for ${activatedResult.displayName} (${activatedResult.email}) with ${activatedResult.roles.length} role binding(s). You can now sign in.`}
                </AlertDescription>
              </Alert>
              <Button
                className="w-full"
                onClick={() => void navigate({ to: '/' })}
                type="button"
              >
                <LogInIcon data-icon="inline-start" />
                {zh ? '前往登录页' : 'Proceed to Sign In'}
              </Button>
            </div>
          ) : (
            <form id="clinmesh-staff-activate" noValidate onSubmit={handleSubmit}>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="staff-activation-code">
                    {zh ? '一次性激活码' : 'One-Time Activation Code'}
                  </FieldLabel>
                  <Input
                    aria-invalid={activeInvalidField === 'code' || undefined}
                    autoComplete="off"
                    data-agent-secret=""
                    id="staff-activation-code"
                    onChange={(event) => {
                      setActivationCode(event.currentTarget.value)
                      if (invalidField === 'code') setInvalidField(null)
                    }}
                    placeholder={zh ? '例如 cmact_...' : 'e.g. cmact_...'}
                    required
                    spellCheck={false}
                    type="text"
                    value={activationCode}
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="staff-activation-password">
                    {zh ? '设置登录密码' : 'New Password'}
                  </FieldLabel>
                  <Input
                    aria-invalid={activeInvalidField === 'password' || undefined}
                    autoComplete="new-password"
                    data-agent-secret=""
                    id="staff-activation-password"
                    minLength={STAFF_PASSWORD_MIN_LENGTH}
                    maxLength={STAFF_PASSWORD_MAX_LENGTH}
                    onChange={(event) => {
                      setPassword(event.currentTarget.value)
                      if (invalidField === 'password') setInvalidField(null)
                    }}
                    placeholder={zh ? '至少 12 位（不限字符类别）' : 'At least 12 characters'}
                    required
                    type="password"
                    value={password}
                  />
                  <p className="text-xs text-muted-foreground">
                    {zh
                      ? `密码长度须在 ${STAFF_PASSWORD_MIN_LENGTH}–${STAFF_PASSWORD_MAX_LENGTH} 位之间，不强制大小写或特殊符号。`
                      : `Use ${STAFF_PASSWORD_MIN_LENGTH}–${STAFF_PASSWORD_MAX_LENGTH} characters; no character-class restrictions apply.`}
                  </p>
                </Field>

                <Field>
                  <FieldLabel htmlFor="staff-activation-password-confirm">
                    {zh ? '确认登录密码' : 'Confirm Password'}
                  </FieldLabel>
                  <Input
                    aria-invalid={activeInvalidField === 'confirmPassword' || undefined}
                    autoComplete="new-password"
                    data-agent-secret=""
                    id="staff-activation-password-confirm"
                    minLength={STAFF_PASSWORD_MIN_LENGTH}
                    maxLength={STAFF_PASSWORD_MAX_LENGTH}
                    onChange={(event) => {
                      setConfirmPassword(event.currentTarget.value)
                      if (invalidField === 'confirmPassword') setInvalidField(null)
                    }}
                    required
                    type="password"
                    value={confirmPassword}
                  />
                </Field>

                {clientError !== null ? (
                  <Alert role="alert" variant="destructive">
                    <CircleAlertIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '请检查输入' : 'Check Input'}</AlertTitle>
                    <AlertDescription>{clientError}</AlertDescription>
                  </Alert>
                ) : null}

                {activationMutation.isError ? (
                  <Alert role="alert" variant="destructive">
                    <CircleAlertIcon aria-hidden="true" />
                    <AlertTitle>{zh ? '激活失败' : 'Activation Failed'}</AlertTitle>
                    <AlertDescription>
                      {getWorkspaceErrorMessage(activationMutation.error, messages)}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </FieldGroup>
            </form>
          )}
        </CardContent>

        {activatedResult === null ? (
          <CardFooter className="flex items-center justify-between gap-2">
            <Button
              onClick={() => void navigate({ to: '/' })}
              size="sm"
              type="button"
              variant="ghost"
            >
              <ArrowLeftIcon data-icon="inline-start" />
              {zh ? '返回登录' : 'Back to Sign In'}
            </Button>
            <Button
              disabled={activationMutation.isPending}
              form="clinmesh-staff-activate"
              type="submit"
            >
              <KeyRoundIcon data-icon="inline-start" />
              {activationMutation.isPending
                ? (zh ? '正在激活…' : 'Activating…')
                : (zh ? '设置密码并完成激活' : 'Set Password & Activate')}
            </Button>
          </CardFooter>
        ) : null}
      </Card>
    </main>
  )
}
