import type { AgentTrustPreset } from './agent-trust-presets'
import { upsertProjectTrustLevelInContent } from './codex/config-toml-trust'
import { getActiveMultiplexer } from './ipc/ssh'
import { getSshFilesystemProvider } from './providers/ssh-filesystem-dispatch'
import type { IFilesystemProvider } from './providers/types'
import {
  isWindowsAbsolutePathLike,
  normalizeRuntimePathSeparators
} from '../shared/cross-platform-path'

const remoteQoderTrustQueues = new Map<string, Promise<void>>()

function isRemoteFileNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
  )
}

export async function markRemoteAgentWorkspaceTrusted(args: {
  preset: AgentTrustPreset
  connectionId: string
  workspacePath: string
}): Promise<void> {
  const home = await resolveRemoteHome(args.connectionId)
  const fsProvider = getSshFilesystemProvider(args.connectionId)
  if (!home || !fsProvider) {
    return
  }

  const canonicalWorkspacePath = await canonicalizeRemoteWorkspacePath(
    fsProvider,
    args.workspacePath
  )
  const workspacePath =
    canonicalWorkspacePath ?? (args.preset === 'qoder' ? null : args.workspacePath)
  if (!workspacePath) {
    return
  }
  if (args.preset === 'codex') {
    await markRemoteCodexProjectTrusted(fsProvider, home, workspacePath)
  } else if (args.preset === 'cursor') {
    await markRemoteCursorWorkspaceTrusted(fsProvider, home, workspacePath)
  } else if (args.preset === 'copilot') {
    await markRemoteCopilotFolderTrusted(fsProvider, home, workspacePath)
  } else if (args.preset === 'qoder') {
    await runSerializedRemoteQoderTrust(
      `${args.connectionId}\0${home}/.qoder/settings.json`,
      async () => markRemoteQoderFolderTrusted(fsProvider, home, workspacePath)
    )
  }
}

async function runSerializedRemoteQoderTrust(
  key: string,
  operation: () => Promise<void>
): Promise<void> {
  const previous = remoteQoderTrustQueues.get(key) ?? Promise.resolve()
  let release = (): void => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const ready = previous.catch(() => {})
  const current = ready.then(() => released)
  remoteQoderTrustQueues.set(key, current)
  await ready
  try {
    await operation()
  } finally {
    release()
    if (remoteQoderTrustQueues.get(key) === current) {
      remoteQoderTrustQueues.delete(key)
    }
  }
}

async function resolveRemoteHome(connectionId: string): Promise<string | null> {
  const mux = getActiveMultiplexer(connectionId)
  if (!mux || mux.isDisposed?.()) {
    return null
  }
  const result = (await mux.request('session.resolveHome', { path: '~' })) as {
    resolvedPath?: unknown
  }
  const home =
    typeof result.resolvedPath === 'string'
      ? normalizeRuntimePathSeparators(result.resolvedPath.trim())
      : ''
  return home &&
    (home.startsWith('/') || isWindowsAbsolutePathLike(home)) &&
    !hasRemotePathControlCharacter(home)
    ? home.replace(/\/$/, '')
    : null
}

function hasRemotePathControlCharacter(value: string): boolean {
  return value.includes(String.fromCharCode(0)) || value.includes('\r') || value.includes('\n')
}

async function canonicalizeRemoteWorkspacePath(
  fsProvider: IFilesystemProvider,
  workspacePath: string
): Promise<string | null> {
  try {
    return await fsProvider.realpath(workspacePath)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readRemoteTextFile(
  fsProvider: IFilesystemProvider,
  filePath: string
): Promise<string | null> {
  try {
    const result = await fsProvider.readFile(filePath)
    return result.isBinary ? null : result.content
  } catch (error) {
    // Why: only a confirmed absent file may be initialized. Permission, transport,
    // or read errors could conceal existing user configuration and must not be overwritten.
    return isRemoteFileNotFoundError(error) ? '' : null
  }
}

async function markRemoteCodexProjectTrusted(
  fsProvider: IFilesystemProvider,
  remoteHome: string,
  workspacePath: string
): Promise<void> {
  const codexDir = `${remoteHome}/.codex`
  const configPath = `${codexDir}/config.toml`
  const existing = await readRemoteTextFile(fsProvider, configPath)
  if (existing === null) {
    return
  }
  const updated = upsertProjectTrustLevelInContent(existing, workspacePath, 'trusted', {
    // Why: workspacePath was resolved by the remote filesystem provider; local
    // realpath would canonicalize the wrong machine on SSH.
    alreadyCanonical: true
  })
  if (updated === existing) {
    return
  }
  await fsProvider.createDir(codexDir)
  await fsProvider.writeFile(configPath, updated)
}

async function markRemoteCursorWorkspaceTrusted(
  fsProvider: IFilesystemProvider,
  remoteHome: string,
  workspacePath: string
): Promise<void> {
  const slug = workspacePath.replace(/^[\\/]+/, '').replace(/[\\/:*?"<>|]+/g, '-')
  if (!slug) {
    return
  }
  const trustDir = `${remoteHome}/.cursor/projects/${slug}`
  const trustFile = `${trustDir}/.workspace-trusted`
  try {
    await fsProvider.stat(trustFile)
    return
  } catch {
    // Missing marker: write the same shape the local trust preset writes.
  }
  await fsProvider.createDir(trustDir)
  await fsProvider.writeFile(
    trustFile,
    `${JSON.stringify({ trustedAt: new Date().toISOString(), workspacePath }, null, 2)}\n`
  )
}

async function markRemoteCopilotFolderTrusted(
  fsProvider: IFilesystemProvider,
  remoteHome: string,
  workspacePath: string
): Promise<void> {
  const configDir = `${remoteHome}/.copilot`
  const configPath = `${configDir}/config.json`
  const raw = await readRemoteTextFile(fsProvider, configPath)
  if (raw === null) {
    return
  }
  let config: Record<string, unknown> = {}
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>
      }
    } catch {
      return
    }
  }
  const existing = Array.isArray(config.trustedFolders) ? (config.trustedFolders as unknown[]) : []
  if (existing.includes(workspacePath)) {
    return
  }
  config.trustedFolders = [...existing.filter((entry) => typeof entry === 'string'), workspacePath]
  await fsProvider.createDir(configDir)
  await fsProvider.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)
}

// Why: mirrors the local preset — qodercli reads `permissions.trustDirectories`
// from ~/.qoder/settings.json before showing its first-launch trust menu.
async function markRemoteQoderFolderTrusted(
  fsProvider: IFilesystemProvider,
  remoteHome: string,
  workspacePath: string
): Promise<void> {
  const configDir = `${remoteHome}/.qoder`
  const configPath = `${configDir}/settings.json`
  const raw = await readRemoteTextFile(fsProvider, configPath)
  if (raw === null) {
    return
  }
  let config: Record<string, unknown> = {}
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (!isRecord(parsed)) {
        return
      }
      config = parsed
    } catch {
      return
    }
  }
  if ('permissions' in config && !isRecord(config.permissions)) {
    return
  }
  const permissions = isRecord(config.permissions) ? config.permissions : {}
  if ('trustDirectories' in permissions && !Array.isArray(permissions.trustDirectories)) {
    return
  }
  const existing = Array.isArray(permissions.trustDirectories) ? permissions.trustDirectories : []
  if (!existing.every((entry) => typeof entry === 'string')) {
    return
  }
  if (existing.includes(workspacePath)) {
    return
  }
  permissions.trustDirectories = [...existing, workspacePath]
  config.permissions = permissions
  await fsProvider.createDir(configDir)
  await fsProvider.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)
}
