import { realpathSync } from 'node:fs'
import { slash } from '@vitest/utils/helpers'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'pathe'
import pm from 'picomatch'

const WINDOWS_DRIVE_PREFIX_RE = /^[a-z]:\//i
const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:\/?$/i
const WINDOWS_BACKSLASH_PATH_RE = /^!*(?:[a-z]:\\|\\\\)/i
const DRIVE_PREFIX_RE = /(^|[!{,|(])([a-z]:\/)/g
const LEADING_BANGS_RE = /^!+/
const LEADING_DOT_SLASH_RE = /^(?:\.\/)+/
const EXTGLOB_PREFIX_RE = /^[@+*?!]\(/
const GLOB_ESCAPE_RE = /\\([*?()[\]{}!+@])/g
const MAX_BRANCH_DEPTH = 8

interface ParsedTrigger {
  pattern: string
  unnegated: string
  isNegated: boolean
  wholeNegatedExtglob: boolean
}

interface NegatedRule {
  match: (input: string) => boolean
  matchAbs: boolean
  matchRel: boolean
  matchParent: boolean
}

function normalizePath(filePath: string): string {
  const normalized = normalize(filePath)
  return normalized.length > 1 &&
    normalized.endsWith('/') &&
    !WINDOWS_DRIVE_ROOT_RE.test(normalized)
    ? normalized.slice(0, -1)
    : normalized
}

function normalizeGlobPattern(rawPattern: string): string {
  let result: string
  if (rawPattern.includes('/') && !WINDOWS_BACKSLASH_PATH_RE.test(rawPattern)) {
    result = rawPattern.replace(/\\(?![*?()[\]{}!+@])/g, '/')
  } else if (rawPattern.startsWith('\\!')) {
    result = `\\!${rawPattern.slice(2).replace(/\\(?![()[\]{}])/g, '/')}`
  } else {
    result = rawPattern.replace(/\\(?![()[\]{}])/g, '/')
  }
  return result.replace(DRIVE_PREFIX_RE, (_, prefix: string, drive: string) => {
    return prefix + drive.toUpperCase()
  })
}

function isFilesystemRoot(filePath: string): boolean {
  return filePath === '/' || WINDOWS_DRIVE_ROOT_RE.test(filePath)
}

function isPathInsideRoot(rel: string): boolean {
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

function findMatchingDelimiter(
  str: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0
  for (let i = openIndex; i < str.length; i++) {
    const ch = str[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === openChar) {
      depth++
    } else if (ch === closeChar) {
      depth--
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

function splitTopLevel(str: string, separator: string): string[] {
  const parts: string[] = []
  let braceDepth = 0
  let parenDepth = 0
  let start = 0
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') {
      braceDepth++
    } else if (ch === '}') {
      braceDepth--
    } else if (ch === '(') {
      parenDepth++
    } else if (ch === ')') {
      parenDepth--
    } else if (ch === separator && braceDepth === 0 && parenDepth === 0) {
      parts.push(str.slice(start, i))
      start = i + 1
    }
  }
  parts.push(str.slice(start))
  return parts
}

function extractLeadingBranches(pattern: string, depth = 0): string[] {
  if (depth >= MAX_BRANCH_DEPTH) {
    return [pattern]
  }
  if (pattern.startsWith('{')) {
    const end = findMatchingDelimiter(pattern, 0, '{', '}')
    if (end !== -1) {
      const rest = pattern.slice(end + 1)
      return splitTopLevel(pattern.slice(1, end), ',').flatMap((part) =>
        extractLeadingBranches(part + rest, depth + 1),
      )
    }
  }
  if (EXTGLOB_PREFIX_RE.test(pattern)) {
    const end = findMatchingDelimiter(pattern, 1, '(', ')')
    if (end !== -1) {
      const rest = pattern.slice(end + 1)
      return splitTopLevel(pattern.slice(2, end), '|').flatMap((part) =>
        extractLeadingBranches(part + rest, depth + 1),
      )
    }
  }
  return [pattern]
}

function safeRealpath(filePath: string): string {
  const normalized = normalizePath(filePath)
  if (!isAbsolute(normalized)) {
    return normalized
  }
  let current = normalized
  const suffix: string[] = []
  // Walk up to the nearest existing ancestor so deleted files under symlinked roots still resolve
  while (true) {
    try {
      const real = normalizePath(realpathSync(current))
      return suffix.length ? join(real, ...suffix.reverse()) : real
    } catch {
      if (WINDOWS_DRIVE_ROOT_RE.test(current)) {
        return normalized
      }
      const parent = dirname(current)
      if (parent === current) {
        return normalized
      }
      suffix.push(basename(current))
      current = parent
    }
  }
}

function parseTrigger(rawPattern: string): ParsedTrigger {
  const pattern = normalizeGlobPattern(rawPattern)
  const scanned = pm.scan(pattern)
  const leadingBangs = scanned.prefix.match(LEADING_BANGS_RE)?.[0].length ?? 0
  const unnegated = leadingBangs ? pattern.slice(leadingBangs) : pattern
  const wholeNegatedExtglob =
    unnegated.startsWith('!(') &&
    findMatchingDelimiter(unnegated, 1, '(', ')') === unnegated.length - 1
  return {
    pattern,
    unnegated,
    isNegated: leadingBangs % 2 === 1,
    wholeNegatedExtglob,
  }
}

function classifyBranch(branch: string): 'abs' | 'parent' | 'rel' {
  if (
    branch.startsWith('/') ||
    WINDOWS_DRIVE_PREFIX_RE.test(branch) ||
    branch === '**' ||
    branch.startsWith('**/')
  ) {
    return 'abs'
  }
  const stripped = branch.replace(LEADING_DOT_SLASH_RE, '')
  if (stripped === '..' || stripped.startsWith('../')) {
    return 'parent'
  }
  return 'rel'
}

export function createForceRerunMatcher(
  triggers: string[],
  root: string,
): (file: string) => boolean {
  if (!triggers.length) {
    return () => false
  }

  const normalizedRoot = normalizePath(root)
  const absPositive: string[] = []
  const relPositive: string[] = []
  const parentPositive: string[] = []
  const negatedRules: NegatedRule[] = []

  for (const trigger of triggers) {
    const { pattern, unnegated, isNegated, wholeNegatedExtglob } = parseTrigger(trigger)
    let matchAbs = false
    let matchRel = false
    let matchParent = false
    for (const branch of extractLeadingBranches(unnegated)) {
      const kind = classifyBranch(branch)
      if (kind === 'abs') {
        matchAbs = true
      } else if (kind === 'parent') {
        matchParent = true
      } else {
        matchRel = true
      }
    }

    if (isNegated || wholeNegatedExtglob) {
      negatedRules.push({ match: pm(pattern, { dot: true }), matchAbs, matchRel, matchParent })
      continue
    }
    if (matchAbs) {
      absPositive.push(pattern)
    }
    if (matchRel) {
      relPositive.push(pattern)
    }
    if (matchParent) {
      parentPositive.push(pattern)
    }
  }

  const matchAbsPositive = absPositive.length ? pm(absPositive, { dot: true }) : undefined
  const matchRelPositive = relPositive.length ? pm(relPositive, { dot: true }) : undefined
  const matchParentPositive = parentPositive.length ? pm(parentPositive, { dot: true }) : undefined

  let cachedRealRoot: string | undefined
  const getRealRoot = () => (cachedRealRoot ??= safeRealpath(normalizedRoot))

  return (file: string): boolean => {
    const slashedFile = slash(file)
    const normalizedFile = normalizePath(
      isAbsolute(slashedFile) ? slashedFile : resolve(normalizedRoot, slashedFile),
    )

    if (matchAbsPositive?.(normalizedFile)) {
      return true
    }

    let cachedRealFile: string | undefined
    const getRealFile = () => (cachedRealFile ??= safeRealpath(normalizedFile))
    const relFromRoot = relative(normalizedRoot, normalizedFile)
    const insideRoot = isPathInsideRoot(relFromRoot)

    let resolvedRel: string | null | undefined
    const getRelativeInsideRoot = (): string | undefined => {
      if (resolvedRel !== undefined) {
        return resolvedRel ?? undefined
      }
      if (insideRoot) {
        resolvedRel = relFromRoot
        return relFromRoot
      }
      const realRoot = getRealRoot()
      if (realRoot !== normalizedRoot) {
        const relFromRealRoot = relative(realRoot, normalizedFile)
        if (isPathInsideRoot(relFromRealRoot)) {
          resolvedRel = relFromRealRoot
          return relFromRealRoot
        }
      }
      const realFile = getRealFile()
      if (realFile !== normalizedFile) {
        const relFromRealFile = relative(realRoot, realFile)
        if (isPathInsideRoot(relFromRealFile)) {
          resolvedRel = relFromRealFile
          return relFromRealFile
        }
      }
      resolvedRel = null
      return undefined
    }

    let cachedAbsCandidates: string[] | undefined
    const getAbsCandidates = (): string[] => {
      if (cachedAbsCandidates) {
        return cachedAbsCandidates
      }
      const candidates = [normalizedFile]
      const realRoot = getRealRoot()
      if (realRoot !== normalizedRoot) {
        if (insideRoot) {
          candidates.push(join(realRoot, relFromRoot))
        } else {
          const relFromRealRoot = relative(realRoot, normalizedFile)
          if (isPathInsideRoot(relFromRealRoot)) {
            candidates.push(join(normalizedRoot, relFromRealRoot))
          }
        }
      }
      if (candidates.length === 1 && !insideRoot) {
        const realFile = getRealFile()
        if (realFile !== normalizedFile) {
          candidates.push(realFile)
          if (realRoot !== normalizedRoot) {
            const relFromRealRoot = relative(realRoot, realFile)
            if (isPathInsideRoot(relFromRealRoot)) {
              candidates.push(join(normalizedRoot, relFromRealRoot))
            }
          }
        }
      }
      cachedAbsCandidates = candidates
      return candidates
    }

    let cachedParentCandidates: string[] | undefined
    const getParentCandidates = (): string[] => {
      if (cachedParentCandidates) {
        return cachedParentCandidates
      }
      const candidates: string[] = []
      if (!isAbsolute(relFromRoot)) {
        candidates.push(relFromRoot)
      }
      const realRel = relative(getRealRoot(), getRealFile())
      if (!isAbsolute(realRel) && !candidates.includes(realRel)) {
        candidates.push(realRel)
      }
      cachedParentCandidates = candidates
      return candidates
    }

    if (
      matchAbsPositive &&
      getAbsCandidates()
        .slice(1)
        .some((c) => matchAbsPositive(c))
    ) {
      return true
    }

    if (matchRelPositive) {
      const rel = getRelativeInsideRoot()
      if (rel !== undefined && matchRelPositive(rel)) {
        return true
      }
    }

    if (matchParentPositive && getParentCandidates().some((c) => matchParentPositive(c))) {
      return true
    }

    for (const rule of negatedRules) {
      const candidates: string[] = []
      if (rule.matchAbs) {
        candidates.push(...getAbsCandidates())
      }
      if (rule.matchRel) {
        const rel = getRelativeInsideRoot()
        if (rel !== undefined) {
          candidates.push(rel)
        }
      }
      if (rule.matchParent) {
        candidates.push(...getParentCandidates())
      }
      if (candidates.length && candidates.every((c) => rule.match(c))) {
        return true
      }
    }

    return false
  }
}

export function resolveForceRerunWatchPaths(triggers: string[], root: string): string[] {
  if (!triggers.length) {
    return []
  }

  const normalizedRoot = normalizePath(root)
  const paths = new Set<string>()

  for (const trigger of triggers) {
    const { unnegated, isNegated } = parseTrigger(trigger)
    if (isNegated || unnegated.startsWith('!(')) {
      continue
    }
    for (const branch of extractLeadingBranches(unnegated)) {
      const base = pm.scan(branch).base.replace(GLOB_ESCAPE_RE, '$1')
      if (!base || base === '.' || isFilesystemRoot(base)) {
        continue
      }
      const resolved = normalizePath(isAbsolute(base) ? base : resolve(normalizedRoot, base))
      if (!isFilesystemRoot(resolved)) {
        paths.add(resolved)
      }
    }
  }

  return Array.from(paths)
}
