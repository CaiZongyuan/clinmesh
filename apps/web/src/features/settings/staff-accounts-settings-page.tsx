import { roleCodeSchema, type RoleCode, type SessionContext } from '@clinmesh/contracts/his'
import {
  isInpatientWardRequiredRole,
  type CreateStaffAccountResponseData,
  type StaffDepartmentOption,
  type StaffWardOption,
} from '@clinmesh/contracts/staff-accounts'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@clinmesh/ui/components/card'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Building2Icon,
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  KeyRoundIcon,
  PlusIcon,
  ShieldAlertIcon,
  Trash2Icon,
  UserPlusIcon,
  XIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  createStaffAccount,
  listStaffAccounts,
  staffAccountsQueryKey,
} from '../../shell/api-client.ts'
import {
  isRoleEnabled,
  useActiveEnabledModules,
  useModuleAvailabilityStore,
} from '../../shell/module-availability.ts'
import {
  SettingsCard,
  SettingsScopeBadge,
  SettingsSection,
} from '../../shell/settings-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import {
  getWorkspaceMessages,
  ROLE_MESSAGE_KEYS,
  type WorkspaceLocale,
} from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect, type WorkspaceSelectItem } from '../../shell/workspace-select.tsx'

interface RoleAssignmentDraft {
  readonly key: string
  readonly roleCode: RoleCode
  readonly departmentId: string | null
  readonly wardId: string | null
}

let nextAssignmentKeySeq = 0

