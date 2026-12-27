/**
 * Host half of @local/session-delete for DeepSeek Harness 0.4.
 *
 * DSH 0.4 owns permanent Session deletion in WorkspaceRegistry.deleteSession():
 * it stops work owned by the Session, releases its write lock, removes the
 * JSONL history, updates workspace/archive/pin accounting and announces
 * `workspace/session-deleted`. This bundle exposes that operation as the
 * owner-only Remote `sessionDeleter/delete` and supplies one missing piece for
 * a live conversation: releasing its Agent handle before the registry takes
 * the write lock.
 *
 * The registry is the only writer of Session files and workspace state here.
 * The plugin never constructs or removes paths under the Session store.
 */

const SERVICE_KEY = 'sessionDeleter'
const NAMESPACE = 'sessionDeleter'
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const CORDIS_EFFECT = Symbol.for('cordis.effect')
const MAX_SESSION_ID_LENGTH = 1024
const DISPOSE_TIMEOUT_MS = 30_000

/** Source-mode Remote marker read by the API gateway. */
const REMOTE_DESCRIPTOR = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'delete', invocation: Object.freeze({ kind: 'direct' }) }),
  ]),
})

function failure(code, message) {
  return { ok: false, code, message }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function errorName(error) {
  return error !== null && typeof error === 'object' && typeof error.name === 'string' ? error.name : ''
}

/**
 * Mirror the registry's deletion set: the root plus every subagent or side
 * conversation reachable through `parentSession`. Ordinary forks and rewind
 * children keep their own independent history.
 */
export function collectDeletionSet(rootId, headers) {
  const children = new Map()
  for (const header of headers) {
    if (header === null || typeof header !== 'object' || typeof header.parentSession !== 'string') continue
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const siblings = children.get(header.parentSession) ?? []
    if (!siblings.includes(header.id)) siblings.push(header.id)
    children.set(header.parentSession, siblings)
  }
  const collected = [rootId]
  const seen = new Set(collected)
  for (let index = 0; index < collected.length; index += 1) {
    for (const child of children.get(collected[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      collected.push(child)
    }
  }
  return collected
}

async function withTimeout(promise, timeoutMs, code, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(message)
          error.code = code
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Locate the exact live-Agent lifecycle disposer created by dsh-agent-loop.
 * DSH 0.4 still exposes no public "release this live Agent" method: the
 * public AgentHandle is private to its creator. Cordis retains the loop's
 * effect wrapper on the owning fiber, labelled with this per-Agent identity.
 * Calling it performs the same stop, unregister, session-detach and scope
 * teardown as AgentHandle.dispose(). If the layout is unavailable or
 * ambiguous, deletion is refused before any state or file is changed.
 */
function findLifecycleEffects(ctx, sessionId) {
  const label = `agentLoop.lifecycle(${sessionId})`
  const matches = []
  const seen = new Set()
  for (const runtime of ctx.registry.values()) {
    for (const fiber of runtime.fibers) {
      if (seen.has(fiber)) continue
      seen.add(fiber)
      const disposables = fiber?._disposables
      if (disposables === undefined || disposables === null || typeof disposables[Symbol.iterator] !== 'function') continue
      for (const wrapper of disposables) {
        if (typeof wrapper !== 'function') continue
        const meta = wrapper[CORDIS_EFFECT]
        if (meta !== undefined && meta !== null && meta.label === label) matches.push(wrapper)
      }
    }
  }
  return matches
}

/** Translate a shipped registry error into the UI's stable result vocabulary. */
function mapDeleteError(error) {
  const message = messageOf(error)
  switch (errorName(error)) {
    case 'WorkspaceSessionDeleteUnsupportedError':
      return failure('unsupported_backend', message)
    case 'WorkspaceSessionDeleteOriginError':
      return failure('subagent_owned', message)
    case 'WorkspaceSessionReleaseTimeoutError':
      return failure('release_timeout', message)
    case 'SessionAlreadyOwnedError':
      return failure('storage_busy', message)
    default:
      // WorkspaceSessionDeleteFailedError may follow a partial removal. The
      // client deliberately treats it as uncertain and reconciles by retry.
      return failure('delete_failed', message)
  }
}

class SessionDeleterService {
  constructor(ctx) {
    this.ctx = ctx
    this.tail = Promise.resolve()
    // Read by the API gateway's source-mode descriptor resolution. The binding
    // must point at this exact original service instance.
    Object.defineProperty(this, 'typertRemote', {
      value: Object.freeze({ service: this, serviceKey: SERVICE_KEY, namespace: NAMESPACE }),
      enumerable: true,
    })
  }

  /** Serialized session deletion. Only this method is marked as a Remote. */
  async delete(sessionId) {
    const run = () => this.deleteOne(sessionId)
    const result = this.tail.then(run, run)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  async deleteOne(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_LENGTH) {
      return failure('invalid_id', 'A non-empty session identifier is required.')
    }

    const ctx = this.ctx
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.deleteSession !== 'function') {
      return failure('registry_unavailable', 'Workspace session deletion is not available in this DSH version.')
    }
    const persistence = ctx.get('sessionPersistence')
    const sessions = ctx.get('sessions')
    const agents = ctx.get('agents')

    const finish = async () => {
      try {
        const deletedIds = await registry.deleteSession(sessionId)
        return {
          ok: true,
          sessionId,
          deletedIds: Array.isArray(deletedIds) ? [...deletedIds] : [sessionId],
          alreadyGone: false,
          warnings: [],
        }
      } catch (error) {
        // A retry after a committed deletion (or a stale sidebar row) is a
        // successful no-op. The registry changed nothing it did not need to.
        if (errorName(error) === 'WorkspaceUnknownSessionError') {
          return { ok: true, sessionId, deletedIds: [], alreadyGone: true, warnings: [] }
        }
        return mapDeleteError(error)
      }
    }

    let rootHeader
    try {
      rootHeader = sessions?.get(sessionId)?.header ?? (await persistence?.stat(sessionId))?.header
    } catch (error) {
      return failure('storage_error', messageOf(error))
    }
    if (rootHeader === undefined) return finish()

    if (persistence === undefined) return failure('storage_unavailable', 'Session persistence is not available.')
    if (typeof persistence.capabilities === 'function' && !persistence.capabilities().delete) {
      return failure('unsupported_backend', 'Only a session store with deletion capability is supported.')
    }

    const sessionKnown = async id => {
      if (sessions?.get(id) !== undefined) return true
      return (await persistence.stat(id)) !== undefined
    }
    try {
      if (rootHeader.origin === 'subagent' && typeof rootHeader.parentSession === 'string'
        && await sessionKnown(rootHeader.parentSession)) {
        return failure('subagent_owned', 'A subagent session is owned by its parent and cannot be deleted directly.')
      }
    } catch (error) {
      return failure('storage_error', messageOf(error))
    }

    let deletionIds
    try {
      const stored = await persistence.list()
      const headers = [
        rootHeader,
        ...stored.map(snapshot => snapshot.header),
        ...(sessions?.list() ?? []).map(session => session.header),
      ]
      deletionIds = collectDeletionSet(sessionId, headers)
    } catch (error) {
      return failure('storage_error', messageOf(error))
    }

    const liveIds = []
    for (const id of deletionIds) {
      const liveAgent = agents?.get(id)
      const liveSession = sessions?.get(id)
      if (liveSession !== undefined && liveAgent === undefined) {
        return failure('live_session_unsupported', 'The live session is not owned by an Agent and cannot be disposed safely.')
      }
      if (liveAgent !== undefined) liveIds.push(id)
    }

    // Establish every disposer before calling any of them. A refusal here
    // leaves the conversation, its writes, and all storage untouched.
    const disposals = []
    if (liveIds.length > 0) {
      for (const id of liveIds) {
        let effects
        try {
          effects = findLifecycleEffects(ctx, id)
        } catch {
          effects = []
        }
        if (effects.length !== 1) {
          return failure('dispose_unavailable', 'The live Agent lifecycle cannot be isolated for safe release.')
        }
        disposals.push({ sessionId: id, dispose: effects[0] })
      }
    }

    // Ask every activity provider to stop its work for the deletion set, just
    // as the registry will do again before taking the write locks.
    if (deletionIds.length > 0) {
      try {
        await ctx.parallel('workspace/session-stop', { sessionIds: [...deletionIds] })
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: stopping activity for "${sessionId}" reported: ${messageOf(error)}`)
      }
    }

    // Descendants first, matching the registry's deletion order. Releasing the
    // live root Agent closes its write handle, which lets the registry reserve
    // and delete every member through the official storage contract.
    for (const { sessionId: id, dispose } of [...disposals].reverse()) {
      try {
        await withTimeout(
          Promise.resolve().then(() => dispose()),
          DISPOSE_TIMEOUT_MS,
          'dispose_timeout',
          `Timed out waiting for Agent "${id}" to stop.`,
        )
      } catch (error) {
        const code = error?.code === 'dispose_timeout' ? 'dispose_timeout' : 'dispose_failed'
        return failure(code, messageOf(error))
      }
      if (agents?.get(id) !== undefined || sessions?.get(id) !== undefined) {
        return failure('dispose_failed', 'The live Agent was not removed by its lifecycle disposer.')
      }
    }

    return finish()
  }
}

Object.defineProperty(SessionDeleterService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: REMOTE_DESCRIPTOR,
})

export function apply(ctx) {
  const service = new SessionDeleterService(ctx)
  ctx.provide(SERVICE_KEY, service)
}
