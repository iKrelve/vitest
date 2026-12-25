import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createForceRerunMatcher,
  resolveForceRerunWatchPaths,
} from '../../../packages/vitest/src/node/force-rerun'

const dirs: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vitest-force-rerun-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('createForceRerunMatcher', () => {
  it('returns false when triggers are empty', () => {
    const match = createForceRerunMatcher([], '/repo/app')
    expect(match('/repo/app/package.json')).toBe(false)
  })

  it('matches default and leading globstar patterns inside and outside root', () => {
    const match = createForceRerunMatcher(
      ['**/package.json', '**/{vitest,vite}.config.*', '**/force-watch/**'],
      '/repo/packages/app',
    )

    expect(match('/repo/packages/app/package.json')).toBe(true)
    expect(match('/repo/packages/app/sub/package.json')).toBe(true)
    expect(match('/repo/package.json')).toBe(true)
    expect(match('/repo/packages/app/vitest.config.ts')).toBe(true)
    expect(match('/repo/packages/app/vite.config.mts')).toBe(true)
    expect(match('/repo/packages/app/force-watch/trigger.js')).toBe(true)
    expect(match('/repo/.hidden/vitest.config.ts')).toBe(true)
    expect(match('/repo/packages/app/src/index.ts')).toBe(false)
  })

  it('matches relative paths, ./ prefixes, and subdirectory globs against root', () => {
    const match = createForceRerunMatcher(
      [
        'pnpm-lock.yaml',
        './trigger.js',
        'dist/index.js',
        'config/*.json',
        './generated/**',
        '.config/*.json',
      ],
      '/repo/app',
    )

    expect(match('/repo/app/pnpm-lock.yaml')).toBe(true)
    expect(match('/repo/app/trigger.js')).toBe(true)
    expect(match('/repo/app/dist/index.js')).toBe(true)
    expect(match('/repo/app/config/settings.json')).toBe(true)
    expect(match('/repo/app/config/.hidden.json')).toBe(true)
    expect(match('/repo/app/config/nested/settings.json')).toBe(false)
    expect(match('/repo/app/generated/a/b.ts')).toBe(true)
    expect(match('/repo/app/.config/app.json')).toBe(true)
    expect(match('/repo/app/src/pnpm-lock.yaml')).toBe(false)
    expect(match('/repo/app/src/index.ts')).toBe(false)
  })

  it('does not match files outside root with relative patterns', () => {
    const match = createForceRerunMatcher(
      ['pnpm-lock.yaml', './trigger.js', 'config/*.json', './**/package.json'],
      '/repo/app',
    )

    expect(match('/repo/pnpm-lock.yaml')).toBe(false)
    expect(match('/repo/trigger.js')).toBe(false)
    expect(match('/repo/config/a.json')).toBe(false)
    expect(match('/repo/package.json')).toBe(false)
    expect(match('/repo/app-other/pnpm-lock.yaml')).toBe(false)
    expect(match('/repo/app/package.json')).toBe(true)
    expect(match('/repo/app/sub/package.json')).toBe(true)
  })

  it('matches explicit parent-relative patterns', () => {
    const match = createForceRerunMatcher(['../shared/config.json', '../env/*.env'], '/repo/app')

    expect(match('/repo/shared/config.json')).toBe(true)
    expect(match('/repo/env/test.env')).toBe(true)
    expect(match('/repo/app/shared/config.json')).toBe(false)
    expect(match('/repo/other/config.json')).toBe(false)
  })

  it('matches absolute patterns and normalizes Windows paths and drive letters', () => {
    const posixMatch = createForceRerunMatcher(
      ['/opt/shared/trigger.js', '/opt/cfg/*.json'],
      '/repo',
    )
    expect(posixMatch('/opt/shared/trigger.js')).toBe(true)
    expect(posixMatch('/opt/cfg/a.json')).toBe(true)
    expect(posixMatch('/repo/opt/shared/trigger.js')).toBe(false)

    const winMatch = createForceRerunMatcher(
      ['C:\\repo\\dist\\index.js', 'c:/repo/exact.txt', 'config\\*.json', 'pnpm-lock.yaml'],
      'C:\\repo',
    )

    expect(winMatch('C:/repo/dist/index.js')).toBe(true)
    expect(winMatch('C:\\repo\\dist\\index.js')).toBe(true)
    expect(winMatch('c:/repo/dist/index.js')).toBe(true)
    expect(winMatch('C:\\repo\\exact.txt')).toBe(true)
    expect(winMatch('C:/repo/config/a.json')).toBe(true)
    expect(winMatch('C:\\repo\\config\\a.json')).toBe(true)
    expect(winMatch('C:/repo/pnpm-lock.yaml')).toBe(true)
    expect(winMatch('D:/other/pnpm-lock.yaml')).toBe(false)
    expect(winMatch('C:/repo-other/pnpm-lock.yaml')).toBe(false)
  })

  it('preserves picomatch negation and extglob semantics', () => {
    const negRelative = createForceRerunMatcher(['!ignored.js'], '/repo/app')
    expect(negRelative('/repo/app/ignored.js')).toBe(false)
    expect(negRelative('/repo/app/other.js')).toBe(true)
    expect(negRelative('/repo/other.js')).toBe(false)

    const negAbsolute = createForceRerunMatcher(['!/repo/app/ignored.js'], '/repo/app')
    expect(negAbsolute('/repo/app/ignored.js')).toBe(false)
    expect(negAbsolute('/repo/app/other.js')).toBe(true)

    const negGlobstar = createForceRerunMatcher(['!**/ignored.js'], '/repo/app')
    expect(negGlobstar('/repo/app/ignored.js')).toBe(false)
    expect(negGlobstar('/repo/app/other.js')).toBe(true)

    const negatedExtglob = createForceRerunMatcher(['!(ignored).js'], '/repo/app')
    expect(negatedExtglob('/repo/app/ignored.js')).toBe(false)
    expect(negatedExtglob('/repo/app/other.js')).toBe(true)
    expect(negatedExtglob('/repo/other.js')).toBe(false)

    const doubleNegated = createForceRerunMatcher(['!!pnpm-lock.yaml'], '/repo/app')
    expect(doubleNegated('/repo/app/pnpm-lock.yaml')).toBe(true)
    expect(doubleNegated('/repo/app/other.yaml')).toBe(false)

    const negAbsExtglob = createForceRerunMatcher(['!(**/ignored.js)'], '/repo/app')
    expect(negAbsExtglob('/repo/app/ignored.js')).toBe(false)
    expect(negAbsExtglob('/repo/app/other.js')).toBe(true)
    expect(negAbsExtglob('/outside/other.js')).toBe(true)

    const negRelSlashExtglob = createForceRerunMatcher(['!(a/b)'], '/repo/app')
    expect(negRelSlashExtglob('/repo/app/a/b')).toBe(false)
    expect(negRelSlashExtglob('/repo/app/c/d')).toBe(true)
    expect(negRelSlashExtglob('/outside/c/d')).toBe(false)

    const absWithExtglob = createForceRerunMatcher(['/opt/!(ignored).js'], '/repo/app')
    expect(absWithExtglob('/opt/ignored.js')).toBe(false)
    expect(absWithExtglob('/opt/other.js')).toBe(true)
  })

  it('matches brace expansion and extglob patterns containing absolute or globstar branches', () => {
    const braceGlobstar = createForceRerunMatcher(
      ['{**/vitest.config.*,**/vite.config.*}'],
      '/repo/app',
    )
    expect(braceGlobstar('/repo/app/vitest.config.ts')).toBe(true)
    expect(braceGlobstar('/repo/vitest.config.ts')).toBe(true)
    expect(braceGlobstar('/repo/app/src/index.ts')).toBe(false)

    const braceAbs = createForceRerunMatcher(
      ['{/opt/a.js,/opt/b.js}', '{/repo/app/a.js,/repo/app/b.js}'],
      '/repo/app',
    )
    expect(braceAbs('/opt/a.js')).toBe(true)
    expect(braceAbs('/repo/app/a.js')).toBe(true)
    expect(braceAbs('/opt/c.js')).toBe(false)

    const extglobGlobstar = createForceRerunMatcher(
      ['@(**/a.json|**/b.json)', '+(/repo/app/a.js|/repo/app/b.js)'],
      '/repo/app',
    )
    expect(extglobGlobstar('/repo/app/a.json')).toBe(true)
    expect(extglobGlobstar('/repo/a.json')).toBe(true)
    expect(extglobGlobstar('/repo/app/a.js')).toBe(true)
    expect(extglobGlobstar('/repo/c.json')).toBe(false)

    const mixedBrace = createForceRerunMatcher(
      ['{pnpm-lock.yaml,/opt/a.js}', '@(../shared/a.json|config/b.json)'],
      '/repo/app',
    )
    expect(mixedBrace('/opt/a.js')).toBe(true)
    expect(mixedBrace('/repo/app/pnpm-lock.yaml')).toBe(true)
    expect(mixedBrace('/outside/pnpm-lock.yaml')).toBe(false)
    expect(mixedBrace('/repo/shared/a.json')).toBe(true)
    expect(mixedBrace('/repo/app/config/b.json')).toBe(true)

    const negBraceAbs = createForceRerunMatcher(['!{/opt/a.js,/opt/b.js}'], '/repo/app')
    expect(negBraceAbs('/opt/a.js')).toBe(false)
    expect(negBraceAbs('/opt/c.js')).toBe(true)

    const negBraceRel = createForceRerunMatcher(['!{foo.js,bar.js}'], '/repo/app')
    expect(negBraceRel('/repo/app/foo.js')).toBe(false)
    expect(negBraceRel('/repo/app/baz.js')).toBe(true)
    expect(negBraceRel('/outside/baz.js')).toBe(false)

    const winBrace = createForceRerunMatcher(['{c:/repo/a.js,d:/repo/b.js}'], 'C:/repo')
    expect(winBrace('C:/repo/a.js')).toBe(true)
    expect(winBrace('D:/repo/b.js')).toBe(true)
  })

  it('preserves escaped POSIX glob metacharacters and supports UNC paths', () => {
    const match = createForceRerunMatcher(
      [
        '**/\\[v1\\]/a.json',
        '/tmp/my\\(app\\)/\\[v1\\]/a.json',
        'config/\\[v1\\]/*.json',
        'foo\\(1\\).js',
        'config/a\\*b.json',
        '\\!important.json',
        '\\[v1\\]/root.json',
        '\\\\server\\share\\ext.js',
      ],
      '/repo/app',
    )

    expect(match('/repo/app/[v1]/a.json')).toBe(true)
    expect(match('/tmp/my(app)/[v1]/a.json')).toBe(true)
    expect(match('/repo/app/config/[v1]/settings.json')).toBe(true)
    expect(match('/repo/app/foo(1).js')).toBe(true)
    expect(match('/repo/app/config/a*b.json')).toBe(true)
    expect(match('/repo/app/config/axb.json')).toBe(false)
    expect(match('/repo/app/!important.json')).toBe(true)
    expect(match('/repo/app/[v1]/root.json')).toBe(true)
    expect(match('//server/share/ext.js')).toBe(true)
  })

  it('handles glob metacharacters and trailing slashes in root', () => {
    const match = createForceRerunMatcher(
      ['config/*.json', 'pnpm-lock.yaml'],
      '/tmp/my (app)/[v1]/',
    )

    expect(match('/tmp/my (app)/[v1]/config/a.json')).toBe(true)
    expect(match('/tmp/my (app)/[v1]/pnpm-lock.yaml')).toBe(true)
    expect(match('/tmp/my (app)/[v2]/pnpm-lock.yaml')).toBe(false)
  })

  it('handles symlinked root and realpath/deleted files without throwing', () => {
    const base = createTempDir()
    const realRoot = join(realpathSync(base), 'real-project')
    const symlinkRoot = join(base, 'linked-project')
    mkdirSync(join(realRoot, 'config'), { recursive: true })
    writeFileSync(join(realRoot, 'pnpm-lock.yaml'), '')
    writeFileSync(join(realRoot, 'config/app.json'), '{}')
    symlinkSync(realRoot, symlinkRoot, 'junction')

    const matchWithSymlinkRoot = createForceRerunMatcher(
      ['pnpm-lock.yaml', 'config/*.json', join(symlinkRoot, 'pnpm-lock.yaml')],
      symlinkRoot,
    )
    expect(matchWithSymlinkRoot(join(realRoot, 'pnpm-lock.yaml'))).toBe(true)
    expect(matchWithSymlinkRoot(join(realRoot, 'config/app.json'))).toBe(true)
    expect(matchWithSymlinkRoot(join(realRoot, 'config/deleted.json'))).toBe(true)
    expect(matchWithSymlinkRoot(join(realRoot, 'src/index.ts'))).toBe(false)

    const matchWithRealRoot = createForceRerunMatcher(
      ['pnpm-lock.yaml', 'config/*.json', join(realRoot, 'pnpm-lock.yaml')],
      realRoot,
    )
    expect(matchWithRealRoot(join(symlinkRoot, 'pnpm-lock.yaml'))).toBe(true)
    expect(matchWithRealRoot(join(symlinkRoot, 'config/app.json'))).toBe(true)
    expect(matchWithRealRoot(join(symlinkRoot, 'config/deleted.json'))).toBe(true)
    expect(matchWithRealRoot(join(symlinkRoot, 'removed-dir/deleted.json'))).toBe(false)

    const negAbsoluteSymlink = createForceRerunMatcher(
      [`!${join(symlinkRoot, 'pnpm-lock.yaml')}`],
      symlinkRoot,
    )
    expect(negAbsoluteSymlink(join(realRoot, 'pnpm-lock.yaml'))).toBe(false)
    expect(negAbsoluteSymlink(join(realRoot, 'other.yaml'))).toBe(true)
  })
})

