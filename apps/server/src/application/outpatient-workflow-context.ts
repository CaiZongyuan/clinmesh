import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import type { RepositoryContext } from '../kernel/index.ts'

export {
  OutpatientWorkflowContext,
  type OutpatientWorkflowContextOptions,
  triageRecordContentSchema,
  type OutpatientCaseRow,
} from '../modules/outpatient/index.ts'

const practitionerRoleRefSchema = z.object({
  practitioner: z.object({
    display: z.string().trim().min(1).optional(),
    reference: z.string().optional(),
  }).optional(),
})

const practitionerNameSchema = z.object({
  name: z.array(z.object({
    text: z.string().trim().min(1).optional(),
  })).optional(),
})

export function resolvePractitionerRoleDisplayName(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  practitionerRoleId: string,
): string | undefined {
  const fhir = new FhirRepository(database)
  const roleResource = fhir.readBatch(context, 'PractitionerRole', [practitionerRoleId]).get(practitionerRoleId)
  if (roleResource === undefined) return undefined
  const pracRef = practitionerRoleRefSchema.safeParse(roleResource).data?.practitioner
  if (pracRef?.display) return pracRef.display
  const pracId = pracRef?.reference?.startsWith('Practitioner/')
    ? pracRef.reference.slice('Practitioner/'.length)
    : undefined
  if (pracId === undefined) return undefined
  const pracResource = fhir.readBatch(context, 'Practitioner', [pracId]).get(pracId)
  if (pracResource === undefined) return undefined
  return practitionerNameSchema.safeParse(pracResource).data?.name?.[0]?.text
}
