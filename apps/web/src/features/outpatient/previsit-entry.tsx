import type { PrevisitQueueBadge } from '@clinmesh/contracts/patient-channel'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { useMutation } from '@tanstack/react-query'
import { CheckIcon, CopyIcon, QrCodeIcon, RefreshCwIcon, ShieldAlertIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { issuePatientChannelEntry, newIdempotencyKey } from '../../shell/api-client.ts'
import { patientEntryQr } from '../../shell/patient-entry-qr.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

interface IssuedEntrySnapshot {
  entryPath: string
  entryUrl?: string | undefined
  expiresAt: string
  registrationId: string
  sessionId: string
}

function buildEntryUrl(entryPath: string, serverEntryUrl?: string): string {
  if (serverEntryUrl !== undefined && serverEntryUrl.length > 0) return serverEntryUrl
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  if (origin === '' || origin === 'null') return entryPath
  return new URL(entryPath, origin).toString()
}

function isLoopbackUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

function buildQrPathData(matrix: readonly (readonly number[])[]): string {
  const commands: string[] = []
  for (let y = 0; y < matrix.length; y += 1) {
    const row = matrix[y]!
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === 1) {
        commands.push(`M${x} ${y}h1v1h-1z`)
      }
    }
  }
  return commands.join('')
}

function PrevisitQrCodeSvg({ label, link }: { label: string; link: string }): React.JSX.Element {
  const { size, pathData } = useMemo(() => {
    const matrix = patientEntryQr(link)
    return {
      size: matrix.length,
      pathData: buildQrPathData(matrix),
    }
  }, [link])

  if (size === 0) {
    return (
      <div className="mx-auto flex size-44 items-center justify-center rounded-lg border bg-muted/40 p-3 text-center text-xs text-muted-foreground">
        {label}
      </div>
    )
  }

  return (
    <svg
      aria-label={label}
      className="mx-auto size-44 rounded-lg border bg-background p-2"
      role="img"
      viewBox={`-2 -2 ${size + 4} ${size + 4}`}
    >
      <rect fill="white" height={size + 4} width={size + 4} x={-2} y={-2} />
      <path d={pathData} fill="black" />
    </svg>
  )
}

export function PrevisitStatusBadge({
  compact = false,
  locale,
  previsit,
}: {
  compact?: boolean | undefined
  locale: WorkspaceLocale
  previsit: PrevisitQueueBadge | undefined
}): React.JSX.Element | null {
  if (previsit === undefined) return null
  const text = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  const compactClass = compact ? 'h-4.5 px-1.5 py-0 text-[11px] leading-none' : 'w-fit'

  if (previsit.hasRedFlags) {
    return (
      <Badge
        className={compactClass}
        title={previsit.redFlags.join('、')}
        variant="destructive"
      >
        <ShieldAlertIcon aria-hidden="true" className="size-3" />
        {compact ? text('诊前红旗', 'Red flag') : text(`诊前红旗 · ${previsit.redFlags.join('、')}`, `Red flag · ${previsit.redFlags.join(', ')}`)}
      </Badge>
    )
  }

  const respondentSuffix = compact
    ? ''
    : previsit.respondent === 'self'
      ? text(' · 本人', ' · Self')
      : previsit.respondent === 'family'
        ? text(' · 家属', ' · Family')
        : ''

  if (previsit.status === 'submitted' || previsit.status === 'bound') {
    return (
      <Badge className={compactClass} variant="secondary">
        {compact ? text('预问诊', 'Previsit') : text('预问诊已提交', 'Previsit submitted')}{respondentSuffix}
      </Badge>
    )
  }
  if (previsit.status === 'active') {
    return (
      <Badge className={compactClass} variant="outline">
        {compact ? text('填报中', 'Filling') : text('已扫码填报中', 'Scan active')}
      </Badge>
    )
  }
  return (
    <Badge className={compactClass} variant="outline">
      {text('预问诊已过期', 'Previsit expired')}
    </Badge>
  )
}