describe('resolveForceRerunWatchPaths', () => {
  it('resolves relative files and glob base directories against root and skips unsafe globs', () => {
    expect(
      resolveForceRerunWatchPaths(
        [
          '**/package.json',
          '**/{vitest,vite}.config.*',
          '*.json',
          'pnpm-lock.yaml',
          './dist/index.js',
          'config/*.json',
          './config/**',
          '../shared/trigger.js',
          '../shared-glob/*.json',
          '/abs/file.js',
          '/abs/dir/*.json',
          '/*.json',
          'C:/*.json',
          '!ignored.js',
          '!(ignored).js',
        ],
        '/repo/app',
      ),
    ).toEqual([
      '/repo/app/pnpm-lock.yaml',
      '/repo/app/dist/index.js',
      '/repo/app/config',
      '/repo/shared/trigger.js',
      '/repo/shared-glob',
      '/abs/file.js',
      '/abs/dir',
    ])
  })

  it('normalizes Windows paths and skips patterns resolving to filesystem root', () => {
    expect(
      resolveForceRerunWatchPaths(
        ['dist\\index.js', 'C:\\repo\\config\\*.json', '../../*.json'],
        'C:\\repo\\app',
      ),
    ).toEqual(['C:/repo/app/dist/index.js', 'C:/repo/config'])
  })

  it('unescapes POSIX glob metacharacters and resolves brace branches', () => {
    expect(
      resolveForceRerunWatchPaths(
        [
          'foo\\(1\\).js',
          'config/\\[v1\\]/*.json',
          '/tmp/my\\(app\\)/\\[v1\\]/a.json',
          '\\!important.json',
          '{config/a.json,../shared/*.json}',
          '{**/vitest.config.*,**/vite.config.*}',
        ],
        '/repo/app',
      ),
    ).toEqual([
      '/repo/app/foo(1).js',
      '/repo/app/config/[v1]',
      '/tmp/my(app)/[v1]/a.json',
      '/repo/app/!important.json',
      '/repo/app/config/a.json',
      '/repo/shared',
    ])
  })
})
