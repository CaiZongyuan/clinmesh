import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ACTION_FIXTURES_FILE_NAME,
  BINDINGS_FILE_NAME,
  parseActionFixturesYaml,
  parseBindingsYaml,
  type ActionFixturesDocument,
  type ClinMeshBindings,
  type LoadedClinMeshOntologyPackage,
} from './bindings.ts'
import {
  MODEL_CODES,
  MODEL_FILE_NAMES,
  parseManifestJson,
  parseModelYaml,
  type LoadedOntologySuite,
  type ModelCode,
  type OntologyParseError,
  type OntologySuite,
} from './schema.ts'
import {
  validateClinMeshOntology as validateClinMeshOntologyCore,
  type ValidateClinMeshOntologyOptions,
  type ValidationReport,
} from './validator.ts'

export type {
  LoadedClinMeshOntologyPackage,
  LoadedOntologySuite,
  ValidateClinMeshOntologyOptions,
  ValidationReport,
}

export function loadOntologySuiteFromDir(dir: string): LoadedOntologySuite {
  const absDir = resolve(dir)
  const manifestPath = resolve(absDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Ontology manifest.json not found at ${manifestPath}`)
  }

  const manifest = parseManifestJson(readFileSync(manifestPath, 'utf8'))
  const suite: OntologySuite = {}
  const loadedFiles: Partial<Record<ModelCode, string>> = {}
  const parseErrors: OntologyParseError[] = []

  for (const code of MODEL_CODES) {
    const declaredRelPath = manifest.models[code]
    const relPath = declaredRelPath ?? MODEL_FILE_NAMES[code]
    const fullPath = resolve(absDir, relPath)

    if (!existsSync(fullPath)) {
      if (declaredRelPath !== undefined) {
        parseErrors.push({
          model: code,
          filePath: relPath,
          message: `Manifest declares model "${code}" at "${relPath}", but the file does not exist.`,
        })
      }
      continue
    }

    try {
      const yamlText = readFileSync(fullPath, 'utf8')
      ;(suite as Record<string, unknown>)[code] = parseModelYaml(code, yamlText)
      loadedFiles[code] = relPath
    } catch (error) {
      parseErrors.push({
        model: code,
        filePath: relPath,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    directory: absDir,
    manifest,
    suite,
    loadedFiles,
    parseErrors,
  }
}

export function loadBindingsFromFile(filePath: string): ClinMeshBindings {
  return parseBindingsYaml(readFileSync(filePath, 'utf8'))
}

export function loadActionFixturesFromFile(filePath: string): ActionFixturesDocument {
  return parseActionFixturesYaml(readFileSync(filePath, 'utf8'))
}

export function loadClinMeshOntologyPackage(dir: string): LoadedClinMeshOntologyPackage {
  const base = loadOntologySuiteFromDir(dir)
  const absDir = resolve(dir)
  const bindingParseErrors: { filePath: string; message: string }[] = []

  let bindings: ClinMeshBindings | undefined
  const bindingsPath = resolve(absDir, BINDINGS_FILE_NAME)
  if (existsSync(bindingsPath)) {
    try {
      bindings = loadBindingsFromFile(bindingsPath)
    } catch (error) {
      bindingParseErrors.push({
        filePath: BINDINGS_FILE_NAME,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let actionFixtures: ActionFixturesDocument | undefined
  const fixturesPath = resolve(absDir, ACTION_FIXTURES_FILE_NAME)
  if (existsSync(fixturesPath)) {
    try {
      actionFixtures = loadActionFixturesFromFile(fixturesPath)
    } catch (error) {
      bindingParseErrors.push({
        filePath: ACTION_FIXTURES_FILE_NAME,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const combinedParseErrors: OntologyParseError[] = [...base.parseErrors]

  return {
    ...base,
    parseErrors: combinedParseErrors,
    bindings,
    actionFixtures,
    bindingParseErrors,
  }
}

export function createRepoFileExists(repoRoot: string): (relPath: string) => boolean {
  const resolvedRoot = resolve(repoRoot)
  return (relPath: string): boolean => existsSync(resolve(resolvedRoot, relPath))
}

export interface ValidateClinMeshOntologyNodeOptions extends ValidateClinMeshOntologyOptions {
  readonly repoRoot?: string | undefined
}

export function validateClinMeshOntology(
  options: ValidateClinMeshOntologyNodeOptions,
): ValidationReport {
  const { repoRoot, fileExists, ...rest } = options
  const resolvedFileExists =
    fileExists ?? (repoRoot !== undefined ? createRepoFileExists(repoRoot) : undefined)
  return validateClinMeshOntologyCore({
    ...rest,
    fileExists: resolvedFileExists,
  })
}
