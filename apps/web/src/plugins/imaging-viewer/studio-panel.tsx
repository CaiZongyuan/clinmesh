import { studioSessionSchema } from '@clinmesh/contracts/imaging'
import { Button } from '@clinmesh/ui/components/button'
import { z } from 'zod'
import { ArrowLeft } from 'lucide-react'
import { useState, type ComponentType } from 'react'
import { bindMedicalTools } from '../../shell/ui-agent-bridge.ts'
import { apiMutation } from '../../shell/api-transport.ts'

const endpoint = '/api/sim/v1/imaging/studio'
async function connect(signal: AbortSignal) {
  // Let an in-flight acquisition finish so an early close can still release its lease.
  const { leaseId, ...session } = await apiMutation(endpoint, studioSessionSchema, {})
  const release = () => {
    void apiMutation(endpoint, z.object({ released: z.boolean() }), { release: leaseId }, { keepalive: true }).catch(() => undefined)
  }
  if (signal.aborted) release()
  else signal.addEventListener('abort', release, { once: true })
  return session
}

type Status = 'loading' | 'ready' | 'failed'
type Props = {
  connect: typeof connect
  files: File[] | undefined
  permissions: string[]
  onStatus(status: Status): void
  onDirty(value: boolean): void
  onTools: typeof bindMedicalTools
  className: string
}
const [host] = Object.values(import.meta.glob<{ MedicalSpatial: ComponentType<Props> }>(
  '../../../.medical-spatial/react.js', { eager: true },
))
const Workstation = host?.MedicalSpatial

export default function StudioPanel({
  zh,
  close,
  files,
}: {
  files: File[] | undefined
  zh: boolean
  close(): void
}) {
  const [status, update] = useState<Status>(Workstation ? 'loading' : 'failed')
  const [dirty, mark] = useState(false)
  return (
    <section className="flex h-full min-h-0 flex-col gap-1" data-agent-hidden="">
      <div className="flex flex-wrap items-center gap-3 border-b p-2 text-xs">
        <Button size="sm" variant="outline" disabled={dirty} onClick={close}>
          <ArrowLeft />
          {zh ? '返回阅片' : 'Back to viewer'}
        </Button>
        <strong>Medical Spatial Studio</strong>
        <span>
          {files
            ? zh
              ? '确认导入后保存到本机研究项目'
              : 'Confirm import to save in the local project'
            : zh
              ? '初始案例为合成 CT · 导入自己的数据请点「返回项目」→「流式上传并导入 CT / 分割」'
              : 'Synthetic CT · Use Back to project to import CT and masks'}
        </span>
        <span role="status" className="text-muted-foreground">
          {dirty
            ? zh
              ? '正在保存标注…'
              : 'Saving edits…'
            : status === 'loading'
              ? zh
                ? '打开中…'
                : 'Opening…'
              : null}
        </span>
        {status === 'failed' && (
          <span role="alert">
            {zh
              ? '连接失败，请检查本地 Studio 服务并重新进入。'
              : 'Check the local Studio service and reopen.'}
          </span>
        )}
      </div>
      {Workstation && <Workstation className="w-full flex-1" connect={connect} files={files}
        permissions={['read', 'navigate']} onStatus={update} onDirty={mark} onTools={bindMedicalTools} />}
    </section>
  )
}
