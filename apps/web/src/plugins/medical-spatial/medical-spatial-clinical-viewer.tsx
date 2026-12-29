import type { MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { AlertTriangleIcon, LoaderCircleIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MedicalSpatialClinicalViewerProps } from '../../shell/plugin-contracts.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import {
  createMedicalSpatialStudySession,
  releaseMedicalSpatialLease,
} from './medical-spatial-api.ts'
import { MedicalSpatialFrame } from './medical-spatial-frame.tsx'

interface BoundClinicalSession {
  readonly generation: number
  readonly session: MedicalSpatialSessionResponse
}

/**
 * 临床放射只读三维 MPR 阅片容器：
 * - 硬编码 `readOnly = true`，永不允许编辑或写入；
 * - 绑定单调递增授权代次 `generation` 与 `scopeKey + studyId`，切病例/切岗/Epoch 变更/关窗/退登时立即中止在途请求并销毁旧 iframe 与租约；
 * - 仅在当前活跃挂载收到校验通过的真实 `frameShown` 时触发一次 `onFrameShown()`，彻底隔离迟到事件。
 */
export function MedicalSpatialClinicalViewer({
  locale,
  studyId,
  scopeKey,
  onFrameShown,
  onFallbackTo2d,
  onStatusChange,
}: MedicalSpatialClinicalViewerProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)

  const [boundSession, setBoundSession] = useState<BoundClinicalSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)

  const generationRef = useRef(0)
  const firedGenerationRef = useRef<number | null>(null)
  const callbacksRef = useRef({ onFrameShown, onStatusChange })
  callbacksRef.current = { onFrameShown, onStatusChange }

  useEffect(() => {
    const currentGeneration = generationRef.current + 1
    generationRef.current = currentGeneration
    firedGenerationRef.current = null

    const controller = new AbortController()

    setBoundSession(null)
    setErrorMessage(null)
    setLoading(true)
    callbacksRef.current.onStatusChange?.('loading')

    void createMedicalSpatialStudySession(studyId, { signal: controller.signal })
      .then((created) => {
        if (controller.signal.aborted || generationRef.current !== currentGeneration) {
          void releaseMedicalSpatialLease(created.leaseId, { keepalive: true }).catch(() => undefined)
          return
        }
        // Hard fail-closed assertion: clinical viewer never accepts a writable session.
        if (!created.readOnly) {
          void releaseMedicalSpatialLease(created.leaseId, { keepalive: true }).catch(() => undefined)
          setErrorMessage(zh ? '三维阅片会话未处于只读模式，已拒绝加载。' : 'Refused non-read-only clinical 3D session.')
          setLoading(false)
          callbacksRef.current.onStatusChange?.('failed')
          return
        }
        setBoundSession({ generation: currentGeneration, session: created })
        setLoading(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || generationRef.current !== currentGeneration) {
          return
        }
        setBoundSession(null)
        setLoading(false)
        const normalizedError = error instanceof Error ? error : new Error(String(error))
        setErrorMessage(getWorkspaceErrorMessage(normalizedError, messages))
        callbacksRef.current.onStatusChange?.('degraded')
      })

    return () => {
      // Advance generation immediately so any late frameShown or in-flight response is dropped.
      generationRef.current += 1
      controller.abort()
    }
  }, [messages, retryNonce, scopeKey, studyId, zh])

  const handleFrameShown = useCallback((expectedGeneration: number) => {
    if (generationRef.current !== expectedGeneration) return
    if (firedGenerationRef.current === expectedGeneration) return
    firedGenerationRef.current = expectedGeneration
    callbacksRef.current.onStatusChange?.('ready')
    callbacksRef.current.onFrameShown?.()
  }, [])

  const handleRetry = useCallback(() => {
    setRetryNonce(current => current + 1)
  }, [])

  if (loading) {
    return (
      <div
        className="flex h-64 flex-col items-center justify-center gap-2 rounded-lg border bg-muted/20 p-6 text-sm text-muted-foreground"
        data-testid="medical-spatial-clinical-loading"
        role="status"
      >
        <LoaderCircleIcon aria-hidden="true" className="size-5 animate-spin" />
        <span>
          {zh
            ? '正在核验影像权限并建立只读三维 MPR 阅片会话…'
            : 'Verifying study permissions and initializing read-only 3D MPR session…'}
        </span>
      </div>
    )
  }

  if (errorMessage !== null || boundSession === null) {
    return (
      <Alert data-testid="medical-spatial-clinical-unavailable" variant="destructive">
        <AlertTriangleIcon aria-hidden="true" />
        <AlertTitle>
          {zh ? '三维 MPR（只读）暂不可用' : '3D MPR (Read-only) is currently unavailable'}
        </AlertTitle>
        <AlertDescription className="mt-2 flex flex-col gap-2 text-xs">
          <p>{errorMessage ?? (zh ? '报告全文仍可阅读；成功显示影像首帧后才能确认已阅。' : 'The text report remains readable; an image frame must display before acknowledgement.')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={handleRetry} size="xs" type="button" variant="outline">
              {zh ? '重试三维阅片' : 'Retry 3D MPR'}
            </Button>
            {onFallbackTo2d !== undefined ? (
              <Button
                data-testid="medical-spatial-fallback-2d-btn"
                onClick={onFallbackTo2d}
                size="xs"
                type="button"
                variant="secondary"
              >
                {zh ? '切回 2D 常规阅片' : 'Switch back to 2D viewer'}
              </Button>
            ) : null}
          </div>
        </AlertDescription>
      </Alert>
    )
  }

  const boundGen = boundSession.generation
  return (
    <MedicalSpatialFrame
      heightClassName="h-[min(72vh,720px)]"
      key={`${scopeKey}:${studyId}:${boundSession.session.leaseId}`}
      locale={locale}
      onFrameShown={() => handleFrameShown(boundGen)}
      onRetry={handleRetry}
      readOnly
      session={boundSession.session}
      testId="medical-spatial-clinical-frame"
      title={zh ? '胸部 CT 三维 MPR（只读）' : 'Chest CT 3D MPR (Read-only)'}
    />
  )
}