export function PrevisitEntry({
  disabled = false,
  label,
  locale,
  onIssued,
  patientName,
  previsit,
  registrationId,
}: {
  disabled?: boolean | undefined
  label?: string | undefined
  locale: WorkspaceLocale
  onIssued?: (() => void) | undefined
  patientName: string
  previsit?: PrevisitQueueBadge | undefined
  registrationId: string
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const text = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  const [open, setOpen] = useState(false)
  const [copiedUrl, setCopiedUrl] = useState<string>()
  const [issued, setIssued] = useState<IssuedEntrySnapshot>()

  const currentIssued = issued?.registrationId === registrationId ? issued : undefined
  const canConfirmReissue = previsit?.status === 'active' || previsit?.status === 'submitted' || currentIssued !== undefined

  const issue = useMutation({
    mutationFn: () => issuePatientChannelEntry(
      { scopeKind: 'previsit', scopeId: registrationId },
      newIdempotencyKey(),
    ),
    onSuccess: response => {
      if (response.entryPath === undefined) return
      setCopiedUrl(undefined)
      setIssued({
        entryPath: response.entryPath,
        entryUrl: response.entryUrl,
        expiresAt: response.data.expiresAt,
        registrationId,
        sessionId: response.data.sessionId,
      })
      onIssued?.()
    },
  })

  const entryUrl = currentIssued !== undefined
    ? buildEntryUrl(currentIssued.entryPath, currentIssued.entryUrl)
    : undefined
  const copied = entryUrl !== undefined && copiedUrl === entryUrl
  const loopbackWarning = entryUrl !== undefined && isLoopbackUrl(entryUrl)

  const handleOpenDialog = () => {
    setOpen(true)
    if (currentIssued === undefined && !issue.isPending) {
      issue.mutate()
    }
  }

  const handleCopy = async () => {
    if (entryUrl === undefined) return
    try {
      await globalThis.navigator?.clipboard?.writeText(entryUrl)
      setCopiedUrl(entryUrl)
    } catch {
      // Clipboard API may be unavailable in insecure contexts; manual selection stays available.
    }
  }

  return (
    <>
      <Button
        data-agent-hidden=""
        disabled={disabled}
        onClick={handleOpenDialog}
        size="sm"
        type="button"
        variant="outline"
      >
        <QrCodeIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
        {label ?? (canConfirmReissue ? text('查看/重签预问诊码', 'Previsit QR') : text('签发预问诊码', 'Issue previsit QR'))}
      </Button>

      <Dialog onOpenChange={setOpen} open={open} pending={issue.isPending}>
        <DialogContent className="sm:max-w-md" data-agent-hidden="">
          <DialogHeader>
            <DialogTitle>{text('诊前预问诊二维码', 'Previsit Intake QR Code')}</DialogTitle>
            <DialogDescription>
              {text(
                `患者「${patientName}」手机扫码后免登录填写诊前信息；每次重新签发都会立即作废旧二维码。`,
                `Patient "${patientName}" can scan with a mobile browser without signing in. Re-issuing immediately revokes any previous QR code.`,
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3 px-4 py-3" data-agent-secret="">
            {issue.isPending ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                <Spinner />
                <span>{text('正在签发一次性扫码凭证…', 'Issuing one-time QR session…')}</span>
              </div>
            ) : null}

            {issue.isError ? (
              <Alert variant="destructive">
                <AlertTitle>{text('二维码签发失败', 'Could not issue QR code')}</AlertTitle>
                <AlertDescription>{getWorkspaceErrorMessage(issue.error, messages)}</AlertDescription>
              </Alert>
            ) : null}

            {!issue.isPending && entryUrl !== undefined && currentIssued !== undefined ? (
              <>
                <PrevisitQrCodeSvg
                  label={text(`患者 ${patientName} 诊前预问诊二维码`, `Previsit QR code for ${patientName}`)}
                  link={entryUrl}
                />
                <p className="text-center text-xs text-muted-foreground tabular-nums">
                  {text(
                    `有效期至 ${formatShanghaiMinute(currentIssued.expiresAt)}（接诊或退号后自动失效）`,
                    `Valid until ${formatShanghaiMinute(currentIssued.expiresAt)} (revoked on accept/cancel)`,
                  )}
                </p>
                {loopbackWarning ? (
                  <p className="rounded-md border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                    {text(
                      '当前链接指向本机地址（localhost/127.0.0.1），手机真机扫码请通过局域网启动（pnpm dev:lan）或配置 CLINMESH_PUBLIC_ORIGIN。',
                      'This link points to localhost; use pnpm dev:lan or configure CLINMESH_PUBLIC_ORIGIN for mobile scanning.',
                    )}
                  </p>
                ) : null}
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={text('一次性预问诊链接', 'One-time previsit link')}
                    className="font-mono text-xs"
                    data-agent-secret=""
                    readOnly
                    value={entryUrl}
                  />
                  <Button
                    disabled={entryUrl === undefined}
                    onClick={() => { void handleCopy() }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {copied
                      ? <CheckIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
                      : <CopyIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />}
                    {copied ? text('已复制', 'Copied') : text('复制', 'Copy')}
                  </Button>
                </div>
              </>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              disabled={issue.isPending}
              onClick={() => { issue.mutate() }}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {text('重新签发（作废旧码）', 'Re-issue (revoke previous)')}
            </Button>
            <DialogClose render={<Button size="sm" type="button" />}>
              {text('完成', 'Done')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
