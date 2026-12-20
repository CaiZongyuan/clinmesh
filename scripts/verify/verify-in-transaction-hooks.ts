import { posix } from 'node:path'
import ts from 'typescript'
import {
  findSameLayerHookCycles,
  validateInTransactionHookDirection,
  type InTransactionHookEdge,
} from '../../apps/server/src/kernel/in-transaction-hooks.ts'
import {
  isClinMeshModuleId,
  type ClinMeshModuleId,
} from '../../apps/server/src/kernel/module-catalog.ts'

const KERNEL_HOOKS_SOURCE = 'apps/server/src/kernel/in-transaction-hooks.ts'

interface ParsedInTransactionHookToken {
  readonly id: string
  readonly publisherModuleId: ClinMeshModuleId
  readonly filePath: string
  readonly line: number
}

interface ImportBinding {
  readonly targetFile: string
  readonly exportedName: string
}

interface TopLevelConstBinding {
  readonly initializer: ts.Expression
  readonly typeNode?: ts.TypeNode
}

interface TopLevelOpaqueBinding {
  readonly initializer?: ts.Expression
  readonly typeNode?: ts.TypeNode
}

interface ParsedFileHookSymbols {
  readonly filePath: string
  readonly sourceFile: ts.SourceFile
  readonly imports: ReadonlyMap<string, ImportBinding>
  readonly namedReExports: ReadonlyMap<string, { readonly targetFile: string; readonly originalName: string }>
  readonly localExports: ReadonlyMap<string, string>
  readonly starReExports: readonly string[]
  readonly topLevelConstInitializers: ReadonlyMap<string, TopLevelConstBinding>
  readonly topLevelOpaqueBindings: ReadonlyMap<string, TopLevelOpaqueBinding>
  readonly localTokens: Map<string, ParsedInTransactionHookToken>
  readonly tokensByCallNode: Map<ts.CallExpression, ParsedInTransactionHookToken>
}

interface ScopeBinding {
  readonly kind: 'const' | 'opaque'
  readonly initializer?: ts.Expression
  readonly isHookRegistry: boolean
}

type ScopeFrame = Map<string, ScopeBinding>
type ClassMemberFrame = Map<string, { readonly isHookRegistry: boolean }>

interface DeclaredModuleHookEntry {
  readonly token: ParsedInTransactionHookToken
  readonly filePath: string
  readonly line: number
}

interface ResolvedScopedExpression {
  readonly filePath: string
  readonly expr: ts.Expression
  readonly scopeStack: readonly ScopeFrame[]
}

function getLineNumber(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function extractStringLiteral(expr: ts.Expression): string | undefined {
  const unwrapped = unwrapExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return undefined
}

function normalizeMemberName(name: string): string {
  return name.startsWith('#') ? name.slice(1) : name
}

function getPropertyKeyName(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name)
    || ts.isStringLiteral(name)
    || ts.isNoSubstitutionTemplateLiteral(name)
    || ts.isPrivateIdentifier(name)
  ) {
    return normalizeMemberName(name.text)
  }
  if (ts.isComputedPropertyName(name)) {
    const literal = extractStringLiteral(name.expression)
    return literal === undefined ? undefined : normalizeMemberName(literal)
  }
  return undefined
}

function resolveRelativeTarget(
  importerRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const rawJoined = posix.normalize(posix.join(posix.dirname(importerRelPath), specifier))
  if (knownFiles.has(rawJoined)) return rawJoined
  if (rawJoined.endsWith('.js')) {
    const asTs = `${rawJoined.slice(0, -3)}.ts`
    if (knownFiles.has(asTs)) return asTs
    const asTsx = `${rawJoined.slice(0, -3)}.tsx`
    if (knownFiles.has(asTsx)) return asTsx
  }
  for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = `${rawJoined}${suffix}`
    if (knownFiles.has(candidate)) return candidate
  }
  return rawJoined
}

function parseServerModulePath(relPath: string): { moduleId: string; rest: string } | undefined {
  const match = /^apps\/server\/src\/modules\/([^/]+)\/(.+)$/.exec(relPath)
  if (match === null) return undefined
  const moduleId = match[1]
  const rest = match[2]
  if (moduleId === undefined || rest === undefined) return undefined
  return { moduleId, rest }
}

function isHookRegistryIdentifierName(name: string): boolean {
  const normalized = normalizeMemberName(name)
  return (
    normalized === 'inTransactionHooks'
    || normalized.endsWith('InTransactionHooks')
    || normalized === 'hookRegistry'
    || normalized.endsWith('HookRegistry')
  )
}

function isHookRegistryTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isHookRegistryTypeNode(typeNode.type)
  }
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some(member => isHookRegistryTypeNode(member))
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = typeNode.typeName
    const text = ts.isIdentifier(typeName) ? typeName.text : typeName.right.text
    return text === 'InTransactionHookRegistry'
  }
  return false
}

function collectBindingIdentifiers(
  name: ts.BindingName,
  target: Array<{ readonly id: string; readonly propertyHint?: string }>,
): void {
  if (ts.isIdentifier(name)) {
    target.push({ id: name.text })
    return
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const element of name.elements) {
      const propHint = element.propertyName === undefined
        ? (ts.isIdentifier(element.name) ? element.name.text : undefined)
        : getPropertyKeyName(element.propertyName)
      if (ts.isIdentifier(element.name)) {
        target.push({
          id: element.name.text,
          ...(propHint === undefined ? {} : { propertyHint: propHint }),
        })
      } else {
        collectBindingIdentifiers(element.name, target)
      }
    }
    return
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingIdentifiers(element.name, target)
    }
  }
}

function isConstDeclarationList(list: ts.VariableDeclarationList): boolean {
  return (list.flags & ts.NodeFlags.Const) !== 0
}

