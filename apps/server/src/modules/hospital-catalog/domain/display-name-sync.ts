export interface DefaultDisplayNameAccount {
  readonly name: string
  readonly practitionerId: string
  readonly roleCode: string
}

export interface DefaultDisplayNameFhirResource {
  readonly resourceType: string
  readonly id: string
  readonly meta?: { readonly versionId?: string | undefined } | undefined
  readonly name?: unknown
  readonly [key: string]: unknown
}

export interface DefaultDisplayNameFhirPort {
  tryRead(
    context: { readonly workspaceId: string; readonly epoch: string },
    resourceType: 'Location' | 'Practitioner',
    resourceId: string,
  ): DefaultDisplayNameFhirResource | undefined
  update(
    context: { readonly workspaceId: string; readonly epoch: string },
    resource: DefaultDisplayNameFhirResource,
    expectedVersion: string,
  ): unknown
}

/**
 * 仅在现有资源显示名精确匹配旧默认值时幂等升级为新岗位/科室名，不覆盖人工修改。
 * 由实际拥有对应 Location/Practitioner 资源的模块（case-simulation 或 slice 引导下的 hospital-catalog）传入自身 scoped FHIR 句柄调用。
 */
export function syncDefaultDisplayNames(
  fhir: DefaultDisplayNameFhirPort,
  context: { readonly workspaceId: string; readonly epoch: string },
  accounts: readonly DefaultDisplayNameAccount[],
): void {
  const labLocation = fhir.tryRead(context, 'Location', 'location-laboratory')
  if (labLocation !== undefined && labLocation.name === '合成检验科') {
    fhir.update(
      context,
      { ...labLocation, name: '检验科', alias: ['Laboratory'] },
      labLocation.meta?.versionId ?? '1',
    )
  }
  for (const account of accounts) {
    const practitioner = fhir.tryRead(context, 'Practitioner', account.practitionerId)
    const currentName = Array.isArray(practitioner?.name)
      ? (practitioner.name[0] as { text?: unknown } | undefined)?.text
      : undefined
    if (practitioner !== undefined && currentName === `合成${account.name}`) {
      fhir.update(
        context,
        { ...practitioner, name: [{ text: account.name }] },
        practitioner.meta?.versionId ?? '1',
      )
    }
    const roleLocation = fhir.tryRead(context, 'Location', `location-${account.roleCode}`)
    if (roleLocation !== undefined && roleLocation.name === `合成${account.name}工作区`) {
      fhir.update(
        context,
        { ...roleLocation, name: `${account.name}工作区` },
        roleLocation.meta?.versionId ?? '1',
      )
    }
  }
}
