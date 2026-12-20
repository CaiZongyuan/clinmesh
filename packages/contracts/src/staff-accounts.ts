import { z } from 'zod'
import { commandResponseSchema, roleCodeSchema } from './his.ts'

export const STAFF_PASSWORD_MIN_LENGTH = 12
export const STAFF_PASSWORD_MAX_LENGTH = 128

export const INPATIENT_WARD_REQUIRED_ROLES = [
  'inpatient-doctor',
  'ward-nurse',
] as const

export type InpatientWardRequiredRole = (typeof INPATIENT_WARD_REQUIRED_ROLES)[number]

export function isInpatientWardRequiredRole(
  roleCode: string,
): roleCode is InpatientWardRequiredRole {
  return roleCode === 'inpatient-doctor' || roleCode === 'ward-nurse'
}

export const staffRoleAssignmentInputSchema = z.object({
  roleCode: roleCodeSchema,
  /** 岗位所属科室组织编号；选择医院本级机构编号即表示全院出诊。 */
  departmentId: z.string().trim().min(1, 'STAFF_DEPARTMENT_REQUIRED').max(128),
  /** 住院医生与病区护士岗位必选病区编号；其他岗位可省略。 */
  wardId: z.string().trim().min(1).max(128).optional(),
}).strict().superRefine((assignment, ctx) => {
  if (isInpatientWardRequiredRole(assignment.roleCode) && assignment.wardId === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['wardId'],
      message: 'STAFF_WARD_REQUIRED: 住院医生与病区护士岗位必须选定所属病区',
    })
  }
})

export type StaffRoleAssignmentInput = z.infer<typeof staffRoleAssignmentInputSchema>

export const createStaffAccountInputSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  displayName: z.string().trim().min(1).max(100),
  roleAssignments: z.array(staffRoleAssignmentInputSchema).min(1).max(20),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>()
  for (let index = 0; index < value.roleAssignments.length; index += 1) {
    const item = value.roleAssignments[index]!
    const key = `${item.roleCode}\0${item.departmentId}\0${item.wardId ?? ''}`
    if (seen.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['roleAssignments', index],
        message: 'Duplicate role assignment for the same role, department, and ward',
      })
    }
    seen.add(key)
  }
})

export type CreateStaffAccountInput = z.infer<typeof createStaffAccountInputSchema>

export const createStaffAccountRequestSchema = z.object({
  input: createStaffAccountInputSchema,
}).strict()

export const staffAccountRoleBindingSchema = z.object({
  practitionerRoleId: z.string().min(1),
  roleCode: roleCodeSchema,
  departmentId: z.string().min(1),
  departmentName: z.string().min(1).optional(),
  isHospitalWide: z.boolean(),
  wardId: z.string().min(1).optional(),
  wardName: z.string().min(1).optional(),
  locationId: z.string().min(1),
  locationName: z.string().min(1).optional(),
}).strict()

export type StaffAccountRoleBinding = z.infer<typeof staffAccountRoleBindingSchema>

export const createStaffAccountResponseDataSchema = z.object({
  userId: z.string().min(1),
  actorId: z.string().min(1),
  practitionerId: z.string().min(1),
  email: z.email(),
  displayName: z.string().min(1),
  /** 一次性激活码，24 小时有效、仅用一次、仅在创建响应中返回一次。 */
  activationCode: z.string().min(1).optional(),
  activationExpiresAt: z.iso.datetime({ offset: true }),
  roles: z.array(staffAccountRoleBindingSchema).min(1),
}).strict()

export type CreateStaffAccountResponseData = z.infer<typeof createStaffAccountResponseDataSchema>

export const createStaffAccountResponseSchema = commandResponseSchema(
  createStaffAccountResponseDataSchema,
)

export type CreateStaffAccountResponse = z.infer<typeof createStaffAccountResponseSchema>

export const staffDepartmentOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  isHospitalRoot: z.boolean(),
  parentOrganizationId: z.string().min(1).optional(),
}).strict()

export type StaffDepartmentOption = z.infer<typeof staffDepartmentOptionSchema>

export const staffWardOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  departmentId: z.string().min(1).nullable(),
  departmentName: z.string().min(1).optional(),
}).strict()

export type StaffWardOption = z.infer<typeof staffWardOptionSchema>

export const staffAccountSummarySchema = z.object({
  userId: z.string().min(1),
  actorId: z.string().min(1),
  practitionerId: z.string().min(1),
  email: z.email(),
  displayName: z.string().min(1),
  activated: z.boolean(),
  pendingActivationExpiresAt: z.iso.datetime({ offset: true }).optional(),
  status: z.enum(['active', 'suspended']),
  createdAt: z.iso.datetime({ offset: true }),
  roles: z.array(staffAccountRoleBindingSchema),
}).strict()

export type StaffAccountSummary = z.infer<typeof staffAccountSummarySchema>

export const staffAccountListQuerySchema = z.object({}).strict()

export const staffAccountListResponseSchema = z.object({
  hospitalOrganizationId: z.string().min(1).nullable(),
  departments: z.array(staffDepartmentOptionSchema),
  wards: z.array(staffWardOptionSchema),
  items: z.array(staffAccountSummarySchema),
}).strict()

export type StaffAccountListResponse = z.infer<typeof staffAccountListResponseSchema>

export const staffActivationCompleteInputSchema = z.object({
  activationCode: z.string().trim().min(1).max(256),
  password: z.string(),
}).strict()

export type StaffActivationCompleteInput = z.infer<typeof staffActivationCompleteInputSchema>

export const staffActivationCompleteResponseSchema = z.object({
  activated: z.literal(true),
  email: z.email(),
  displayName: z.string().min(1),
  workspaceId: z.string().min(1),
  roles: z.array(z.object({
    practitionerRoleId: z.string().min(1),
    roleCode: roleCodeSchema,
    departmentId: z.string().min(1),
    locationId: z.string().min(1),
  }).strict()).min(1),
}).strict()

export type StaffActivationCompleteResponse = z.infer<typeof staffActivationCompleteResponseSchema>