function indexFileHeaderAndTopLevel(
  relPath: string,
  sourceFile: ts.SourceFile,
  knownFiles: ReadonlySet<string>,
): ParsedFileHookSymbols {
  const imports = new Map<string, ImportBinding>()
  const namedReExports = new Map<string, { readonly targetFile: string; readonly originalName: string }>()
  const localExports = new Map<string, string>()
  const starReExports: string[] = []
  const topLevelConstInitializers = new Map<string, TopLevelConstBinding>()
  const topLevelOpaqueBindings = new Map<string, TopLevelOpaqueBinding>()

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const specifier = extractStringLiteral(statement.moduleSpecifier)
      const targetFile = specifier === undefined
        ? undefined
        : resolveRelativeTarget(relPath, specifier, knownFiles)
      const bindings = statement.importClause?.namedBindings
      if (targetFile !== undefined && bindings !== undefined) {
        if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue
            imports.set(element.name.text, {
              targetFile,
              exportedName: element.propertyName?.text ?? element.name.text,
            })
          }
        } else if (ts.isNamespaceImport(bindings)) {
          imports.set(bindings.name.text, {
            targetFile,
            exportedName: '*',
          })
        }
      }
      continue
    }

    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const specifier = statement.moduleSpecifier === undefined
        ? undefined
        : extractStringLiteral(statement.moduleSpecifier)
      if (specifier !== undefined) {
        const targetFile = resolveRelativeTarget(relPath, specifier, knownFiles)
        if (targetFile !== undefined) {
          if (statement.exportClause === undefined) {
            starReExports.push(targetFile)
          } else if (ts.isNamedExports(statement.exportClause)) {
            for (const element of statement.exportClause.elements) {
              if (element.isTypeOnly) continue
              namedReExports.set(element.name.text, {
                targetFile,
                originalName: element.propertyName?.text ?? element.name.text,
              })
            }
          }
        }
      } else if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue
          localExports.set(element.name.text, element.propertyName?.text ?? element.name.text)
        }
      }
      continue
    }

    if (ts.isVariableStatement(statement)) {
      const isConst = isConstDeclarationList(statement.declarationList)
      for (const declaration of statement.declarationList.declarations) {
        if (isConst && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
          topLevelConstInitializers.set(declaration.name.text, {
            initializer: declaration.initializer,
            ...(declaration.type === undefined ? {} : { typeNode: declaration.type }),
          })
        } else {
          const ids: Array<{ readonly id: string; readonly propertyHint?: string }> = []
          collectBindingIdentifiers(declaration.name, ids)
          for (const { id } of ids) {
            topLevelOpaqueBindings.set(id, {
              ...(declaration.initializer === undefined ? {} : { initializer: declaration.initializer }),
              ...(declaration.type === undefined ? {} : { typeNode: declaration.type }),
            })
          }
        }
      }
      continue
    }

    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
      && statement.name !== undefined
    ) {
      topLevelOpaqueBindings.set(statement.name.text, {})
    }
  }

  return {
    filePath: relPath,
    sourceFile,
    imports,
    namedReExports,
    localExports,
    starReExports,
    topLevelConstInitializers,
    topLevelOpaqueBindings,
    localTokens: new Map(),
    tokensByCallNode: new Map(),
  }
}

/**
 * Statically parses `createInTransactionHookToken`, module `publishesHooks` /
 * `subscribesHooks` declarations, and hook registration / publication call sites
 * with lexical scoping to enforce identical direction (lower -> higher or
 * same-layer), same-layer acyclicity, and declaration completeness rules as the
 * runtime registry.
 */
