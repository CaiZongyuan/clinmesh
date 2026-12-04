import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { ReferenceProviderPort } from '@clinmesh/data-foundation/packs'
import {
  referenceMedicalServiceSchema,
  referenceMedicationProductSchema,
  referenceValueSetEntrySchema,
  type ReferenceMedicalService,
  type ReferenceMedicationProduct,
  type ReferenceValueSetEntry,
} from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import {
  investigationLoincCoding,
  resolveUcumUnit,
} from '../domain/reference-coding-package.ts'
import {
  buildHospitalBaselineFromPack,
  requiredMedicationCodingsForPack,
  type CompiledHospitalPack,
  type HospitalBaseline,
} from '../domain/hospital-pack-compiler.ts'
import {
  getDefaultCompiledHospitalPack,
  loadHospitalPackFromDir,
  resolveHospitalPackDir,
  resolveRepoRoot,
} from '../infra/hospital-pack-loader.ts'
import type {
  EpochPackBinding,
  HospitalCatalogPort,
  ReferenceDataReader,
  SwitchWorkspaceHospitalPackInput,
  WorkspacePackSwitchResult,
} from '../ports.ts'

const referencePackagePayloadSchema = z.object({
  medicationProducts: z.array(referenceMedicationProductSchema).optional(),
  medicalServices: z.array(referenceMedicalServiceSchema).optional(),
  valueSetEntries: z.array(referenceValueSetEntrySchema).optional(),
}).passthrough()

function overlayBySystemCode<T extends { readonly system: string; readonly code: string }>(
  base: readonly T[],
  overrides: readonly T[],
): T[] {
  if (overrides.length === 0) return [...base]
  const byKey = new Map<string, T>()
  const order: string[] = []
  for (const item of base) {
    const key = `${item.system}|${item.code}`
    if (!byKey.has(key)) order.push(key)
    byKey.set(key, item)
  }
  for (const item of overrides) {
    const key = `${item.system}|${item.code}`
    if (!byKey.has(key)) order.push(key)
    byKey.set(key, item)
  }
  return order.map(key => byKey.get(key)!)
}

export function epochPackScope(workspaceId: string, epoch: string): string {
  return `epoch:${workspaceId}:${epoch}`
}

export function workspacePackScope(workspaceId: string): string {
  return `workspace:${workspaceId}`
}

function packCacheKey(packId: string, version: string): string {
  return `${packId}@${version}`
}

export interface HospitalPackServiceOptions {
  readonly initialPack?: CompiledHospitalPack
  readonly initialPackDir?: string
  readonly preferInitialPack?: boolean
  readonly catalog?: DataCatalogStore
  readonly referenceProvider: ReferenceProviderPort
  readonly referenceDataReader?: ReferenceDataReader
  readonly activeReferenceReleaseId?: string
  readonly now?: () => Date
}

/**
 * Manages declarative Hospital Configuration Packs and enforces the
 * Epoch Version Freeze Invariant:
 * - Each Epoch records immutable pack bindings under `scope = epoch:<workspaceId>:<epoch>`.
 * - Switching or upgrading the Hospital Configuration Pack or Reference Data Package
 *   at the workspace level NEVER mutates existing active or completed Epoch rows/bindings;
 *   changes take effect only when a new Epoch is initialized or reset.
 */
export class HospitalPackService implements HospitalCatalogPort {
  readonly referenceProvider: ReferenceProviderPort
  readonly #referenceDataReader: ReferenceDataReader | undefined
  readonly #defaultPack: CompiledHospitalPack
  readonly #preferInitialPack: boolean
  readonly #packsByKey = new Map<string, CompiledHospitalPack>()
  readonly #workspaceActiveKey = new Map<string, string>()
  readonly #epochBindings = new Map<string, EpochPackBinding>()
  readonly #activeReferenceReleaseId: string | undefined
  readonly #now: () => Date
  #catalog: DataCatalogStore | undefined
  #packPayloadResolver: ((packId: string, version: string) => string | undefined) | undefined

