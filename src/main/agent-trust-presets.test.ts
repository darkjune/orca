import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const testState = {
  fakeHomeDir: '',
  userDataDir: '',
  previousUserDataPath: undefined as string | undefined
}

const { getWslHomeMock, parseWslPathMock } = vi.hoisted(() => ({
  getWslHomeMock: vi.fn(),
  parseWslPathMock: vi.fn()
}))

vi.mock('./wsl', () => ({
  getWslHome: getWslHomeMock,
  parseWslPath: parseWslPathMock
}))

const { writeFileAtomicallyIfUnchangedMock } = vi.hoisted(() => ({
  writeFileAtomicallyIfUnchangedMock: vi.fn()
}))

vi.mock('./codex-accounts/fs-utils', async () => ({
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- vi.importActual requires inline import()
  ...(await vi.importActual<typeof import('./codex-accounts/fs-utils')>(
    './codex-accounts/fs-utils'
  )),
  writeFileAtomicallyIfUnchanged: writeFileAtomicallyIfUnchangedMock
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') {
        return testState.userDataDir
      }
      throw new Error(`unexpected app.getPath(${name})`)
    }
  }
}))

vi.mock('node:os', async () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- vi.importActual requires inline import()
  const actual = await vi.importActual<typeof import('node:os')>('node:os')
  return {
    ...actual,
    homedir: () => testState.fakeHomeDir
  }
})

const {
  markCodexProjectTrusted,
  markCopilotFolderTrusted,
  markCursorWorkspaceTrusted,
  markQoderFolderTrusted
} = await import('./agent-trust-presets')

beforeEach(() => {
  getWslHomeMock.mockReset()
  parseWslPathMock.mockReset()
  writeFileAtomicallyIfUnchangedMock.mockReset()
  writeFileAtomicallyIfUnchangedMock.mockImplementation(
    (targetPath: string, expectedContents: string | null, contents: string) => {
      const currentContents = existsSync(targetPath) ? readFileSync(targetPath, 'utf-8') : null
      if (currentContents !== expectedContents) {
        return false
      }
      writeFileSync(targetPath, contents, 'utf-8')
      return true
    }
  )
  testState.fakeHomeDir = mkdtempSync(join(tmpdir(), 'orca-trust-presets-'))
  testState.userDataDir = mkdtempSync(join(tmpdir(), 'orca-trust-presets-user-data-'))
  testState.previousUserDataPath = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = testState.userDataDir
})

afterEach(() => {
  rmSync(testState.fakeHomeDir, { recursive: true, force: true })
  rmSync(testState.userDataDir, { recursive: true, force: true })
  if (testState.previousUserDataPath === undefined) {
    delete process.env.ORCA_USER_DATA_PATH
  } else {
    process.env.ORCA_USER_DATA_PATH = testState.previousUserDataPath
  }
  testState.fakeHomeDir = ''
  testState.userDataDir = ''
  testState.previousUserDataPath = undefined
})

