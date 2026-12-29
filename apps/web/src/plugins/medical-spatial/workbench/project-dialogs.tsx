import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { FileDropzone } from '@clinmesh/ui/components/file-input'
import { Input } from '@clinmesh/ui/components/input'
import { Label } from '@clinmesh/ui/components/label'
import { AlertTriangleIcon, FolderPlusIcon, PackagePlusIcon } from 'lucide-react'
import { useCallback, useState } from 'react'
import type { CoreProjectSummary, MedicalSpatialCoreClient } from '../core/core-client.ts'

function slugifyProjectId(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return ascii.length >= 2 ? ascii : `proj-${Date.now().toString(36)}`
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  locale,
  client,
  onCreated,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: 'zh-CN' | 'en-US'
  readonly client: MedicalSpatialCoreClient
  readonly onCreated: (project: CoreProjectSummary) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [name, setName] = useState('')
  const [customId, setCustomId] = useState('')
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const handleSubmit = useCallback(async () => {
    const trimmedName = name.trim()
    if (!trimmedName) {
      setErrorMsg(zh ? '请输入研究项目名称。' : 'Enter a project name.')
      return
    }
    const projectId = (customId.trim() || slugifyProjectId(trimmedName))
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .slice(0, 64)
    setBusy(true)
    setErrorMsg(null)
    try {
      const created = await client.createProject(projectId, trimmedName)
      setName('')
      setCustomId('')
      onCreated(created)
      onOpenChange(false)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [client, customId, name, onCreated, onOpenChange, zh])

  return (
    <Dialog onOpenChange={(next) => { if (!busy) onOpenChange(next) }} open={open} pending={busy}>
      <DialogContent className="max-w-md" data-testid="ms-create-project-dialog">
        <DialogHeader>
          <DialogTitle>{zh ? '新建三维研究项目' : 'New 3D Research Project'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '每个项目独立管理其三维影像体数据、分割标注、3D 网格与审核历史。'
              : 'Each project manages its own volumes, segmentations, 3D meshes, and review history.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-4 py-3">
          <div className="space-y-1">
            <Label htmlFor="ms-new-project-name">{zh ? '项目名称' : 'Project name'}</Label>
            <Input
              data-testid="ms-new-project-name-input"
              id="ms-new-project-name"
              onChange={e => setName(e.target.value)}
              placeholder={zh ? '例如：肺结节多中心队列分析' : 'e.g. Pulmonary Nodule Cohort'}
              value={name}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ms-new-project-id">{zh ? '项目标识（可选，字母/数字/-）' : 'Project ID (optional)'}</Label>
            <Input
              data-testid="ms-new-project-id-input"
              id="ms-new-project-id"
              onChange={e => setCustomId(e.target.value)}
              placeholder={zh ? '留空自动生成' : 'Auto-generated if empty'}
              value={customId}
            />
          </div>
          {errorMsg !== null ? (
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">{errorMsg}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button disabled={busy} onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            agentResponsibility
            data-testid="ms-create-project-submit-btn"
            disabled={busy || name.trim().length === 0}
            onClick={() => void handleSubmit()}
            size="sm"
            type="button"
          >
            <FolderPlusIcon aria-hidden="true" className="size-3.5" />
            <span>{busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建项目' : 'Create Project')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ImportProjectArchiveDialog({
  open,
  onOpenChange,
  locale,
  client,
  onImported,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly locale: 'zh-CN' | 'en-US'
  readonly client: MedicalSpatialCoreClient
  readonly onImported: (projectId: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [files, setFiles] = useState<File[]>([])
  const [projectName, setProjectName] = useState('')
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const handleSubmit = useCallback(async () => {
    const file = files[0]
    if (!file) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const result = await client.importProjectArchive({
        bytes,
        projectName: projectName.trim() || undefined,
        duplicateStrategy: 'create_new_copy',
      })
      setFiles([])
      setProjectName('')
      onImported(result.projectId)
      onOpenChange(false)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [client, files, onImported, onOpenChange, projectName])

  return (
    <Dialog onOpenChange={(next) => { if (!busy) onOpenChange(next) }} open={open} pending={busy}>
      <DialogContent className="max-w-md" data-testid="ms-import-archive-dialog">
        <DialogHeader>
          <DialogTitle>{zh ? '导入项目归档包 (.msproj.tar)' : 'Import Project Archive (.msproj.tar)'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '离线完整恢复项目影像、分割修订、批注与研究记录，并校验归档摘要与来源溯源。'
              : 'Restore a self-contained project package offline with integrity and provenance verification.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-4 py-3">
          <FileDropzone
            accept=".tar,.msproj.tar,application/x-tar"
            buttonLabel={zh ? '选择 .msproj.tar 文件' : 'Select .msproj.tar'}
            hint={zh ? '若源快照已存在，将自动创建本地新副本而不覆盖原项目' : 'Duplicates are imported as fresh local copies'}
            multiple={false}
            onValueChange={next => setFiles([...next])}
            title={zh ? '拖拽 .msproj.tar 归档包到此处' : 'Drop .msproj.tar package here'}
            value={files}
          />
          <div className="space-y-1">
            <Label htmlFor="ms-import-archive-name">{zh ? '本地项目名称覆盖（可选）' : 'Local project name (optional)'}</Label>
            <Input
              id="ms-import-archive-name"
              onChange={e => setProjectName(e.target.value)}
              placeholder={zh ? '留空沿用归档包内原项目名' : 'Leave blank to keep archived name'}
              value={projectName}
            />
          </div>
          {errorMsg !== null ? (
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">{errorMsg}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button disabled={busy} onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            agentResponsibility
            data-testid="ms-import-archive-submit-btn"
            disabled={busy || files.length === 0}
            onClick={() => void handleSubmit()}
            size="sm"
            type="button"
          >
            <PackagePlusIcon aria-hidden="true" className="size-3.5" />
            <span>{busy ? (zh ? '导入校验中…' : 'Importing…') : (zh ? '导入项目包' : 'Import Archive')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