  constructor(options: HospitalPackServiceOptions) {
    this.referenceProvider = options.referenceProvider
    this.#referenceDataReader = options.referenceDataReader
    this.#activeReferenceReleaseId = options.activeReferenceReleaseId
    this.#now = options.now ?? (() => new Date())
    this.#catalog = options.catalog
    this.#preferInitialPack = options.preferInitialPack === true
    this.#defaultPack = options.initialPack
      ?? (options.initialPackDir !== undefined
        ? loadHospitalPackFromDir(options.initialPackDir)
        : getDefaultCompiledHospitalPack())
    this.registerCompiledPack(this.#defaultPack)
  }

  attachCatalogStore(catalog: DataCatalogStore): void {
    this.#catalog = catalog
  }

  registerPackPayloadResolver(resolver: (packId: string, version: string) => string | undefined): void {
    this.#packPayloadResolver = resolver
  }

  registerCompiledPack(pack: CompiledHospitalPack): void {
    this.#packsByKey.set(packCacheKey(pack.packId, pack.version), pack)
  }

  getCompiledPack(packId: string, version: string): CompiledHospitalPack | undefined {
    const key = packCacheKey(packId, version)
    const cached = this.#packsByKey.get(key)
    if (cached !== undefined) return cached

    // 1. Try installed pack payload directory from DataPackManager.
    const installedPayloadDir = this.#packPayloadResolver?.(packId, version)
    if (installedPayloadDir !== undefined && existsSync(join(installedPayloadDir, 'pack.json'))) {
      const compiled = loadHospitalPackFromDir(installedPayloadDir)
      if (compiled.packId === packId && compiled.version === version) {
        this.registerCompiledPack(compiled)
        return compiled
      }
    }

    // 2. Try persisted DataCatalogStore asset URI (survives server restarts for switched local packDir packs).
    const catalogAsset = this.#catalog?.getAsset(packId, version)
    if (catalogAsset !== undefined && catalogAsset.manifest.packKind === 'hospital-config-pack') {
      const storageUri = catalogAsset.manifest.storage.uri
      if (!storageUri.startsWith('pack://') && !storageUri.startsWith('blob://')) {
        const candidateDir = isAbsolute(storageUri)
          ? storageUri
          : resolve(resolveRepoRoot(), storageUri)
        if (existsSync(join(candidateDir, 'pack.json'))) {
          const compiled = loadHospitalPackFromDir(candidateDir)
          if (compiled.packId === packId && compiled.version === version) {
            this.registerCompiledPack(compiled)
            return compiled
          }
        }
      }
    }

    // 3. Try declarative workspace hospital pack directory (`data/hospital-packs/<packId>`).
    const workspacePackDir = resolveHospitalPackDir(packId)
    if (existsSync(join(workspacePackDir, 'pack.json'))) {
      const compiled = loadHospitalPackFromDir(workspacePackDir)
      if (compiled.packId === packId && compiled.version === version) {
        this.registerCompiledPack(compiled)
        return compiled
      }
    }

    return undefined
  }

  getActivePack(workspaceId = 'workspace-demo'): CompiledHospitalPack {
    if (this.#preferInitialPack) {
      const overrideKey = this.#workspaceActiveKey.get(workspaceId)
      if (overrideKey !== undefined) {
        const override = this.#packsByKey.get(overrideKey)
        if (override !== undefined) return override
      }
      return this.#defaultPack
    }

    if (this.#catalog !== undefined) {
      const scopesToCheck = [workspacePackScope(workspaceId), 'workspace-default']
      for (const scope of scopesToCheck) {
        const active = this.#catalog
          .listActivePacks({ scope, packKind: 'hospital-config-pack' })
          .toSorted((left, right) => right.activationId - left.activationId)[0]
        if (active !== undefined) {
          const resolved = this.getCompiledPack(active.packId, active.version)
          if (resolved !== undefined) return resolved
        }
      }
    }

    const overrideKey = this.#workspaceActiveKey.get(workspaceId)
    if (overrideKey !== undefined) {
      const override = this.#packsByKey.get(overrideKey)
      if (override !== undefined) return override
    }

    return this.#defaultPack
  }

  getEpochBoundPack(workspaceId: string, epoch: string): CompiledHospitalPack | undefined {
    const binding = this.getEpochPackBinding(workspaceId, epoch)
    if (binding === undefined) return undefined
    return this.getCompiledPack(binding.hospitalPackId, binding.hospitalPackVersion)
  }

  #resolveReferenceSnapshots(
    referenceBinding: { readonly packId: string; readonly version: string } | undefined,
    requiredMedicationCodings: readonly { readonly system: string; readonly code: string }[],
    fallbackMedications: readonly ReferenceMedicationProduct[],
    fallbackServices: readonly ReferenceMedicalService[],
    fallbackValueSets: readonly ReferenceValueSetEntry[],
  ): {
    readonly medicationProducts: readonly ReferenceMedicationProduct[]
    readonly medicalServices: readonly ReferenceMedicalService[]
    readonly valueSetEntries: readonly ReferenceValueSetEntry[]
  } {
    if (referenceBinding === undefined) {
      return {
        medicationProducts: fallbackMedications,
        medicalServices: fallbackServices,
        valueSetEntries: fallbackValueSets,
      }
    }

    const { packId, version } = referenceBinding
    const installedPayloadDir = this.#packPayloadResolver?.(packId, version)
    const catalogAsset = this.#catalog?.getAsset(packId, version)

    if (
      catalogAsset !== undefined
      && catalogAsset.manifest.packKind === 'reference-package'
      && catalogAsset.manifest.storage.uri.startsWith('pack://')
      && installedPayloadDir === undefined
    ) {
      throw new Error(
        `EPOCH_BOUND_REFERENCE_UNRESOLVABLE: reference package ${packId}@${version} is registered as an installed pack, but its payload directory could not be resolved`,
      )
    }

    let payloadDir = installedPayloadDir
    if (
      payloadDir === undefined
      && catalogAsset !== undefined
      && catalogAsset.manifest.packKind === 'reference-package'
    ) {
      const storageUri = catalogAsset.manifest.storage.uri
      if (
        !storageUri.startsWith('pack://')
        && !storageUri.startsWith('blob://')
        && !storageUri.endsWith('.lock.json')
        && !storageUri.endsWith('.sqlite')
      ) {
        const candidateDir = isAbsolute(storageUri)
          ? storageUri
          : resolve(resolveRepoRoot(), storageUri)
        if (existsSync(candidateDir)) {
          payloadDir = candidateDir
        }
      }
    }

    if (payloadDir !== undefined) {
      let medicationOverrides: readonly ReferenceMedicationProduct[] = []
      let serviceOverrides: readonly ReferenceMedicalService[] = []
      let valueSetOverrides: readonly ReferenceValueSetEntry[] = []
      let loadedAnyPayloadFile = false

      const combinedPath = join(payloadDir, 'reference-data.json')
      if (existsSync(combinedPath)) {
        const parsed = referencePackagePayloadSchema.parse(JSON.parse(readFileSync(combinedPath, 'utf8')))
        if (parsed.medicationProducts !== undefined) medicationOverrides = parsed.medicationProducts
        if (parsed.medicalServices !== undefined) serviceOverrides = parsed.medicalServices
        if (parsed.valueSetEntries !== undefined) valueSetOverrides = parsed.valueSetEntries
        loadedAnyPayloadFile = true
      }

      const medsPath = join(payloadDir, 'medication-products.json')
      if (existsSync(medsPath)) {
        medicationOverrides = z.array(referenceMedicationProductSchema).parse(JSON.parse(readFileSync(medsPath, 'utf8')))
        loadedAnyPayloadFile = true
      }

      const servicesPath = join(payloadDir, 'medical-services.json')
      if (existsSync(servicesPath)) {
        serviceOverrides = z.array(referenceMedicalServiceSchema).parse(JSON.parse(readFileSync(servicesPath, 'utf8')))
        loadedAnyPayloadFile = true
      }

      const valueSetsPath = join(payloadDir, 'value-set-entries.json')
      if (existsSync(valueSetsPath)) {
        valueSetOverrides = z.array(referenceValueSetEntrySchema).parse(JSON.parse(readFileSync(valueSetsPath, 'utf8')))
        loadedAnyPayloadFile = true
      }

      if (loadedAnyPayloadFile) {
        return {
          medicationProducts: overlayBySystemCode(fallbackMedications, medicationOverrides),
          medicalServices: overlayBySystemCode(fallbackServices, serviceOverrides),
          valueSetEntries: overlayBySystemCode(fallbackValueSets, valueSetOverrides),
        }
      }
    }

    if (this.#referenceDataReader !== undefined) {
      const releases = this.#referenceDataReader.list().items
      const matched = releases.find(
        item => item.releaseId === version
          || item.releaseId === `${packId}-${version}`
          || item.releaseId === packId,
      )
      if (matched !== undefined) {
        const releaseMeds = requiredMedicationCodings.length === 0
          ? []
          : this.#referenceDataReader.medicationProducts(matched.releaseId, requiredMedicationCodings)
        const releaseServices = this.#referenceDataReader.medicalServices(matched.releaseId)
        const releaseValueSets = this.#referenceDataReader.valueSetEntries(matched.releaseId)
        return {
          medicationProducts: overlayBySystemCode(fallbackMedications, releaseMeds),
          medicalServices: overlayBySystemCode(fallbackServices, releaseServices),
          valueSetEntries: overlayBySystemCode(fallbackValueSets, releaseValueSets),
        }
      }
    }

    return {
      medicationProducts: fallbackMedications,
      medicalServices: fallbackServices,
      valueSetEntries: fallbackValueSets,
    }
  }

