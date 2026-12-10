import { v7 as uuidv7 } from 'uuid'
import {
  classifyPayerTypeFromInsuranceDisplay,
  patientPayerTypeExtensionUrl,
} from '../../outpatient/index.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'

export function materializeSyntheticPatient(
  input: Parameters<OutpatientPort['applyMaterializeSyntheticPatient']>[0],
  cases: SyntheticCaseRepository,
  now: string,
) {
  const patient = input.transaction.fhir.create(input.context, {
    active: true,
    address: [{ text: input.profile.identity.address }],
    birthDate: input.profile.demographics.birthDate,
    extension: [{
      url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-data',
      valueBoolean: true,
    }, {
      url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-profile',
      valueString: input.profile.profileId,
    }, {
      url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-case',
      valueString: input.caseId,
    }, {
      url: patientPayerTypeExtensionUrl,
      valueCode: classifyPayerTypeFromInsuranceDisplay(input.profile.identity.insuranceDisplay),
    }],
    gender: input.profile.demographics.gender,
    id: uuidv7(),
    identifier: [{
      system: 'https://caizongyuan.github.io/clinmesh/fhir/synthetic-patient-id',
      value: input.profile.identity.mrn,
    }, {
      system: 'urn:oid:1.2.156.112605.1.1',
      value: input.profile.identity.nationalId,
    }],
    name: [{ text: input.profile.identity.displayName }],
    resourceType: 'Patient',
    telecom: [{ system: 'phone', value: input.profile.identity.phone }, {
      system: 'email', value: input.profile.identity.email,
    }],
  })
  cases.insertPatientMaterialization(input.context, {
    profileId: input.profile.profileId,
    patientId: patient.id,
    profileRevision: input.profile.revision,
    createdAt: now,
  })
  return patient
}