function createEmptyAssignment(): RoleAssignmentDraft {
  nextAssignmentKeySeq += 1
  return {
    key: `assignment-${nextAssignmentKeySeq}`,
    roleCode: 'outpatient-doctor',
    departmentId: null,
    wardId: null,
  }
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `staff-create-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function filterWardsForDepartment(
  wards: readonly StaffWardOption[],
  department: StaffDepartmentOption | undefined,
): readonly StaffWardOption[] {
  if (department === undefined || department.isHospitalRoot) return wards
  return wards.filter(ward => ward.departmentId === null || ward.departmentId === department.id)
}

export function StaffAccountsSettingsPage({
  locale,
  session,
}: {
  locale: WorkspaceLocale
  session: SessionContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const isAdministrator = session.actor.roleCode === 'administrator'
  const enabledModules = useActiveEnabledModules(session)
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)

  const [email, setEmail] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [assignments, setAssignments] = useState<RoleAssignmentDraft[]>(() => [
    createEmptyAssignment(),
  ])
  const [validationError, setValidationError] = useState<string | null>(null)
  const [issuedStaff, setIssuedStaff] = useState<CreateStaffAccountResponseData | null>(null)
  const [copiedField, setCopiedField] = useState<'code' | 'link' | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)

  const staffQueryKey = [...staffAccountsQueryKey, session.actor.workspaceId, session.actor.epoch] as const
  const staffQuery = useQuery({
    enabled: isAdministrator,
    queryFn: ({ signal }) => listStaffAccounts(signal),
    queryKey: staffQueryKey,
  })

  const createMutation = useMutation({
    mutationFn: (payload: {
      email: string
      displayName: string
      roleAssignments: Array<{
        roleCode: RoleCode
        departmentId: string
        wardId?: string
      }>
      idempotencyKey: string
    }) => createStaffAccount({
      email: payload.email,
      displayName: payload.displayName,
      roleAssignments: payload.roleAssignments,
    }, payload.idempotencyKey),
    onSuccess: async (response) => {
      setValidationError(null)
      setIssuedStaff(response.data)
      setCopiedField(null)
      setCopyError(null)
      setEmail('')
      setDisplayName('')
      setAssignments([createEmptyAssignment()])
      await queryClient.invalidateQueries({ queryKey: staffQueryKey })
    },
  })

  if (!isAdministrator) {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-6">
        <Alert variant="destructive">
          <ShieldAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '仅限人类管理员操作' : 'Human Administrator Required'}</AlertTitle>
          <AlertDescription>
            {zh
              ? '创建与管理职工账号仅限 administrator 岗位人类管理员执行，禁止其他岗位或 Agent 调用。'
              : 'Staff account creation and management are restricted to human administrators.'}
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const departments = staffQuery.data?.departments ?? []
  const wards = staffQuery.data?.wards ?? []
  const staffItems = staffQuery.data?.items ?? []
  const departmentsById = new Map(departments.map(dept => [dept.id, dept]))

  const roleItems: WorkspaceSelectItem<RoleCode>[] = roleCodeSchema.options
    .filter(code => isRoleEnabled(code, enabledModules, runtimeDisabled, session.demoProfile))
    .map(code => ({
      value: code,
      label: messages[ROLE_MESSAGE_KEYS[code]],
    }))

  const departmentItems: WorkspaceSelectItem<string>[] = departments.map(dept => ({
    value: dept.id,
    label: dept.isHospitalRoot
      ? (zh ? `${dept.name}（全院出诊）` : `${dept.name} (Hospital-wide practice)`)
      : dept.name,
  }))

  const updateAssignment = (index: number, patch: Partial<RoleAssignmentDraft>) => {
    setAssignments(current => current.map((item, itemIndex) => {
      if (itemIndex !== index) return item
      const next: RoleAssignmentDraft = { ...item, ...patch }
      if (patch.roleCode !== undefined && !isInpatientWardRequiredRole(patch.roleCode)) {
        return { ...next, wardId: null }
      }
      if (patch.departmentId !== undefined) {
        const nextDept = patch.departmentId === null ? undefined : departmentsById.get(patch.departmentId)
        const allowedWards = filterWardsForDepartment(wards, nextDept)
        if (next.wardId !== null && !allowedWards.some(ward => ward.id === next.wardId)) {
          return { ...next, wardId: null }
        }
      }
      return next
    }))
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setValidationError(null)
    const trimmedEmail = email.trim()
    const trimmedName = displayName.trim()
    if (trimmedEmail.length === 0 || trimmedName.length === 0) {
      setValidationError(zh ? '请填写职工邮箱与姓名。' : 'Enter staff email and display name.')
      return
    }
    for (const row of assignments) {
      if (row.departmentId === null || row.departmentId.trim().length === 0) {
        setValidationError(messages.staffDepartmentRequiredDescription)
        return
      }
      if (isInpatientWardRequiredRole(row.roleCode) && (row.wardId === null || row.wardId.trim().length === 0)) {
        setValidationError(messages.staffWardRequiredDescription)
        return
      }
    }
    const roleAssignments = assignments.map(row => ({
      roleCode: row.roleCode,
      departmentId: row.departmentId!,
      ...(row.wardId !== null && row.wardId.length > 0 ? { wardId: row.wardId } : {}),
    }))
    createMutation.mutate({
      email: trimmedEmail,
      displayName: trimmedName,
      roleAssignments,
      idempotencyKey: generateIdempotencyKey(),
    })
  }

  const copyText = async (value: string, field: 'code' | 'link') => {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      setCopyError(zh ? '当前浏览器环境不支持自动复制，请手动选中复制。' : 'Clipboard API is unavailable in this browser; please copy manually.')
      return
    }
    try {
      await navigator.clipboard.writeText(value)
      setCopyError(null)
      setCopiedField(field)
    } catch {
      setCopiedField(null)
      setCopyError(zh ? '剪贴板写入被拒绝，请手动选中复制激活码或链接。' : 'Clipboard write failed; please select and copy the activation code or link manually.')
    }
  }

  // 使用 URL Fragment (#code=...) 避免一次性激活码写入代理访问日志、服务端日志或 Referer 头。
  const activationLink = issuedStaff?.activationCode === undefined
    ? undefined
    : `${typeof window === 'undefined' ? '' : window.location.origin}/activate#code=${encodeURIComponent(issuedStaff.activationCode)}`

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">
              {zh ? '职工账号与一次性激活' : 'Staff Accounts & One-Time Activation'}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {zh
                ? '为本院职工创建账号并绑定岗位、科室与病区；激活码 24 小时单次有效且仅存 SHA-256 哈希，由职工本人到 /activate 设置密码。'
                : 'Provision staff accounts with explicit role, department, and ward bindings. Activation codes are single-use for 24 hours, stored only as SHA-256 hashes, and redeemed by the staff member at /activate.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <SettingsScopeBadge locale={locale} scope="workspace" />
            <Badge variant="outline">
              {session.worldMode === 'live'
                ? (zh ? '真实世界' : 'Live World')
                : (zh ? '沙盒世界' : 'Sandbox World')}
            </Badge>
          </div>
        </div>

        {issuedStaff !== null ? (
          <Card data-agent-secret="" data-testid="issued-activation-card">
            <CardHeader className="flex flex-row items-start justify-between gap-4">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <KeyRoundIcon aria-hidden="true" className="size-4" />
                  <span>{zh ? '一次性激活码（仅显示一次）' : 'One-Time Activation Code (Shown Once)'}</span>
                </CardTitle>
                <CardDescription>
                  {zh
                    ? `已为 ${issuedStaff.displayName}（${issuedStaff.email}）创建待激活账号。请将下方激活码安全交付给职工本人；关闭后无法再次查看明文。`
                    : `Created pending account for ${issuedStaff.displayName} (${issuedStaff.email}). Deliver this code securely to the staff member; it cannot be displayed again.`}
                </CardDescription>
              </div>
              <Button
                aria-label={zh ? '清除激活码显示' : 'Clear activation code display'}
                onClick={() => {
                  setIssuedStaff(null)
                  setCopiedField(null)
                  setCopyError(null)
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                <XIcon aria-hidden="true" className="size-4" />
                <span>{zh ? '我已交付，清除显示' : 'Dismiss'}</span>
              </Button>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs text-muted-foreground">
                    {zh ? '激活码（24 小时单次有效）' : 'Activation Code (24h single-use)'}
                  </div>
                  <code
                    className="mt-0.5 block break-all font-mono text-sm font-semibold text-foreground"
                    data-agent-secret=""
                    data-testid="issued-activation-code"
                  >
                    {issuedStaff.activationCode ?? ''}
                  </code>
                </div>
                {issuedStaff.activationCode !== undefined ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      onClick={() => void copyText(issuedStaff.activationCode!, 'code')}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {copiedField === 'code'
                        ? <CheckIcon aria-hidden="true" className="size-3.5" />
                        : <CopyIcon aria-hidden="true" className="size-3.5" />}
                      <span>{copiedField === 'code' ? (zh ? '已复制激活码' : 'Copied') : (zh ? '复制激活码' : 'Copy Code')}</span>
                    </Button>
                    {activationLink !== undefined ? (
                      <Button
                        onClick={() => void copyText(activationLink, 'link')}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {copiedField === 'link'
                          ? <CheckIcon aria-hidden="true" className="size-3.5" />
                          : <CopyIcon aria-hidden="true" className="size-3.5" />}
                        <span>{copiedField === 'link' ? (zh ? '已复制激活链接' : 'Link Copied') : (zh ? '复制 /activate 链接' : 'Copy /activate Link')}</span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                {zh
                  ? `有效期至：${formatShanghaiMinute(issuedStaff.activationExpiresAt)}（北京时间） · 激活入口：/activate`
                  : `Expires: ${formatShanghaiMinute(issuedStaff.activationExpiresAt)} · Activation URL: /activate`}
              </p>
              {copyError !== null ? (
                <p className="text-xs text-destructive" role="alert">
                  {copyError}
                </p>
              ) : null}
            </CardContent>
          </Card>
        ) : null}

        <SettingsSection
          description={zh
            ? '所有岗位必选所属科室（选医院本级即标示“全院出诊”）；住院医生与病区护士必选所属病区；可添加多条岗位行以支持多科室执业。'
            : 'Department is required for all roles (selecting hospital root grants hospital-wide practice); ward is required for inpatient doctors and ward nurses.'}
          title={
            <h2 className="text-sm font-semibold text-foreground">
              {zh ? '新建职工账号' : 'Create Staff Account'}
            </h2>
          }
        >
          <SettingsCard>
            <form className="flex flex-col gap-4 p-4" noValidate onSubmit={handleSubmit}>
              <FieldGroup className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="staff-create-email">
                    {zh ? '职工邮箱' : 'Staff Email'}
                  </FieldLabel>
                  <Input
                    autoComplete="off"
                    id="staff-create-email"
                    onChange={event => setEmail(event.currentTarget.value)}
                    placeholder="doctor.zhang@hospital.example"
                    required
                    type="email"
                    value={email}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="staff-create-name">
                    {zh ? '职工姓名' : 'Display Name'}
                  </FieldLabel>
                  <Input
                    autoComplete="off"
                    id="staff-create-name"
                    onChange={event => setDisplayName(event.currentTarget.value)}
                    placeholder={zh ? '例如 张明' : 'e.g. Dr. Zhang'}
                    required
                    type="text"
                    value={displayName}
                  />
                </Field>
              </FieldGroup>

              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-foreground">
                    {zh ? '岗位与执业科室 / 病区绑定' : 'Role, Department & Ward Assignments'}
                  </div>
                  <Button
                    onClick={() => setAssignments(current => [
                      ...current,
                      createEmptyAssignment(),
                    ])}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                    <span>{zh ? '新增多科室岗位' : 'Add Role / Department'}</span>
                  </Button>
                </div>

                {assignments.map((row, index) => {
                  const selectedDept = row.departmentId === null
                    ? undefined
                    : departmentsById.get(row.departmentId)
                  const wardRequired = isInpatientWardRequiredRole(row.roleCode)
                  const wardOptions = filterWardsForDepartment(wards, selectedDept).map(ward => ({
                    value: ward.id,
                    label: ward.departmentName !== undefined
                      ? `${ward.name}（${ward.departmentName}）`
                      : ward.name,
                  }))

                  return (
                    <div
                      className="flex flex-col gap-3 rounded-md border border-border bg-muted/20 p-3"
                      data-testid={`staff-role-row-${index}`}
                      key={row.key}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-muted-foreground">
                            {zh ? `执业岗位 #${index + 1}` : `Assignment #${index + 1}`}
                          </span>
                          {selectedDept?.isHospitalRoot === true ? (
                            <Badge data-testid={`hospital-wide-badge-${index}`} variant="secondary">
                              <Building2Icon aria-hidden="true" className="size-3" />
                              <span>{zh ? '全院出诊' : 'Hospital-wide practice'}</span>
                            </Badge>
                          ) : null}
                        </div>
                        {assignments.length > 1 ? (
                          <Button
                            aria-label={zh ? `移除执业岗位 #${index + 1}` : `Remove assignment #${index + 1}`}
                            onClick={() => setAssignments(current => current.filter((_, itemIndex) => itemIndex !== index))}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2Icon aria-hidden="true" className="size-3.5" />
                            <span>{zh ? '移除' : 'Remove'}</span>
                          </Button>
                        ) : null}
                      </div>

                      <div className={wardRequired ? 'grid gap-3 md:grid-cols-3' : 'grid gap-3 md:grid-cols-2'}>
                        <Field>
                          <FieldLabel htmlFor={`staff-role-${index}`}>
                            {zh ? '执业岗位' : 'Role'}
                          </FieldLabel>
                          <WorkspaceSelect
                            ariaLabel={zh ? `执业岗位 #${index + 1}` : `Role #${index + 1}`}
                            id={`staff-role-${index}`}
                            items={roleItems}
                            onValueChange={(value) => {
                              if (value !== null) updateAssignment(index, { roleCode: value })
                            }}
                            value={row.roleCode}
                          />
                        </Field>

                        <Field>
                          <FieldLabel htmlFor={`staff-department-${index}`}>
                            {zh ? '所属科室（必选）' : 'Department (Required)'}
                          </FieldLabel>
                          <WorkspaceSelect
                            ariaLabel={zh ? `所属科室 #${index + 1}` : `Department #${index + 1}`}
                            disabled={staffQuery.isPending}
                            id={`staff-department-${index}`}
                            items={departmentItems}
                            onValueChange={value => updateAssignment(index, { departmentId: value })}
                            placeholder={zh ? '请选择科室或本院（全院出诊）' : 'Select department or hospital root'}
                            value={row.departmentId}
                          />
                          {selectedDept?.isHospitalRoot === true ? (
                            <p className="text-xs text-muted-foreground">
                              {zh
                                ? '已选择医院本级机构，将在界面与权限记录中如实标示为“全院出诊”。'
                                : 'Hospital root selected; labeled explicitly as hospital-wide practice.'}
                            </p>
                          ) : null}
                        </Field>

                        {wardRequired ? (
                          <Field>
                            <FieldLabel htmlFor={`staff-ward-${index}`}>
                              {zh ? '所属病区（必选）' : 'Ward (Required)'}
                            </FieldLabel>
                            <WorkspaceSelect
                              ariaLabel={zh ? `所属病区 #${index + 1}` : `Ward #${index + 1}`}
                              disabled={staffQuery.isPending || wardOptions.length === 0}
                              id={`staff-ward-${index}`}
                              items={wardOptions}
                              onValueChange={value => updateAssignment(index, { wardId: value })}
                              placeholder={wardOptions.length === 0
                                ? (zh ? '当前科室暂无可选病区' : 'No wards available for this department')
                                : (zh ? '请选择所属病区' : 'Select ward')}
                              value={row.wardId}
                            />
                          </Field>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>

              {validationError !== null ? (
                <Alert role="alert" variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '请完善必填项' : 'Missing Required Fields'}</AlertTitle>
                  <AlertDescription>{validationError}</AlertDescription>
                </Alert>
              ) : null}

              {createMutation.isError ? (
                <Alert role="alert" variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '创建职工账号失败' : 'Failed to Create Staff Account'}</AlertTitle>
                  <AlertDescription>
                    {getWorkspaceErrorMessage(createMutation.error, messages)}
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
                <Button
                  data-agent-confirm={zh
                    ? '确认创建职工账号并签发一次性激活码'
                    : 'Confirm creating staff account and issuing one-time activation code'}
                  disabled={createMutation.isPending || staffQuery.isPending}
                  type="submit"
                >
                  <UserPlusIcon data-icon="inline-start" />
                  {createMutation.isPending
                    ? (zh ? '正在创建并签发激活码…' : 'Creating…')
                    : (zh ? '创建职工账号并签发激活码' : 'Create Staff Account & Issue Code')}
                </Button>
              </div>
            </form>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          description={zh
            ? '展示本工作区已登记职工的激活状态、岗位、所属科室（含全院出诊标示）与病区绑定。'
            : 'Directory of workspace staff, activation status, roles, departments (with hospital-wide indicators), and wards.'}
          title={
            <h2 className="text-sm font-semibold text-foreground">
              {zh ? '当前工作区职工清单' : 'Workspace Staff Directory'}
            </h2>
          }
        >
          <SettingsCard>
            {staffQuery.isPending ? (
              <div className="flex flex-col gap-2 p-4">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : staffQuery.isError ? (
              <div className="p-4">
                <Alert role="alert" variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{zh ? '加载职工清单失败' : 'Failed to Load Staff Directory'}</AlertTitle>
                  <AlertDescription>
                    {getWorkspaceErrorMessage(staffQuery.error, messages)}
                  </AlertDescription>
                </Alert>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{zh ? '姓名与邮箱' : 'Staff'}</TableHead>
                      <TableHead>{zh ? '岗位与科室 / 病区' : 'Roles & Scope'}</TableHead>
                      <TableHead>{zh ? '激活状态' : 'Activation'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {staffItems.map(staff => (
                      <TableRow key={staff.userId}>
                        <TableCell>
                          <div className="font-medium text-foreground">{staff.displayName}</div>
                          <div className="text-xs text-muted-foreground">{staff.email}</div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1.5">
                            {staff.roles.map(role => (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs" key={role.practitionerRoleId}>
                                <Badge variant="outline">
                                  {messages[ROLE_MESSAGE_KEYS[role.roleCode]]}
                                </Badge>
                                <span className="text-foreground">
                                  {role.departmentName ?? role.departmentId}
                                </span>
                                {role.isHospitalWide ? (
                                  <Badge variant="secondary">
                                    {zh ? '全院出诊' : 'Hospital-wide'}
                                  </Badge>
                                ) : null}
                                {role.wardName !== undefined ? (
                                  <Badge variant="outline">
                                    {role.wardName}
                                  </Badge>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell>
                          {staff.activated ? (
                            <Badge variant="secondary">
                              {zh ? '已激活' : 'Activated'}
                            </Badge>
                          ) : (
                            <div className="flex flex-col gap-1">
                              <Badge variant="outline">
                                {zh ? '待激活' : 'Pending Activation'}
                              </Badge>
                              {staff.pendingActivationExpiresAt !== undefined ? (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {zh ? '截止 ' : 'Until '}
                                  {formatShanghaiMinute(staff.pendingActivationExpiresAt)}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </SettingsCard>
        </SettingsSection>
      </div>
    </div>
  )
}
