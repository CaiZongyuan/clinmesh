import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { useMutation } from '@tanstack/react-query'
import { apiMutation } from '../../shell/api-transport.ts'

export function ResultEntry({ closureId, role, zh }: { closureId: string; role: string; zh: boolean }) {
  return <PatientEntry scopeKind="result" scopeId={'closure/' + closureId} role={role} zh={zh} />
}

export function PatientEntry({ scopeKind, scopeId, role, zh }: { scopeKind: 'previsit' | 'result'; scopeId: string; role: string | undefined; zh: boolean }) {
  const issue = useMutation({
    gcTime: 0, retry: false, networkMode: 'always',
    mutationFn: async () => {
      const receipt = await apiMutation('/api/his/v1/identity/patient-channel/entries', issueEntryResponseSchema,
        { input: { scopeKind, scopeId } },
        { practitionerRoleId: role, idempotencyKey: crypto.randomUUID() })
      if (!receipt.entryPath) throw new Error('Missing result entry')
      return location.origin + receipt.entryPath
    },
  })
  const label = scopeKind === 'previsit' ? (zh ? '签发诊前上传入口' : 'Issue previsit upload link') : zh ? '签发患者结果入口' : 'Issue patient result link'
  return <section data-agent-hidden="" className="grid gap-2 border-t pt-2">
    <p>{zh ? '重新签发会使该事项的旧链接和会话失效。请仅交给患者本人。' : 'Reissuing revokes the previous link and session. Share only with the patient.'}</p>
    <Button data-agent-confirm={label} disabled={issue.isPending} onClick={() => issue.mutate()}>{label}</Button>
    {issue.isError && <p role="alert">{zh ? '未取得链接，请核对权限后重新签发。' : 'Link unavailable. Check access and reissue.'}</p>}
    {issue.data && <label>{zh ? '一次性患者链接' : 'Single-use patient link'}
      <Input data-agent-secret="" type="text" autoComplete="off" readOnly value={issue.data} onFocus={event => event.currentTarget.select()} />
    </label>}
  </section>
}
