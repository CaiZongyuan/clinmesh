import { useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { z } from 'zod'
import { archiveDocumentResponseSchema, externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { Button } from '@clinmesh/ui/components/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@clinmesh/ui/components/sheet'
import { apiGet, apiGetBinary, apiMutation } from '../../shell/api-transport.ts'

type Item = z.infer<typeof externalDocumentsSchema>['documents'][number]

function Original({ caseId, item }: { caseId: string; item: Item }) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const { documentId, version, size, mediaType } = item
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    void apiGetBinary(`/api/clinical-evidence/cases/${encodeURIComponent(caseId)}/originals/${documentId}/${version}`, controller.signal)
      .then(bytes => {
        if (controller.signal.aborted) return
        if (bytes.length !== size) throw new Error('Size mismatch')
        objectUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mediaType }))
        setUrl(objectUrl)
      }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [caseId, documentId, version, mediaType, size])
  if (failed) return <p role="alert">原件不可用，请重新核对权限和版本。</p>
  if (!url) return <p role="status">正在读取原件…</p>
  return mediaType === 'image/jpeg' ? <img src={url} alt="外院资料原件" className="w-full" />
    : <iframe title="外院 PDF 原件" className="h-[60vh] w-full" src={url} referrerPolicy="no-referrer" />
}

export default function ExternalDocuments({ caseId, scope, close }: { caseId: string; scope: string; close: () => void }) {
  const path = `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`
  const [selected, select] = useState<Item>()
  const list = useQuery({ queryKey: ['external-documents', scope, caseId], retry: false, gcTime: 0,
    refetchInterval: selected ? 3000 : false, queryFn: ({ signal }) => apiGet(path, externalDocumentsSchema, signal) })
  useEffect(() => {
    const hide = () => select(undefined)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', hide)
    }
  }, [])
  const archive = useMutation({ retry: false, gcTime: 0, networkMode: 'always',
    mutationFn: ({ documentId, version }: Item) => apiMutation(`${path}/archive`, archiveDocumentResponseSchema,
      { input: { documentId, version } }, { idempotencyKey: crypto.randomUUID() }),
    onSettled: () => list.refetch(),
  })
  return <Sheet open onOpenChange={open => { if (!open) close() }}>
    <SheetContent side="right" data-agent-hidden="" className="w-full overflow-y-auto sm:max-w-xl">
      <SheetHeader><SheetTitle>外院资料</SheetTitle><SheetDescription>患者自行提交，未经核对。忽略归档保留历史。</SheetDescription></SheetHeader>
      {archive.isError && <p role="alert">归档失败，请核对最新版本。</p>}
      {list.isError || list.isPaused ? <p role="alert">无法确认当前查看权限。</p> : list.isPending ? <p>正在读取…</p>
        : list.data.documents.length === 0 ? <p>暂无待核对资料</p> : list.data.documents.map(item =>
          <section key={`${item.documentId}:${item.version}`} className="grid gap-2 border-t p-4 text-sm">
            <strong>患者上传 · {item.mediaType === 'image/jpeg' ? '图片' : 'PDF'} · 第 {item.version} 版</strong>
            <p>{new Date(item.uploadedAt).toLocaleString()} · {item.documentId.slice(0, 8)}{item.supplements && ` · 补件关联 ${item.supplements.slice(0, 8)}`}</p>
            <div className="flex gap-2">
              <Button disabled={!item.available || archive.isPending} onClick={() => select(selected === item ? undefined : item)}>
                {!item.available ? '原件已过期' : selected === item ? '关闭原件' : '查看原件'}</Button>
              <Button variant="outline" data-agent-confirm="忽略归档" disabled={archive.isPending}
                onClick={() => { select(undefined); archive.mutate(item) }}>忽略归档</Button>
            </div>
            {selected === item && item.available && <Original caseId={caseId} item={item} />}
          </section>)}
    </SheetContent>
  </Sheet>
}