export function verifyInTransactionHookBoundaries(
  serverSourceFiles: ReadonlyMap<string, ts.SourceFile>,
  knownFiles: ReadonlySet<string>,
  errors: string[],
): void {
  const tokensById = new Map<string, ParsedInTransactionHookToken>()
  const filesByPath = new Map<string, ParsedFileHookSymbols>()

  // Pass 0: Index imports, re-exports, and top-level const/opaque bindings.
  for (const [relPath, sourceFile] of [...serverSourceFiles.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    filesByPath.set(relPath, indexFileHeaderAndTopLevel(relPath, sourceFile, knownFiles))
  }

  const isKernelHookFactoryExport = (
    filePath: string,
    exportName: string,
    visited = new Set<string>(),
  ): boolean => {
    const key = `factory:${filePath}::${exportName}`
    if (visited.has(key)) return false
    visited.add(key)

    if (
      exportName === 'createInTransactionHookToken'
      && (filePath === KERNEL_HOOKS_SOURCE || filePath.startsWith('apps/server/src/kernel/'))
    ) {
      return true
    }

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return false

    const localExportTarget = fileInfo.localExports.get(exportName)
    if (localExportTarget !== undefined) {
      const imported = fileInfo.imports.get(localExportTarget)
      if (imported !== undefined && imported.exportedName !== '*') {
        if (isKernelHookFactoryExport(imported.targetFile, imported.exportedName, visited)) {
          return true
        }
      }
    }

    const reExport = fileInfo.namedReExports.get(exportName)
    if (reExport !== undefined) {
      if (isKernelHookFactoryExport(reExport.targetFile, reExport.originalName, visited)) {
        return true
      }
    }

    for (const starTarget of fileInfo.starReExports) {
      if (isKernelHookFactoryExport(starTarget, exportName, visited)) {
        return true
      }
    }

    return false
  }

  const lookupScopedBinding = (
    filePath: string,
    name: string,
    scopeStack: readonly ScopeFrame[],
  ):
    | { readonly kind: 'const'; readonly filePath: string; readonly expr: ts.Expression; readonly scopeStack: readonly ScopeFrame[]; readonly isHookRegistry: boolean }
    | { readonly kind: 'opaque'; readonly isHookRegistry: boolean }
    | { readonly kind: 'import'; readonly importBinding: ImportBinding }
    | { readonly kind: 'unbound' } => {
    for (let depth = scopeStack.length - 1; depth >= 0; depth -= 1) {
      const frame = scopeStack[depth]!
      const binding = frame.get(name)
      if (binding === undefined) continue
      if (binding.kind === 'const' && binding.initializer !== undefined) {
        return {
          kind: 'const',
          filePath,
          expr: binding.initializer,
          scopeStack: scopeStack.slice(0, depth + 1),
          isHookRegistry: binding.isHookRegistry,
        }
      }
      return { kind: 'opaque', isHookRegistry: binding.isHookRegistry }
    }

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return { kind: 'unbound' }

    const topConst = fileInfo.topLevelConstInitializers.get(name)
    if (topConst !== undefined) {
      return {
        kind: 'const',
        filePath,
        expr: topConst.initializer,
        scopeStack: [],
        isHookRegistry: isHookRegistryTypeNode(topConst.typeNode),
      }
    }

    const topOpaque = fileInfo.topLevelOpaqueBindings.get(name)
    if (topOpaque !== undefined) {
      return {
        kind: 'opaque',
        isHookRegistry: isHookRegistryTypeNode(topOpaque.typeNode),
      }
    }

    const imported = fileInfo.imports.get(name)
    if (imported !== undefined) {
      return { kind: 'import', importBinding: imported }
    }

    return { kind: 'unbound' }
  }

  const resolveExportedTarget = (
    filePath: string,
    exportName: string,
    visited: Set<string>,
  ):
    | { readonly kind: 'token'; readonly token: ParsedInTransactionHookToken }
    | { readonly kind: 'expr'; readonly filePath: string; readonly expr: ts.Expression }
    | { readonly kind: 'opaque' }
    | undefined => {
    const key = `exp:${filePath}::${exportName}`
    if (visited.has(key)) return undefined
    visited.add(key)

    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    const directToken = fileInfo.localTokens.get(exportName)
    if (directToken !== undefined) return { kind: 'token', token: directToken }

    const topConst = fileInfo.topLevelConstInitializers.get(exportName)
    if (topConst !== undefined) return { kind: 'expr', filePath, expr: topConst.initializer }

    if (fileInfo.topLevelOpaqueBindings.has(exportName)) return { kind: 'opaque' }

    const localExportTarget = fileInfo.localExports.get(exportName)
    if (localExportTarget !== undefined) {
      const targetToken = fileInfo.localTokens.get(localExportTarget)
      if (targetToken !== undefined) return { kind: 'token', token: targetToken }

      const targetConst = fileInfo.topLevelConstInitializers.get(localExportTarget)
      if (targetConst !== undefined) return { kind: 'expr', filePath, expr: targetConst.initializer }

      if (fileInfo.topLevelOpaqueBindings.has(localExportTarget)) return { kind: 'opaque' }

      const imported = fileInfo.imports.get(localExportTarget)
      if (imported !== undefined && imported.exportedName !== '*') {
        return resolveExportedTarget(imported.targetFile, imported.exportedName, visited)
      }
    }

    const reExport = fileInfo.namedReExports.get(exportName)
    if (reExport !== undefined) {
      return resolveExportedTarget(reExport.targetFile, reExport.originalName, visited)
    }

    for (const starTarget of fileInfo.starReExports) {
      const found = resolveExportedTarget(starTarget, exportName, visited)
      if (found !== undefined) return found
    }

    return undefined
  }

  const resolveObjectPropertyExpression = (
    filePath: string,
    expr: ts.Expression,
    propName: string,
    scopeStack: readonly ScopeFrame[],
    visited: Set<string>,
  ): ResolvedScopedExpression | undefined => {
    const unwrapped = unwrapExpression(expr)

    if (ts.isIdentifier(unwrapped)) {
      const key = `obj:${filePath}:${scopeStack.length}:${unwrapped.text}:${propName}`
      if (visited.has(key)) return undefined
      visited.add(key)

      const found = lookupScopedBinding(filePath, unwrapped.text, scopeStack)
      if (found.kind === 'const') {
        return resolveObjectPropertyExpression(found.filePath, found.expr, propName, found.scopeStack, visited)
      }
      if (found.kind === 'import' && found.importBinding.exportedName !== '*') {
        const exported = resolveExportedTarget(
          found.importBinding.targetFile,
          found.importBinding.exportedName,
          new Set(),
        )
        if (exported?.kind === 'expr') {
          return resolveObjectPropertyExpression(exported.filePath, exported.expr, propName, [], visited)
        }
      }
      return undefined
    }

    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (let i = unwrapped.properties.length - 1; i >= 0; i -= 1) {
        const prop = unwrapped.properties[i]!
        if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === propName) {
          return { filePath, expr: prop.initializer, scopeStack }
        }
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
          return { filePath, expr: prop.name, scopeStack }
        }
        if (ts.isSpreadAssignment(prop)) {
          const fromSpread = resolveObjectPropertyExpression(
            filePath,
            prop.expression,
            propName,
            scopeStack,
            visited,
          )
          if (fromSpread !== undefined) return fromSpread
        }
      }
    }

    return undefined
  }

  const resolveStaticString = (
    filePath: string,
    expr: ts.Expression,
    scopeStack: readonly ScopeFrame[],
    visited = new Set<string>(),
  ): string | undefined => {
    const unwrapped = unwrapExpression(expr)
    const direct = extractStringLiteral(unwrapped)
    if (direct !== undefined) return direct

    if (ts.isIdentifier(unwrapped)) {
      const key = `str:${filePath}:${scopeStack.length}:${unwrapped.text}`
      if (visited.has(key)) return undefined
      visited.add(key)

      const found = lookupScopedBinding(filePath, unwrapped.text, scopeStack)
      if (found.kind === 'const') {
        return resolveStaticString(found.filePath, found.expr, found.scopeStack, visited)
      }
      if (found.kind === 'import' && found.importBinding.exportedName !== '*') {
        const exported = resolveExportedTarget(
          found.importBinding.targetFile,
          found.importBinding.exportedName,
          new Set(),
        )
        if (exported?.kind === 'expr') {
          return resolveStaticString(exported.filePath, exported.expr, [], visited)
        }
      }
      return undefined
    }

    if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
      const propName = ts.isPropertyAccessExpression(unwrapped)
        ? normalizeMemberName(unwrapped.name.text)
        : resolveStaticString(filePath, unwrapped.argumentExpression, scopeStack, visited)
      if (propName === undefined) return undefined
      const receiver = unwrapExpression(unwrapped.expression)
      if (ts.isIdentifier(receiver)) {
        const found = lookupScopedBinding(filePath, receiver.text, scopeStack)
        if (found.kind === 'import' && found.importBinding.exportedName === '*') {
          const exported = resolveExportedTarget(found.importBinding.targetFile, propName, new Set())
          if (exported?.kind === 'expr') {
            return resolveStaticString(exported.filePath, exported.expr, [], visited)
          }
          return undefined
        }
      }
      const propExpr = resolveObjectPropertyExpression(filePath, receiver, propName, scopeStack, new Set())
      if (propExpr !== undefined) {
        return resolveStaticString(propExpr.filePath, propExpr.expr, propExpr.scopeStack, visited)
      }
    }

    return undefined
  }

  const isCreateInTransactionHookTokenCallee = (
    filePath: string,
    expr: ts.Expression,
    scopeStack: readonly ScopeFrame[],
    visited = new Set<string>(),
  ): boolean => {
    const unwrapped = unwrapExpression(expr)

    if (ts.isIdentifier(unwrapped)) {
      const key = `callee:${filePath}:${scopeStack.length}:${unwrapped.text}`
      if (visited.has(key)) return false
      visited.add(key)

      const found = lookupScopedBinding(filePath, unwrapped.text, scopeStack)
      if (found.kind === 'opaque') return false
      if (found.kind === 'const') {
        return isCreateInTransactionHookTokenCallee(found.filePath, found.expr, found.scopeStack, visited)
      }
      if (found.kind === 'import' && found.importBinding.exportedName !== '*') {
        return isKernelHookFactoryExport(found.importBinding.targetFile, found.importBinding.exportedName)
      }
      return unwrapped.text === 'createInTransactionHookToken'
    }

    if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
      const propName = ts.isPropertyAccessExpression(unwrapped)
        ? normalizeMemberName(unwrapped.name.text)
        : resolveStaticString(filePath, unwrapped.argumentExpression, scopeStack)
      if (propName === undefined) return false

      const receiver = unwrapExpression(unwrapped.expression)
      if (ts.isIdentifier(receiver)) {
        const found = lookupScopedBinding(filePath, receiver.text, scopeStack)
        if (found.kind === 'import' && found.importBinding.exportedName === '*') {
          return isKernelHookFactoryExport(found.importBinding.targetFile, propName)
        }
      }

      const propExpr = resolveObjectPropertyExpression(filePath, receiver, propName, scopeStack, new Set())
      if (propExpr !== undefined) {
        return isCreateInTransactionHookTokenCallee(propExpr.filePath, propExpr.expr, propExpr.scopeStack, visited)
      }

      return propName === 'createInTransactionHookToken'
    }

    return false
  }

  const isHookRegistryReceiverExpression = (
    filePath: string,
    expr: ts.Expression,
    scopeStack: readonly ScopeFrame[],
    classMemberStack: readonly ClassMemberFrame[],
    visited = new Set<string>(),
  ): boolean => {
    const unwrapped = unwrapExpression(expr)

    if (ts.isNewExpression(unwrapped)) {
      const callee = unwrapExpression(unwrapped.expression)
      if (ts.isIdentifier(callee) && callee.text === 'InTransactionHookRegistry') return true
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'InTransactionHookRegistry') return true
      return false
    }

    if (ts.isIdentifier(unwrapped)) {
      const key = `recv:${filePath}:${scopeStack.length}:${unwrapped.text}`
      if (visited.has(key)) return false
      visited.add(key)

      const found = lookupScopedBinding(filePath, unwrapped.text, scopeStack)
      if (found.kind === 'const') {
        if (found.isHookRegistry) return true
        if (isHookRegistryIdentifierName(unwrapped.text)) return true
        return isHookRegistryReceiverExpression(
          found.filePath,
          found.expr,
          found.scopeStack,
          classMemberStack,
          visited,
        )
      }
      if (found.kind === 'opaque') {
        if (found.isHookRegistry) return true
        return isHookRegistryIdentifierName(unwrapped.text)
      }
      return isHookRegistryIdentifierName(unwrapped.text)
    }

    if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
      const propName = ts.isPropertyAccessExpression(unwrapped)
        ? normalizeMemberName(unwrapped.name.text)
        : resolveStaticString(filePath, unwrapped.argumentExpression, scopeStack)
      if (propName === undefined) return false
      if (isHookRegistryIdentifierName(propName)) return true

      const receiver = unwrapExpression(unwrapped.expression)
      if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
        const currentClass = classMemberStack[classMemberStack.length - 1]
        if (currentClass?.get(propName)?.isHookRegistry === true) return true
      }

      const propKey = `recvProp:${filePath}:${unwrapped.pos}:${propName}`
      if (!visited.has(propKey)) {
        visited.add(propKey)
        const propExpr = resolveObjectPropertyExpression(filePath, receiver, propName, scopeStack, new Set())
        if (propExpr !== undefined) {
          return isHookRegistryReceiverExpression(
            propExpr.filePath,
            propExpr.expr,
            propExpr.scopeStack,
            classMemberStack,
            visited,
          )
        }
      }
    }

    return false
  }

  const resolveHookTokenExpression = (
    filePath: string,
    expr: ts.Expression,
    scopeStack: readonly ScopeFrame[],
    visited: Set<string>,
  ): ParsedInTransactionHookToken | undefined => {
    const unwrapped = unwrapExpression(expr)
    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return undefined

    if (ts.isCallExpression(unwrapped)) {
      return fileInfo.tokensByCallNode.get(unwrapped)
    }

    if (ts.isIdentifier(unwrapped)) {
      const key = `tok:${filePath}:${scopeStack.length}:${unwrapped.text}`
      if (visited.has(key)) return undefined
      visited.add(key)

      // Inner lexical scopes shadow top-level tokens and imports.
      let shadowed = false
      for (let depth = scopeStack.length - 1; depth >= 0; depth -= 1) {
        const binding = scopeStack[depth]!.get(unwrapped.text)
        if (binding === undefined) continue
        shadowed = true
        if (binding.kind === 'const' && binding.initializer !== undefined) {
          return resolveHookTokenExpression(
            filePath,
            binding.initializer,
            scopeStack.slice(0, depth + 1),
            visited,
          )
        }
        return undefined
      }

      if (!shadowed) {
        const directToken = fileInfo.localTokens.get(unwrapped.text)
        if (directToken !== undefined) return directToken

        const topConst = fileInfo.topLevelConstInitializers.get(unwrapped.text)
        if (topConst !== undefined) {
          return resolveHookTokenExpression(filePath, topConst.initializer, [], visited)
        }

        if (fileInfo.topLevelOpaqueBindings.has(unwrapped.text)) return undefined

        const imported = fileInfo.imports.get(unwrapped.text)
        if (imported !== undefined && imported.exportedName !== '*') {
          const exported = resolveExportedTarget(imported.targetFile, imported.exportedName, new Set())
          if (exported?.kind === 'token') return exported.token
          if (exported?.kind === 'expr') {
            return resolveHookTokenExpression(exported.filePath, exported.expr, [], visited)
          }
        }
      }

      return undefined
    }

    if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
      const propName = ts.isPropertyAccessExpression(unwrapped)
        ? normalizeMemberName(unwrapped.name.text)
        : resolveStaticString(filePath, unwrapped.argumentExpression, scopeStack)
      if (propName === undefined) return undefined

      const receiver = unwrapExpression(unwrapped.expression)
      if (ts.isIdentifier(receiver)) {
        const found = lookupScopedBinding(filePath, receiver.text, scopeStack)
        if (found.kind === 'import' && found.importBinding.exportedName === '*') {
          const exported = resolveExportedTarget(found.importBinding.targetFile, propName, new Set())
          if (exported?.kind === 'token') return exported.token
          if (exported?.kind === 'expr') {
            return resolveHookTokenExpression(exported.filePath, exported.expr, [], visited)
          }
          return undefined
        }
      }

      const propExpr = resolveObjectPropertyExpression(filePath, receiver, propName, scopeStack, new Set())
      if (propExpr !== undefined) {
        return resolveHookTokenExpression(propExpr.filePath, propExpr.expr, propExpr.scopeStack, visited)
      }
    }

    return undefined
  }

  /**
   * Traverses a SourceFile with accurate JS/TS lexical scoping and class-field tracking.
   * Statements in blocks are visited in order so `const` declarations enter scope after
   * their initializer while `let`/`var`/parameters/functions/classes always shadow outer
   * bindings as opaque.
   */
  const traverseWithScopes = (
    filePath: string,
    sourceFile: ts.SourceFile,
    visitor: (
      node: ts.Node,
      scopeStack: readonly ScopeFrame[],
      classMemberStack: readonly ClassMemberFrame[],
    ) => void,
  ): void => {
    const scopeStack: ScopeFrame[] = []
    const classMemberStack: ClassMemberFrame[] = []

    const seedBlockDeclarations = (statements: ts.NodeArray<ts.Statement>, frame: ScopeFrame): void => {
      for (const stmt of statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const ids: Array<{ readonly id: string; readonly propertyHint?: string }> = []
            collectBindingIdentifiers(decl.name, ids)
            for (const { id, propertyHint } of ids) {
              frame.set(id, {
                kind: 'opaque',
                isHookRegistry: isHookRegistryTypeNode(decl.type)
                  || (propertyHint !== undefined && isHookRegistryIdentifierName(propertyHint)),
              })
            }
          }
        } else if (
          (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt))
          && stmt.name !== undefined
        ) {
          frame.set(stmt.name.text, { kind: 'opaque', isHookRegistry: false })
        }
      }
    }

    const collectClassMembers = (classNode: ts.ClassLikeDeclaration): ClassMemberFrame => {
      const members: ClassMemberFrame = new Map()
      for (const member of classNode.members) {
        if (ts.isPropertyDeclaration(member)) {
          const propName = getPropertyKeyName(member.name)
          if (propName === undefined) continue
          const isHookReg = isHookRegistryIdentifierName(propName)
            || isHookRegistryTypeNode(member.type)
            || (
              member.initializer !== undefined
              && isHookRegistryReceiverExpression(filePath, member.initializer, scopeStack, classMemberStack)
            )
          if (isHookReg) {
            members.set(propName, { isHookRegistry: true })
          }
        } else if (ts.isConstructorDeclaration(member)) {
          const ctorScope: ScopeFrame = new Map()
          for (const param of member.parameters) {
            const isParamHookReg = isHookRegistryTypeNode(param.type)
              || (ts.isIdentifier(param.name) && isHookRegistryIdentifierName(param.name.text))
            if (ts.isIdentifier(param.name)) {
              ctorScope.set(param.name.text, { kind: 'opaque', isHookRegistry: isParamHookReg })
              if (
                param.modifiers !== undefined
                && param.modifiers.some(mod =>
                  mod.kind === ts.SyntaxKind.PrivateKeyword
                  || mod.kind === ts.SyntaxKind.ProtectedKeyword
                  || mod.kind === ts.SyntaxKind.PublicKeyword
                  || mod.kind === ts.SyntaxKind.ReadonlyKeyword,
                )
                && isParamHookReg
              ) {
                members.set(normalizeMemberName(param.name.text), { isHookRegistry: true })
              }
            }
          }
          if (member.body !== undefined) {
            const scanCtorAssignments = (node: ts.Node): void => {
              if (
                ts.isBinaryExpression(node)
                && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
              ) {
                const lhs = unwrapExpression(node.left)
                if (
                  (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs))
                  && unwrapExpression(lhs.expression).kind === ts.SyntaxKind.ThisKeyword
                ) {
                  const memberName = ts.isPropertyAccessExpression(lhs)
                    ? normalizeMemberName(lhs.name.text)
                    : resolveStaticString(filePath, lhs.argumentExpression, [...scopeStack, ctorScope])
                  if (
                    memberName !== undefined
                    && isHookRegistryReceiverExpression(
                      filePath,
                      node.right,
                      [...scopeStack, ctorScope],
                      [...classMemberStack, members],
                    )
                  ) {
                    members.set(memberName, { isHookRegistry: true })
                  }
                }
              }
              if (ts.isFunctionLike(node) || ts.isClassLike(node)) return
              ts.forEachChild(node, scanCtorAssignments)
            }
            ts.forEachChild(member.body, scanCtorAssignments)
          }
        }
      }
      return members
    }

    const bindVariableDeclarationList = (
      list: ts.VariableDeclarationList,
      frame: ScopeFrame,
      visitChildren: boolean,
    ): void => {
      const isConst = isConstDeclarationList(list)
      for (const decl of list.declarations) {
        if (visitChildren && decl.initializer !== undefined) {
          visit(decl.initializer)
        }
        if (isConst && ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
          const isHookReg = isHookRegistryTypeNode(decl.type)
            || isHookRegistryReceiverExpression(filePath, decl.initializer, scopeStack, classMemberStack)
          frame.set(decl.name.text, {
            kind: 'const',
            initializer: decl.initializer,
            isHookRegistry: isHookReg,
          })
        } else {
          const ids: Array<{ readonly id: string; readonly propertyHint?: string }> = []
          collectBindingIdentifiers(decl.name, ids)
          const initIsHookReg = decl.initializer !== undefined
            && isHookRegistryReceiverExpression(filePath, decl.initializer, scopeStack, classMemberStack)
          for (const { id, propertyHint } of ids) {
            frame.set(id, {
              kind: 'opaque',
              isHookRegistry: isHookRegistryTypeNode(decl.type)
                || (ts.isIdentifier(decl.name) && initIsHookReg)
                || (propertyHint !== undefined && isHookRegistryIdentifierName(propertyHint)),
            })
          }
        }
      }
    }

    const visitStatementList = (statements: ts.NodeArray<ts.Statement>, frame: ScopeFrame | undefined): void => {
      for (const stmt of statements) {
        if (frame !== undefined && ts.isVariableStatement(stmt)) {
          visitor(stmt, scopeStack, classMemberStack)
          bindVariableDeclarationList(stmt.declarationList, frame, true)
          continue
        }
        visit(stmt)
      }
    }

    const visit = (node: ts.Node): void => {
      visitor(node, scopeStack, classMemberStack)

      if (ts.isSourceFile(node)) {
        visitStatementList(node.statements, undefined)
        return
      }

      if (ts.isBlock(node) || ts.isModuleBlock(node)) {
        const frame: ScopeFrame = new Map()
        seedBlockDeclarations(node.statements, frame)
        scopeStack.push(frame)
        try {
          visitStatementList(node.statements, frame)
        } finally {
          scopeStack.pop()
        }
        return
      }

      if (ts.isCaseBlock(node)) {
        const frame: ScopeFrame = new Map()
        for (const clause of node.clauses) {
          seedBlockDeclarations(clause.statements, frame)
        }
        scopeStack.push(frame)
        try {
          for (const clause of node.clauses) {
            if (ts.isCaseClause(clause)) visit(clause.expression)
            visitStatementList(clause.statements, frame)
          }
        } finally {
          scopeStack.pop()
        }
        return
      }

      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const members = collectClassMembers(node)
        classMemberStack.push(members)
        const classNameFrame: ScopeFrame | undefined = ts.isClassExpression(node) && node.name !== undefined
          ? new Map([[node.name.text, { kind: 'opaque', isHookRegistry: false }]])
          : undefined
        if (classNameFrame !== undefined) scopeStack.push(classNameFrame)
        try {
          ts.forEachChild(node, visit)
        } finally {
          if (classNameFrame !== undefined) scopeStack.pop()
          classMemberStack.pop()
        }
        return
      }

      if (
        ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node)
        || ts.isConstructorDeclaration(node)
        || ts.isGetAccessorDeclaration(node)
        || ts.isSetAccessorDeclaration(node)
      ) {
        const paramFrame: ScopeFrame = new Map()
        if (ts.isFunctionExpression(node) && node.name !== undefined) {
          paramFrame.set(node.name.text, { kind: 'opaque', isHookRegistry: false })
        }
        for (const param of node.parameters) {
          const ids: Array<{ readonly id: string; readonly propertyHint?: string }> = []
          collectBindingIdentifiers(param.name, ids)
          const paramTypeIsHookReg = isHookRegistryTypeNode(param.type)
          for (const { id, propertyHint } of ids) {
            paramFrame.set(id, {
              kind: 'opaque',
              isHookRegistry: (ts.isIdentifier(param.name) && paramTypeIsHookReg)
                || (propertyHint !== undefined && isHookRegistryIdentifierName(propertyHint)),
            })
          }
        }
        scopeStack.push(paramFrame)
        try {
          for (const param of node.parameters) {
            if (param.initializer !== undefined) visit(param.initializer)
          }
          if (node.body !== undefined) visit(node.body)
        } finally {
          scopeStack.pop()
        }
        return
      }

      if (ts.isForStatement(node)) {
        const frame: ScopeFrame = new Map()
        scopeStack.push(frame)
        try {
          if (node.initializer !== undefined) {
            if (ts.isVariableDeclarationList(node.initializer)) {
              bindVariableDeclarationList(node.initializer, frame, true)
            } else {
              visit(node.initializer)
            }
          }
          if (node.condition !== undefined) visit(node.condition)
          if (node.incrementor !== undefined) visit(node.incrementor)
          visit(node.statement)
        } finally {
          scopeStack.pop()
        }
        return
      }

      if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
        const frame: ScopeFrame = new Map()
        scopeStack.push(frame)
        try {
          visit(node.expression)
          if (ts.isVariableDeclarationList(node.initializer)) {
            bindVariableDeclarationList(node.initializer, frame, false)
          } else {
            visit(node.initializer)
          }
          visit(node.statement)
        } finally {
          scopeStack.pop()
        }
        return
      }

      if (ts.isCatchClause(node)) {
        const frame: ScopeFrame = new Map()
        if (node.variableDeclaration !== undefined) {
          const ids: Array<{ readonly id: string; readonly propertyHint?: string }> = []
          collectBindingIdentifiers(node.variableDeclaration.name, ids)
          for (const { id } of ids) {
            frame.set(id, { kind: 'opaque', isHookRegistry: false })
          }
        }
        scopeStack.push(frame)
        try {
          visit(node.block)
        } finally {
          scopeStack.pop()
        }
        return
      }

      ts.forEachChild(node, visit)
    }

    visit(sourceFile)
  }

  // Pass 1: Parse all `createInTransactionHookToken` calls (including aliased & namespace imports).
  for (const [relPath, fileInfo] of filesByPath) {
    if (relPath === KERNEL_HOOKS_SOURCE) continue

    const parseTokenCall = (
      call: ts.CallExpression,
      scopeStack: readonly ScopeFrame[],
    ): ParsedInTransactionHookToken | undefined => {
      const line = getLineNumber(fileInfo.sourceFile, call.getStart(fileInfo.sourceFile))
      const idArg = call.arguments[0]
      const id = idArg === undefined ? undefined : resolveStaticString(relPath, idArg, scopeStack)
      if (id === undefined || id.trim().length === 0) {
        errors.push(
          `${relPath}:${line}: createInTransactionHookToken must use a non-empty static string literal id`,
        )
        return undefined
      }
      const trimmedId = id.trim()

      const optionsArg = call.arguments[1]
      const publisherProp = optionsArg === undefined
        ? undefined
        : resolveObjectPropertyExpression(relPath, optionsArg, 'publisherModuleId', scopeStack, new Set())
      if (publisherProp === undefined) {
        errors.push(
          `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") must pass options declaring a static publisherModuleId`,
        )
        return undefined
      }

      const publisherModuleId = resolveStaticString(
        publisherProp.filePath,
        publisherProp.expr,
        publisherProp.scopeStack,
      )
      if (publisherModuleId === undefined) {
        errors.push(
          `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") must declare a static string literal publisherModuleId`,
        )
        return undefined
      }

      if (!isClinMeshModuleId(publisherModuleId)) {
        errors.push(
          `${relPath}:${line}: createInTransactionHookToken("${trimmedId}") has unknown publisherModuleId "${publisherModuleId}" (must be a module ID in CLINMESH_MODULE_CATALOG)`,
        )
        return undefined
      }

      const ownerModule = parseServerModulePath(relPath)
      if (ownerModule === undefined) {
        errors.push(
          `${relPath}:${line}: in-transaction hook token "${trimmedId}" must be defined inside its publisher module "apps/server/src/modules/${publisherModuleId}/"`,
        )
      } else if (ownerModule.moduleId !== publisherModuleId) {
        errors.push(
          `${relPath}:${line}: in-transaction hook token "${trimmedId}" defined in module "${ownerModule.moduleId}" must declare publisherModuleId "${ownerModule.moduleId}" (got "${publisherModuleId}")`,
        )
      }

      return {
        id: trimmedId,
        publisherModuleId,
        filePath: relPath,
        line,
      }
    }

    traverseWithScopes(relPath, fileInfo.sourceFile, (node, scopeStack) => {
      if (!ts.isCallExpression(node)) return
      if (!isCreateInTransactionHookTokenCallee(relPath, node.expression, scopeStack)) return

      const parsed = parseTokenCall(node, scopeStack)
      if (parsed === undefined) return

      const existing = tokensById.get(parsed.id)
      if (existing !== undefined) {
        errors.push(
          `${relPath}:${parsed.line}: duplicate in-transaction hook token id "${parsed.id}" (already defined at ${existing.filePath}:${existing.line})`,
        )
      } else {
        tokensById.set(parsed.id, parsed)
      }
      fileInfo.tokensByCallNode.set(node, parsed)
    })

    // Bind top-level `const TOKEN = createInTransactionHookToken(...)` entries into localTokens.
    for (const [name, binding] of fileInfo.topLevelConstInitializers) {
      const unwrapped = unwrapExpression(binding.initializer)
      if (ts.isCallExpression(unwrapped)) {
        const parsed = fileInfo.tokensByCallNode.get(unwrapped)
        if (parsed !== undefined) {
          fileInfo.localTokens.set(name, parsed)
        }
      }
    }
  }

  const resolveHookTokenArray = (
    filePath: string,
    expr: ts.Expression,
    label: string,
    fallbackLine: number,
    scopeStack: readonly ScopeFrame[],
    visited = new Set<string>(),
  ): DeclaredModuleHookEntry[] => {
    const fileInfo = filesByPath.get(filePath)
    if (fileInfo === undefined) return []
    const unwrapped = unwrapExpression(expr)

    if (ts.isArrayLiteralExpression(unwrapped)) {
      const entries: DeclaredModuleHookEntry[] = []
      for (const element of unwrapped.elements) {
        const elementLine = getLineNumber(fileInfo.sourceFile, element.getStart(fileInfo.sourceFile))
        if (ts.isSpreadElement(element)) {
          entries.push(
            ...resolveHookTokenArray(filePath, element.expression, label, elementLine, scopeStack, visited),
          )
          continue
        }
        const token = resolveHookTokenExpression(filePath, element, scopeStack, new Set())
        if (token === undefined) {
          errors.push(
            `${filePath}:${elementLine}: ${label} entry must be a statically analyzable InTransactionHookToken reference`,
          )
          continue
        }
        entries.push({ token, filePath, line: elementLine })
      }
      return entries
    }

    if (ts.isIdentifier(unwrapped)) {
      const visitKey = `arr:${filePath}:${scopeStack.length}:${unwrapped.text}`
      if (!visited.has(visitKey)) {
        visited.add(visitKey)
        const found = lookupScopedBinding(filePath, unwrapped.text, scopeStack)
        if (found.kind === 'const') {
          return resolveHookTokenArray(
            found.filePath,
            found.expr,
            label,
            fallbackLine,
            found.scopeStack,
            visited,
          )
        }
        if (found.kind === 'import' && found.importBinding.exportedName !== '*') {
          const exported = resolveExportedTarget(
            found.importBinding.targetFile,
            found.importBinding.exportedName,
            new Set(),
          )
          if (exported?.kind === 'expr') {
            return resolveHookTokenArray(
              exported.filePath,
              exported.expr,
              label,
              fallbackLine,
              [],
              visited,
            )
          }
        }
      }
    }

    errors.push(
      `${filePath}:${fallbackLine}: ${label} must be a statically analyzable array of InTransactionHookToken references`,
    )
    return []
  }

  // Pass 2: Parse publishesHooks and subscribesHooks in apps/server/src/modules/<id>/module.ts.
  const declaredPublishesByModule = new Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>()
  const declaredSubscribesByModule = new Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>()

  const getOrCreateModuleHookMap = (
    outer: Map<ClinMeshModuleId, Map<string, DeclaredModuleHookEntry>>,
    moduleId: ClinMeshModuleId,
  ): Map<string, DeclaredModuleHookEntry> => {
    const existing = outer.get(moduleId)
    if (existing !== undefined) return existing
    const created = new Map<string, DeclaredModuleHookEntry>()
    outer.set(moduleId, created)
    return created
  }

  for (const [relPath, fileInfo] of filesByPath) {
    const serverModule = parseServerModulePath(relPath)
    if (serverModule === undefined || serverModule.rest !== 'module.ts') continue
    if (!isClinMeshModuleId(serverModule.moduleId)) continue
    const moduleId = serverModule.moduleId

    traverseWithScopes(relPath, fileInfo.sourceFile, (node, scopeStack) => {
      if (!ts.isObjectLiteralExpression(node)) return
      let declaredId: string | undefined
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === 'id') {
          declaredId = resolveStaticString(relPath, prop.initializer, scopeStack)
        }
      }
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
        const key = getPropertyKeyName(prop.name)
        if (key !== 'publishesHooks' && key !== 'subscribesHooks') continue
        const propLine = getLineNumber(fileInfo.sourceFile, prop.getStart(fileInfo.sourceFile))
        if (declaredId !== undefined && declaredId !== moduleId) {
          errors.push(
            `${relPath}:${propLine}: module definition id "${declaredId}" does not match directory module "${moduleId}"`,
          )
        }
        const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
        const entries = resolveHookTokenArray(relPath, valueExpr, key, propLine, scopeStack)
        const seenInArray = new Set<string>()
        for (const entry of entries) {
          if (seenInArray.has(entry.token.id)) {
            errors.push(
              `${entry.filePath}:${entry.line}: duplicate hook "${entry.token.id}" in ${key} of module "${moduleId}"`,
            )
            continue
          }
          seenInArray.add(entry.token.id)
          if (key === 'publishesHooks') {
            if (entry.token.publisherModuleId !== moduleId) {
              errors.push(
                `${entry.filePath}:${entry.line}: module "${moduleId}" declares publishesHooks for "${entry.token.id}", but its token publisherModuleId is "${entry.token.publisherModuleId}"`,
              )
              continue
            }
            getOrCreateModuleHookMap(declaredPublishesByModule, moduleId).set(entry.token.id, entry)
          } else {
            getOrCreateModuleHookMap(declaredSubscribesByModule, moduleId).set(entry.token.id, entry)
          }
        }
      }
    })
  }

  // Pass 3: Validate declared subscribesHooks direction, publisher declaration, and collect same-layer edges.
  const sameLayerEdges: InTransactionHookEdge[] = []
  for (const [subscriberModuleId, subscribedMap] of [...declaredSubscribesByModule.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    for (const entry of [...subscribedMap.values()].toSorted((a, b) => a.token.id.localeCompare(b.token.id))) {
      const publisherModuleId = entry.token.publisherModuleId
      const direction = validateInTransactionHookDirection(publisherModuleId, subscriberModuleId)
      if (!direction.ok) {
        errors.push(
          `${entry.filePath}:${entry.line}: forbidden higher-to-lower in-transaction hook subscription: module "${subscriberModuleId}" (L${direction.subscriberLayer}) cannot subscribe to hook "${entry.token.id}" published by "${publisherModuleId}" (L${direction.publisherLayer})`,
        )
      }
      if (!declaredPublishesByModule.get(publisherModuleId)?.has(entry.token.id)) {
        errors.push(
          `${entry.filePath}:${entry.line}: undeclared in-transaction hook publisher: module "${subscriberModuleId}" declares subscribesHooks for "${entry.token.id}", but "${publisherModuleId}" does not declare it in publishesHooks`,
        )
      }
      if (direction.ok && direction.subscriberLayer === direction.publisherLayer) {
        sameLayerEdges.push({ publisherModuleId, subscriberModuleId })
      }
    }
  }

  // Pass 4: Validate hook registration and publication call sites outside kernel/.
  for (const [relPath, fileInfo] of filesByPath) {
    if (relPath.startsWith('apps/server/src/kernel/')) continue
    const callerModule = parseServerModulePath(relPath)

    traverseWithScopes(relPath, fileInfo.sourceFile, (node, scopeStack, classMemberStack) => {
      if (!ts.isCallExpression(node)) return
      const callee = unwrapExpression(node.expression)

      let receiver: ts.Expression | undefined
      let methodName: string | undefined
      if (ts.isPropertyAccessExpression(callee)) {
        receiver = callee.expression
        methodName = normalizeMemberName(callee.name.text)
      } else if (ts.isElementAccessExpression(callee)) {
        receiver = callee.expression
        methodName = resolveStaticString(relPath, callee.argumentExpression, scopeStack)
      } else if (ts.isIdentifier(callee)) {
        methodName = callee.text
      }
      if (methodName === undefined) return

      const isHookRegistryReceiver = receiver !== undefined
        && isHookRegistryReceiverExpression(relPath, receiver, scopeStack, classMemberStack)

      if (methodName === 'publishHook' || methodName === 'publish') {
        const line = getLineNumber(fileInfo.sourceFile, node.getStart(fileInfo.sourceFile))
        const arg0 = node.arguments[0]
        const token = arg0 === undefined
          ? undefined
          : resolveHookTokenExpression(relPath, arg0, scopeStack, new Set())

        if (token === undefined) {
          if (methodName === 'publishHook' || (methodName === 'publish' && isHookRegistryReceiver)) {
            errors.push(
              `${relPath}:${line}: ${methodName}() must pass a statically analyzable InTransactionHookToken`,
            )
          }
          return
        }

        if (!declaredPublishesByModule.get(token.publisherModuleId)?.has(token.id)) {
          errors.push(
            `${relPath}:${line}: undeclared in-transaction hook publication "${token.id}": module "${token.publisherModuleId}" must declare it in publishesHooks`,
          )
        }
        if (callerModule !== undefined && callerModule.moduleId !== token.publisherModuleId) {
          errors.push(
            `${relPath}:${line}: module "${callerModule.moduleId}" cannot publish in-transaction hook "${token.id}" owned by "${token.publisherModuleId}"`,
          )
        }

        const arg2 = node.arguments[2]
        if (methodName === 'publish' && arg2 !== undefined) {
          const publisherOpt = resolveObjectPropertyExpression(
            relPath,
            arg2,
            'publisherModuleId',
            scopeStack,
            new Set(),
          )
          if (publisherOpt !== undefined) {
            const explicitPublisherId = resolveStaticString(
              publisherOpt.filePath,
              publisherOpt.expr,
              publisherOpt.scopeStack,
            )
            if (explicitPublisherId === undefined) {
              errors.push(
                `${relPath}:${line}: publish() options.publisherModuleId for "${token.id}" must be a statically analyzable string literal`,
              )
            } else if (!isClinMeshModuleId(explicitPublisherId)) {
              errors.push(
                `${relPath}:${line}: publish() options.publisherModuleId "${explicitPublisherId}" for "${token.id}" is unknown (must be a module ID in CLINMESH_MODULE_CATALOG)`,
              )
            } else if (explicitPublisherId !== token.publisherModuleId) {
              errors.push(
                `${relPath}:${line}: publish() options.publisherModuleId "${explicitPublisherId}" conflicts with hook "${token.id}" owner "${token.publisherModuleId}"`,
              )
            } else if (callerModule !== undefined && callerModule.moduleId !== explicitPublisherId) {
              errors.push(
                `${relPath}:${line}: module "${callerModule.moduleId}" cannot publish in-transaction hook "${token.id}" as "${explicitPublisherId}"`,
              )
            }
          }
        }
        return
      }

      if (methodName === 'register' || methodName === 'subscribe') {
        const line = getLineNumber(fileInfo.sourceFile, node.getStart(fileInfo.sourceFile))
        const arg0 = node.arguments[0]
        const arg1 = node.arguments[1]
        const token = arg0 === undefined
          ? undefined
          : resolveHookTokenExpression(relPath, arg0, scopeStack, new Set())
        const subscriberProp = arg1 === undefined
          ? undefined
          : resolveObjectPropertyExpression(relPath, arg1, 'subscriberModuleId', scopeStack, new Set())

        if (token === undefined) {
          if (
            (subscriberProp !== undefined && (methodName === 'register' || isHookRegistryReceiver))
            || (methodName === 'register' && isHookRegistryReceiver)
          ) {
            errors.push(
              `${relPath}:${line}: in-transaction hook registration must pass a statically analyzable InTransactionHookToken`,
            )
          }
          return
        }

        const subscriberModuleId = subscriberProp !== undefined
          ? resolveStaticString(subscriberProp.filePath, subscriberProp.expr, subscriberProp.scopeStack)
          : arg1 !== undefined
            ? resolveStaticString(relPath, arg1, scopeStack)
            : undefined

        if (subscriberModuleId === undefined) {
          errors.push(
            `${relPath}:${line}: in-transaction hook registration for "${token.id}" must specify a statically analyzable subscriberModuleId`,
          )
          return
        }
        if (!isClinMeshModuleId(subscriberModuleId)) {
          errors.push(
            `${relPath}:${line}: in-transaction hook registration for "${token.id}" has unknown subscriberModuleId "${subscriberModuleId}" (must be a module ID in CLINMESH_MODULE_CATALOG)`,
          )
          return
        }

        if (callerModule !== undefined && callerModule.moduleId !== subscriberModuleId) {
          errors.push(
            `${relPath}:${line}: module "${callerModule.moduleId}" cannot register in-transaction hook "${token.id}" on behalf of "${subscriberModuleId}"`,
          )
        }
        const direction = validateInTransactionHookDirection(token.publisherModuleId, subscriberModuleId)
        if (!direction.ok) {
          errors.push(
            `${relPath}:${line}: forbidden higher-to-lower in-transaction hook registration: module "${subscriberModuleId}" (L${direction.subscriberLayer}) cannot subscribe to hook "${token.id}" published by "${token.publisherModuleId}" (L${direction.publisherLayer})`,
          )
        }
        if (!declaredPublishesByModule.get(token.publisherModuleId)?.has(token.id)) {
          errors.push(
            `${relPath}:${line}: undeclared in-transaction hook registration for "${token.id}": publisher "${token.publisherModuleId}" must declare it in publishesHooks`,
          )
        }
        if (!declaredSubscribesByModule.get(subscriberModuleId)?.has(token.id)) {
          errors.push(
            `${relPath}:${line}: undeclared in-transaction hook registration for "${token.id}": subscriber "${subscriberModuleId}" must declare it in subscribesHooks`,
          )
        }
        if (direction.ok && direction.subscriberLayer === direction.publisherLayer) {
          sameLayerEdges.push({
            publisherModuleId: token.publisherModuleId,
            subscriberModuleId,
          })
        }
      }
    })
  }

  // Pass 5: Same-layer cycle detection across all declared & registered edges.
  for (const { layer, cycle } of findSameLayerHookCycles(sameLayerEdges)) {
    errors.push(
      `apps/server/src/modules: same-layer L${layer} in-transaction hook cycle detected: ${cycle.join(' -> ')}`,
    )
  }
}
