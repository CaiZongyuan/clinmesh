import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ModuleLoaderError,
  OPTIONAL_PLUGIN_MODULE_IDS,
  isOptionalPluginModuleId,
  type ClinMeshModuleId,
  type OptionalPluginModuleId,
} from './kernel/index.ts'

const IS_PRODUCTION_BUILD = typeof __CLINMESH_PRODUCTION_BUILD__ !== 'undefined' && __CLINMESH_PRODUCTION_BUILD__ === true
const DEFAULT_PLUGINS_ROOT_DIR = resolve(import.meta.dirname, 'modules')

type PluginEntryLoader = () => Promise<Record<string, unknown>>

function discoverBundledPluginLoaders(): Readonly<Record<string, PluginEntryLoader>> | undefined {
  try {
    return import.meta.glob(
      './modules/{drg-cn,remote-distribution,voice,fhir-interop,collaboration-canvas,imaging-viewer,lakehouse,agent-mirage,medical-spatial}/index.ts',
    )
  } catch {
    return undefined
  }
}

const BUNDLED_PLUGIN_LOADERS = discoverBundledPluginLoaders()

function globKeyForPlugin(id: OptionalPluginModuleId): string {
  return `./modules/${id}/index.ts`
}

function resolvePluginEntryFile(pluginsRootDir: string, id: OptionalPluginModuleId): string | undefined {
  const tsEntry = join(pluginsRootDir, id, 'index.ts')
  if (existsSync(tsEntry)) return tsEntry
  const jsEntry = join(pluginsRootDir, id, 'index.js')
  if (existsSync(jsEntry)) return jsEntry
  return undefined
}

export interface OptionalPluginLocationOptions {
  readonly pluginsRootDir?: string | undefined
}

/**
 * Checks whether an optional plugin directory is installed on disk (or bundled
 * into the production build when running from Vite-built `dist/`).
 */
export function isOptionalPluginInstalled(
  id: ClinMeshModuleId,
  options: OptionalPluginLocationOptions = {},
): boolean {
  if (!isOptionalPluginModuleId(id)) return false

  if (options.pluginsRootDir !== undefined) {
    return resolvePluginEntryFile(resolve(options.pluginsRootDir), id) !== undefined
  }

  if (IS_PRODUCTION_BUILD) {
    return BUNDLED_PLUGIN_LOADERS?.[globKeyForPlugin(id)] !== undefined
  }

  const entryFile = resolvePluginEntryFile(DEFAULT_PLUGINS_ROOT_DIR, id)
  if (entryFile === undefined) return false

  if (BUNDLED_PLUGIN_LOADERS !== undefined) {
    return BUNDLED_PLUGIN_LOADERS[globKeyForPlugin(id)] !== undefined
  }
  return true
}

/**
 * Returns the sorted list of currently installed optional plugin module IDs.
 */
export function listInstalledOptionalPlugins(
  options: OptionalPluginLocationOptions = {},
): OptionalPluginModuleId[] {
  return OPTIONAL_PLUGIN_MODULE_IDS.filter(id => isOptionalPluginInstalled(id, options))
}

/**
 * Lazily loads an optional plugin module's `index.ts` entry on demand.
 * Throws `ModuleLoaderError` with `code: 'PLUGIN_NOT_INSTALLED'` when the plugin
 * directory is absent.
 */
export async function loadOptionalPluginEntry<T = Record<string, unknown>>(
  id: OptionalPluginModuleId,
  options: OptionalPluginLocationOptions = {},
): Promise<T> {
  if (!isOptionalPluginInstalled(id, options)) {
    throw new ModuleLoaderError(
      'PLUGIN_NOT_INSTALLED',
      id,
      `Optional plugin "${id}" is not installed on this server`,
    )
  }

  if (options.pluginsRootDir !== undefined) {
    const resolvedRoot = resolve(options.pluginsRootDir)
    const entryFile = resolvePluginEntryFile(resolvedRoot, id)
    if (entryFile === undefined) {
      throw new ModuleLoaderError(
        'PLUGIN_NOT_INSTALLED',
        id,
        `Optional plugin "${id}" is not installed on this server`,
      )
    }
    if (resolvedRoot === DEFAULT_PLUGINS_ROOT_DIR && BUNDLED_PLUGIN_LOADERS !== undefined) {
      const bundled = BUNDLED_PLUGIN_LOADERS[globKeyForPlugin(id)]
      if (bundled !== undefined) {
        return (await bundled()) as T
      }
    }
    return (await import(pathToFileURL(entryFile).href)) as T
  }

  const bundled = BUNDLED_PLUGIN_LOADERS?.[globKeyForPlugin(id)]
  if (bundled !== undefined) {
    return (await bundled()) as T
  }

  const entryFile = resolvePluginEntryFile(DEFAULT_PLUGINS_ROOT_DIR, id)
  if (entryFile === undefined) {
    throw new ModuleLoaderError(
      'PLUGIN_NOT_INSTALLED',
      id,
      `Optional plugin "${id}" is not installed on this server`,
    )
  }
  return (await import(pathToFileURL(entryFile).href)) as T
}