  createBaselineForWorkspace(
    workspaceId: string,
    medicationProducts: readonly ReferenceMedicationProduct[],
    medicalServices: readonly ReferenceMedicalService[],
    valueSetEntries: readonly ReferenceValueSetEntry[],
  ): HospitalBaseline {
    const activePack = this.getActivePack(workspaceId)
    const refBinding = this.#resolveWorkspaceReferenceBinding(workspaceId)
    const resolvedRef = this.#resolveReferenceSnapshots(
      refBinding,
      requiredMedicationCodingsForPack(activePack),
      medicationProducts,
      medicalServices,
      valueSetEntries,
    )
    return buildHospitalBaselineFromPack(
      activePack,
      resolvedRef.medicationProducts,
      resolvedRef.medicalServices,
      resolvedRef.valueSetEntries,
      { investigationLoincCoding, resolveUcumUnit },
    )
  }

  createBaselineForEpoch(
    workspaceId: string,
    epoch: string,
    medicationProducts: readonly ReferenceMedicationProduct[],
    medicalServices: readonly ReferenceMedicalService[],
    valueSetEntries: readonly ReferenceValueSetEntry[],
  ): HospitalBaseline {
    const binding = this.getEpochPackBinding(workspaceId, epoch)
    let boundPack: CompiledHospitalPack
    let refBinding: { readonly packId: string; readonly version: string } | undefined

    if (binding !== undefined) {
      const resolvedPack = this.getCompiledPack(binding.hospitalPackId, binding.hospitalPackVersion)
      if (resolvedPack === undefined) {
        throw new Error(
          `EPOCH_BOUND_PACK_UNRESOLVABLE: Epoch "${epoch}" in workspace "${workspaceId}" is bound to hospital pack ${binding.hospitalPackId}@${binding.hospitalPackVersion}, but its payload could not be resolved`,
        )
      }
      boundPack = resolvedPack
      if (binding.referencePackId !== undefined && binding.referencePackVersion !== undefined) {
        refBinding = {
          packId: binding.referencePackId,
          version: binding.referencePackVersion,
        }
      }
    } else {
      boundPack = this.getActivePack(workspaceId)
      refBinding = this.#resolveWorkspaceReferenceBinding(workspaceId)
    }

    const resolvedRef = this.#resolveReferenceSnapshots(
      refBinding,
      requiredMedicationCodingsForPack(boundPack),
      medicationProducts,
      medicalServices,
      valueSetEntries,
    )

    return buildHospitalBaselineFromPack(
      boundPack,
      resolvedRef.medicationProducts,
      resolvedRef.medicalServices,
      resolvedRef.valueSetEntries,
      { investigationLoincCoding, resolveUcumUnit },
    )
  }

  #resolveWorkspaceReferenceBinding(workspaceId: string): { readonly packId: string; readonly version: string } | undefined {
    if (this.#catalog === undefined) return undefined
    for (const scope of [workspacePackScope(workspaceId), 'workspace-default']) {
      const activeRef = this.#catalog
        .listActivePacks({ scope, packKind: 'reference-package' })
        .toSorted((left, right) => right.activationId - left.activationId)[0]
      if (activeRef !== undefined) {
        return { packId: activeRef.packId, version: activeRef.version }
      }
    }
    return undefined
  }

  bindEpochPack(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly pack?: CompiledHospitalPack
    readonly referenceReleaseId?: string
    readonly activatedBy?: string
  }): EpochPackBinding {
    const scope = epochPackScope(input.workspaceId, input.epoch)
    const existing = this.getEpochPackBinding(input.workspaceId, input.epoch)
    // Epoch bindings are strictly immutable once recorded.
    if (existing !== undefined) return existing

    const pack = input.pack ?? this.getActivePack(input.workspaceId)
    const primaryReference = pack.raw.referencePackages[0]
    const catalogReference = this.#resolveWorkspaceReferenceBinding(input.workspaceId)
    const referencePackId = catalogReference?.packId ?? primaryReference?.id ?? 'clinmesh-cn-health'
    const referencePackVersion = catalogReference?.version
      ?? input.referenceReleaseId
      ?? this.#activeReferenceReleaseId
      ?? primaryReference?.version
    const boundAt = this.#now().toISOString()

    if (this.#catalog !== undefined) {
      const existingHospital = this.#catalog.listActivePacks({
        scope,
        packKind: 'hospital-config-pack',
      })[0]
      if (existingHospital === undefined) {
        this.#catalog.activatePack({
          scope,
          packKind: 'hospital-config-pack',
          packId: pack.packId,
          version: pack.version,
          activatedBy: input.activatedBy ?? 'system-epoch-init',
          notes: `Immutable Epoch binding for ${input.workspaceId}/${input.epoch}`,
        })
      }

      if (referencePackVersion !== undefined) {
        const existingRef = this.#catalog.listActivePacks({
          scope,
          packKind: 'reference-package',
        })[0]
        if (existingRef === undefined) {
          this.#catalog.activatePack({
            scope,
            packKind: 'reference-package',
            packId: referencePackId,
            version: referencePackVersion,
            activatedBy: input.activatedBy ?? 'system-epoch-init',
            notes: `Immutable Epoch reference binding for ${input.workspaceId}/${input.epoch}`,
          })
        }
      }
    }

    const binding: EpochPackBinding = {
      scope,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      hospitalPackId: pack.packId,
      hospitalPackVersion: pack.version,
      ...(referencePackVersion === undefined
        ? {}
        : {
            referencePackId,
            referencePackVersion,
          }),
      boundAt,
    }
    this.#epochBindings.set(scope, binding)
    return binding
  }

  getEpochPackBinding(workspaceId: string, epoch: string): EpochPackBinding | undefined {
    const scope = epochPackScope(workspaceId, epoch)
    if (this.#catalog !== undefined) {
      const hospitalRecord = this.#catalog.listActivePacks({
        scope,
        packKind: 'hospital-config-pack',
      })[0]
      if (hospitalRecord !== undefined) {
        const refRecord = this.#catalog.listActivePacks({
          scope,
          packKind: 'reference-package',
        })[0]
        return {
          scope,
          workspaceId,
          epoch,
          hospitalPackId: hospitalRecord.packId,
          hospitalPackVersion: hospitalRecord.version,
          ...(refRecord === undefined
            ? {}
            : {
                referencePackId: refRecord.packId,
                referencePackVersion: refRecord.version,
              }),
          boundAt: hospitalRecord.activatedAt,
        }
      }
    }
    return this.#epochBindings.get(scope)
  }

  snapshotWorkspaceOverride(workspaceId: string): string | undefined {
    return this.#workspaceActiveKey.get(workspaceId)
  }

  restoreWorkspaceOverride(workspaceId: string, previousKey: string | undefined): void {
    if (previousKey === undefined) {
      this.#workspaceActiveKey.delete(workspaceId)
    } else {
      this.#workspaceActiveKey.set(workspaceId, previousKey)
    }
  }

  switchWorkspacePack(input: SwitchWorkspaceHospitalPackInput): WorkspacePackSwitchResult {
    const workspaceId = input.workspaceId ?? 'workspace-demo'
    let compiled: CompiledHospitalPack | undefined = input.pack
    if (compiled === undefined && input.packDir !== undefined) {
      compiled = loadHospitalPackFromDir(input.packDir)
    }
    if (compiled === undefined) {
      compiled = this.getCompiledPack(input.packId, input.version)
    }
    if (compiled === undefined) {
      throw new Error(
        `HOSPITAL_PACK_NOT_FOUND: hospital configuration pack ${input.packId}@${input.version} is not registered or installed`,
      )
    }
    if (compiled.packId !== input.packId || compiled.version !== input.version) {
      throw new Error(
        `HOSPITAL_PACK_IDENTITY_MISMATCH: expected ${input.packId}@${input.version}, got ${compiled.packId}@${compiled.version}`,
      )
    }

    this.registerCompiledPack(compiled)
    const key = packCacheKey(compiled.packId, compiled.version)
    this.#workspaceActiveKey.set(workspaceId, key)

    const scope = input.scope ?? workspacePackScope(workspaceId)
    if (this.#catalog !== undefined) {
      // Persist pack metadata & directory URI into DataCatalogStore so restart recovers switched pack cleanly.
      if (input.packDir !== undefined) {
        const resolvedPackDir = resolve(input.packDir)
        const primaryRef = compiled.raw.referencePackages[0]
        this.#catalog.registerAsset({
          schemaVersion: 'clinmesh.asset.v1',
          id: compiled.packId,
          version: compiled.version,
          category: 'hospital',
          packKind: 'hospital-config-pack',
          title: compiled.raw.hospital.name,
          description: `Declarative Hospital Configuration Pack (${compiled.packId}@${compiled.version})`,
          classification: 'synthetic',
          origin: 'authored-synthetic',
          source: {
            publisher: 'ClinMesh',
            sourceId: compiled.packId,
          },
          license: {
            id: 'CC0-1.0',
            redistribution: true,
          },
          storage: {
            format: 'clinmesh.hospital-pack.v1',
            uri: resolvedPackDir,
            sha256: compiled.contentHash,
          },
          ...(primaryRef === undefined ? {} : { dependencies: [{ id: primaryRef.id, version: primaryRef.version }] }),
          clinicalMetadata: {
            country: compiled.raw.hospital.country,
            locale: compiled.raw.hospital.locale,
          },
          createdAt: this.#now().toISOString(),
        })
      }

      this.#catalog.switchPack({
        scope,
        packKind: 'hospital-config-pack',
        packId: compiled.packId,
        version: compiled.version,
        ...(input.activatedBy === undefined ? {} : { activatedBy: input.activatedBy }),
        notes: input.notes ?? `Workspace hospital pack switched to ${compiled.packId}@${compiled.version} (applies on next Epoch)`,
      })
    }

    return {
      workspaceId,
      scope,
      packId: compiled.packId,
      version: compiled.version,
      contentHash: compiled.contentHash,
      effectiveFor: 'next-epoch',
    }
  }
}