describe('markCursorWorkspaceTrusted', () => {
  it('writes ~/.cursor/projects/<slug>/.workspace-trusted with the cwd payload', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-cursor-ws-'))
    try {
      markCursorWorkspaceTrusted(workspace)
      const projectsDir = join(testState.fakeHomeDir, '.cursor', 'projects')
      const slugDirs = readdirSync(projectsDir)
      expect(slugDirs.length).toBe(1)
      const trustFile = join(projectsDir, slugDirs[0], '.workspace-trusted')
      expect(existsSync(trustFile)).toBe(true)
      const payload = JSON.parse(readFileSync(trustFile, 'utf-8'))
      expect(payload.workspacePath).toBeTruthy()
      expect(typeof payload.trustedAt).toBe('string')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('is idempotent — re-marking the same workspace does not overwrite trustedAt', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-cursor-ws-'))
    try {
      markCursorWorkspaceTrusted(workspace)
      const projectsDir = join(testState.fakeHomeDir, '.cursor', 'projects')
      const slugDirs = readdirSync(projectsDir)
      const trustFile = join(projectsDir, slugDirs[0], '.workspace-trusted')
      const firstPayload = readFileSync(trustFile, 'utf-8')
      markCursorWorkspaceTrusted(workspace)
      const secondPayload = readFileSync(trustFile, 'utf-8')
      expect(secondPayload).toBe(firstPayload)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe('markCopilotFolderTrusted', () => {
  it('appends the workspace to trustedFolders in ~/.copilot/config.json', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-copilot-ws-'))
    try {
      markCopilotFolderTrusted(workspace)
      const configPath = join(testState.fakeHomeDir, '.copilot', 'config.json')
      expect(existsSync(configPath)).toBe(true)
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
      expect(Array.isArray(parsed.trustedFolders)).toBe(true)
      expect(parsed.trustedFolders.length).toBe(1)
      expect(typeof parsed.trustedFolders[0]).toBe('string')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('preserves existing config keys and dedups already-trusted folders', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-copilot-ws-'))
    const realpath = realpathSync(workspace)
    try {
      mkdirSync(join(testState.fakeHomeDir, '.copilot'), { recursive: true })
      writeFileSync(
        join(testState.fakeHomeDir, '.copilot', 'config.json'),
        JSON.stringify({
          firstLaunchAt: '2026-01-01T00:00:00.000Z',
          trustedFolders: [realpath]
        })
      )
      markCopilotFolderTrusted(workspace)
      const parsed = JSON.parse(
        readFileSync(join(testState.fakeHomeDir, '.copilot', 'config.json'), 'utf-8')
      )
      expect(parsed.firstLaunchAt).toBe('2026-01-01T00:00:00.000Z')
      expect(parsed.trustedFolders).toHaveLength(1)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe('markQoderFolderTrusted', () => {
  it('appends the workspace to permissions.trustDirectories in ~/.qoder/settings.json', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    try {
      markQoderFolderTrusted(workspace)
      const configPath = join(testState.fakeHomeDir, '.qoder', 'settings.json')
      expect(existsSync(configPath)).toBe(true)
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
      expect(Array.isArray(parsed.permissions?.trustDirectories)).toBe(true)
      expect(parsed.permissions.trustDirectories).toHaveLength(1)
      expect(typeof parsed.permissions.trustDirectories[0]).toBe('string')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('preserves existing settings keys and dedups already-trusted folders', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    const realpath = realpathSync(workspace)
    try {
      mkdirSync(join(testState.fakeHomeDir, '.qoder'), { recursive: true })
      writeFileSync(
        join(testState.fakeHomeDir, '.qoder', 'settings.json'),
        JSON.stringify({
          enabledPlugins: { 'superpowers@qoder-marketplace': true },
          permissions: { additionalDirectories: [], trustDirectories: [realpath] }
        })
      )
      markQoderFolderTrusted(workspace)
      const parsed = JSON.parse(
        readFileSync(join(testState.fakeHomeDir, '.qoder', 'settings.json'), 'utf-8')
      )
      expect(parsed.enabledPlugins).toEqual({ 'superpowers@qoder-marketplace': true })
      expect(parsed.permissions.trustDirectories).toHaveLength(1)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('writes WSL trust to the guest settings file using the Linux workspace path', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-wsl-ws-'))
    const guestHome = mkdtempSync(join(tmpdir(), 'orca-qoder-wsl-home-'))
    try {
      parseWslPathMock.mockReturnValue({
        distro: 'Ubuntu',
        linuxPath: '/home/user/src/orca'
      })
      getWslHomeMock.mockReturnValue(guestHome)

      markQoderFolderTrusted(workspace)

      const guestSettingsPath = join(guestHome, '.qoder', 'settings.json')
      expect(JSON.parse(readFileSync(guestSettingsPath, 'utf-8'))).toEqual({
        permissions: { trustDirectories: ['/home/user/src/orca'] }
      })
      expect(existsSync(join(testState.fakeHomeDir, '.qoder', 'settings.json'))).toBe(false)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(guestHome, { recursive: true, force: true })
    }
  })

  it('retries a guarded update to preserve a concurrently trusted folder', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    const concurrentlyTrustedWorkspace = '/concurrent/workspace'
    const configPath = join(testState.fakeHomeDir, '.qoder', 'settings.json')
    let guardedWriteAttempts = 0
    try {
      writeFileAtomicallyIfUnchangedMock.mockImplementation(
        (targetPath: string, expectedContents: string | null, contents: string) => {
          guardedWriteAttempts += 1
          if (guardedWriteAttempts === 1) {
            expect(targetPath).toBe(configPath)
            expect(expectedContents).toBeNull()
            writeFileSync(
              configPath,
              JSON.stringify({
                permissions: { trustDirectories: [concurrentlyTrustedWorkspace] }
              }),
              'utf-8'
            )
            return false
          }
          const currentContents = readFileSync(targetPath, 'utf-8')
          if (currentContents !== expectedContents) {
            return false
          }
          writeFileSync(targetPath, contents, 'utf-8')
          return true
        }
      )

      markQoderFolderTrusted(workspace)

      expect(guardedWriteAttempts).toBe(2)
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual({
        permissions: {
          trustDirectories: [concurrentlyTrustedWorkspace, realpathSync.native(workspace)]
        }
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('keeps retrying guarded updates until the requested workspace is trusted', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    const configPath = join(testState.fakeHomeDir, '.qoder', 'settings.json')
    const concurrentlyTrustedWorkspaces = [
      '/concurrent/one',
      '/concurrent/two',
      '/concurrent/three'
    ]
    let guardedWriteAttempts = 0
    try {
      writeFileAtomicallyIfUnchangedMock.mockImplementation(
        (targetPath: string, expectedContents: string | null, contents: string) => {
          guardedWriteAttempts += 1
          if (guardedWriteAttempts <= concurrentlyTrustedWorkspaces.length) {
            writeFileSync(
              targetPath,
              JSON.stringify({
                permissions: {
                  trustDirectories: concurrentlyTrustedWorkspaces.slice(0, guardedWriteAttempts)
                }
              }),
              'utf-8'
            )
            return false
          }
          const currentContents = readFileSync(targetPath, 'utf-8')
          if (currentContents !== expectedContents) {
            return false
          }
          writeFileSync(targetPath, contents, 'utf-8')
          return true
        }
      )

      markQoderFolderTrusted(workspace)

      expect(guardedWriteAttempts).toBe(4)
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual({
        permissions: {
          trustDirectories: [...concurrentlyTrustedWorkspaces, realpathSync.native(workspace)]
        }
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('bounds guarded-write retries when another process keeps changing settings', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    let guardedWriteAttempts = 0
    try {
      writeFileAtomicallyIfUnchangedMock.mockImplementation(() => {
        guardedWriteAttempts += 1
        return guardedWriteAttempts > 4
      })

      markQoderFolderTrusted(workspace)

      expect(guardedWriteAttempts).toBe(4)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('refuses to touch a corrupted settings.json', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    try {
      mkdirSync(join(testState.fakeHomeDir, '.qoder'), { recursive: true })
      writeFileSync(join(testState.fakeHomeDir, '.qoder', 'settings.json'), '{not json')
      markQoderFolderTrusted(workspace)
      expect(readFileSync(join(testState.fakeHomeDir, '.qoder', 'settings.json'), 'utf-8')).toBe(
        '{not json'
      )
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('does not write trust when the workspace realpath cannot be resolved', () => {
    const workspace = join(tmpdir(), 'orca-qoder-missing-workspace')

    markQoderFolderTrusted(workspace)

    expect(existsSync(join(testState.fakeHomeDir, '.qoder', 'settings.json'))).toBe(false)
  })

  it.each([
    ['an array root', '[]'],
    ['a primitive root', '"unexpected"'],
    ['a non-object permissions value', JSON.stringify({ permissions: [] })],
    [
      'a non-array trustDirectories value',
      JSON.stringify({ permissions: { trustDirectories: 'unexpected' } })
    ],
    [
      'mixed-type trustDirectories entries',
      JSON.stringify({ permissions: { trustDirectories: ['/trusted', 42] } })
    ]
  ])('does not overwrite settings with %s', (_description, settings) => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-qoder-ws-'))
    const configPath = join(testState.fakeHomeDir, '.qoder', 'settings.json')
    try {
      mkdirSync(join(testState.fakeHomeDir, '.qoder'), { recursive: true })
      writeFileSync(configPath, settings)

      markQoderFolderTrusted(workspace)

      expect(readFileSync(configPath, 'utf-8')).toBe(settings)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe('markCodexProjectTrusted', () => {
  it('trusts the main repository root for a linked worktree without reading commondir', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'orca-codex-linked-ws-'))
    const repository = join(fixtureRoot, 'repo')
    const workspace = join(fixtureRoot, 'worktrees', 'feature')
    const worktreeGitDir = join(repository, '.git', 'worktrees', 'feature')
    try {
      mkdirSync(worktreeGitDir, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      writeFileSync(join(workspace, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf-8')
      writeFileSync(join(worktreeGitDir, 'gitdir'), join(workspace, '.git'), 'utf-8')

      markCodexProjectTrusted(workspace)

      const repositoryRoot = realpathSync.native(repository)
      const workspaceRoot = realpathSync.native(workspace)
      const configPath = join(testState.fakeHomeDir, '.codex', 'config.toml')
      const runtimeConfigPath = join(
        testState.userDataDir,
        'codex-runtime-home',
        'home',
        'config.toml'
      )
      for (const written of [
        readFileSync(configPath, 'utf-8'),
        readFileSync(runtimeConfigPath, 'utf-8')
      ]) {
        expect(written).toContain(`[projects."${escapeTomlBasicString(repositoryRoot)}"]`)
        expect(written).not.toContain(`[projects."${escapeTomlBasicString(workspaceRoot)}"]`)
      }
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it('does not broaden trust through arbitrary or adversarial Git metadata', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'orca-codex-untrusted-gitdir-'))
    const workspace = join(fixtureRoot, 'workspace')
    const arbitraryGitDir = join(fixtureRoot, 'metadata', 'feature')
    const unrelatedRoot = join(fixtureRoot, 'unrelated')
    try {
      mkdirSync(arbitraryGitDir, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      mkdirSync(unrelatedRoot, { recursive: true })
      writeFileSync(join(workspace, '.git'), `gitdir: ${arbitraryGitDir}\n`, 'utf-8')
      writeFileSync(join(arbitraryGitDir, 'commondir'), join(unrelatedRoot, '.git'), 'utf-8')

      markCodexProjectTrusted(workspace)
      const structuredGitDir = join(unrelatedRoot, '.git', 'worktrees', 'feature')
      mkdirSync(structuredGitDir, { recursive: true })
      writeFileSync(join(workspace, '.git'), `gitdir: ${structuredGitDir}\n`, 'utf-8')
      writeFileSync(join(structuredGitDir, 'gitdir'), join(unrelatedRoot, '.git'), 'utf-8')
      markCodexProjectTrusted(workspace)

      const written = readFileSync(join(testState.fakeHomeDir, '.codex', 'config.toml'), 'utf-8')
      expect(written).toContain(
        `[projects."${escapeTomlBasicString(realpathSync.native(workspace))}"]`
      )
      expect(written).not.toContain(
        `[projects."${escapeTomlBasicString(realpathSync.native(unrelatedRoot))}"]`
      )
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it('writes ~/.codex/config.toml with the project marked trusted', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-codex-ws-'))
    try {
      const realpath = realpathSync.native(workspace)
      markCodexProjectTrusted(workspace)
      const configPath = join(testState.fakeHomeDir, '.codex', 'config.toml')
      const runtimeConfigPath = join(
        testState.userDataDir,
        'codex-runtime-home',
        'home',
        'config.toml'
      )
      expect(existsSync(configPath)).toBe(true)
      expect(existsSync(runtimeConfigPath)).toBe(true)
      const written = readFileSync(configPath, 'utf-8')
      const runtimeWritten = readFileSync(runtimeConfigPath, 'utf-8')
      expect(written).toContain(`[projects."${escapeTomlBasicString(realpath)}"]`)
      expect(written).toContain('trust_level = "trusted"')
      expect(runtimeWritten).toContain(`[projects."${escapeTomlBasicString(realpath)}"]`)
      expect(runtimeWritten).toContain('trust_level = "trusted"')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('preserves existing config keys and updates an existing project block', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'orca-codex-ws-'))
    const realpath = realpathSync.native(workspace)
    try {
      const codexDir = join(testState.fakeHomeDir, '.codex')
      const runtimeCodexDir = join(testState.userDataDir, 'codex-runtime-home', 'home')
      mkdirSync(codexDir, { recursive: true })
      mkdirSync(runtimeCodexDir, { recursive: true })
      writeFileSync(
        join(codexDir, 'config.toml'),
        [
          'model = "gpt-5.5"',
          '',
          `[projects."${escapeTomlBasicString(realpath)}"]`,
          'notes = "keep"',
          'trust_level = "untrusted"',
          ''
        ].join('\n'),
        'utf-8'
      )
      writeFileSync(
        join(runtimeCodexDir, 'config.toml'),
        [
          'sandbox_mode = "workspace-write"',
          '',
          `[projects."${escapeTomlBasicString(realpath)}"]`,
          'notes = "keep-runtime"',
          'trust_level = "untrusted"',
          ''
        ].join('\n'),
        'utf-8'
      )

      markCodexProjectTrusted(workspace)

      const written = readFileSync(join(codexDir, 'config.toml'), 'utf-8')
      const runtimeWritten = readFileSync(join(runtimeCodexDir, 'config.toml'), 'utf-8')
      expect(written).toContain('model = "gpt-5.5"')
      expect(written).toContain('notes = "keep"')
      expect(written).toContain('trust_level = "trusted"')
      expect(written).not.toContain('trust_level = "untrusted"')
      expect(runtimeWritten).toContain('sandbox_mode = "workspace-write"')
      expect(runtimeWritten).toContain('notes = "keep-runtime"')
      expect(runtimeWritten).toContain('trust_level = "trusted"')
      expect(runtimeWritten).not.toContain('trust_level = "untrusted"')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

function escapeTomlBasicString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}
