import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
const plugin = await import(new URL('../index.js', import.meta.url).href)
const { collectDeletionSet } = plugin
const CORDIS_EFFECT = Symbol.for('cordis.effect')

class WorkspaceUnknownSessionError extends Error {
  constructor(id) { super(`unknown session ${id}`); this.name = 'WorkspaceUnknownSessionError' }
}
class WorkspaceSessionDeleteUnsupportedError extends Error {
  constructor(id) { super(`delete unsupported ${id}`); this.name = 'WorkspaceSessionDeleteUnsupportedError' }
}
class WorkspaceSessionDeleteOriginError extends Error {
  constructor(id) { super(`subagent owned ${id}`); this.name = 'WorkspaceSessionDeleteOriginError' }
}
class WorkspaceSessionReleaseTimeoutError extends Error {
  constructor() { super('release timed out'); this.name = 'WorkspaceSessionReleaseTimeoutError' }
}
class SessionAlreadyOwnedError extends Error {
  constructor() { super('session already owned'); this.name = 'SessionAlreadyOwnedError' }
}
class WorkspaceSessionDeleteFailedError extends Error {
  constructor() { super('partial deletion'); this.name = 'WorkspaceSessionDeleteFailedError' }
}

const header = (id, extra = {}) => ({ id, version: 4, createdAt: 1, isSeeded: false, ...extra })

function makeHost({
  snapshots = new Map(),
  liveSessions = new Map(),
  liveAgents = new Map(),
  withoutDisposer = new Set(),
  deletionError,
  capabilitiesDelete = true,
} = {}) {
  const calls = {
    deleted: [],
    disposed: [],
    parallel: [],
    liveAtRegistryDelete: null,
    snapshotsAtRegistryDelete: null,
  }
  const persistence = {
    async stat(id) { return snapshots.get(id) },
    async list() { return [...snapshots.values()] },
    capabilities() { return { delete: capabilitiesDelete } },
  }
  const registryDelete = async id => {
    calls.deleted.push(id)
    calls.liveAtRegistryDelete = [...liveAgents.keys()]
    calls.snapshotsAtRegistryDelete = [...snapshots.keys()]
    if (deletionError !== undefined) throw deletionError
    if (!snapshots.has(id) && !liveSessions.has(id)) throw new WorkspaceUnknownSessionError(id)
    const headers = [
      ...snapshots.values(),
      ...liveSessions.values(),
      ...[...liveAgents.values()].map(agent => agent.session.header),
    ].map(snapshot => snapshot.header ?? snapshot)
    const ids = collectDeletionSet(id, headers)
    for (const member of [...ids].reverse()) {
      snapshots.delete(member)
      liveSessions.delete(member)
      liveAgents.delete(member)
    }
    return ids
  }
  const fibers = []
  for (const id of liveAgents.keys()) {
    if (withoutDisposer.has(id)) continue
    const dispose = async () => {
      calls.disposed.push(id)
      liveAgents.delete(id)
      liveSessions.delete(id)
    }
    dispose[CORDIS_EFFECT] = { label: `agentLoop.lifecycle(${id})` }
    fibers.push({ _disposables: new Set([dispose]) })
  }
  const ctx = {
    provide() {},
    get(name) {
      if (name === 'workspaceRegistry') return { deleteSession: registryDelete }
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return { get: id => liveSessions.get(id), list: () => [...liveSessions.values()] }
      if (name === 'agents') return { get: id => liveAgents.get(id), list: () => [...liveAgents.values()] }
      return undefined
    },
    registry: { values: () => [{ fibers }] },
    async parallel(event, request) { calls.parallel.push({ event, request }) },
    logger: { warn() {} },
  }
  let service
  const originalProvide = ctx.provide
  ctx.provide = (name, value) => { originalProvide(name, value); if (name === 'sessionDeleter') service = value }
  plugin.apply(ctx)
  return { service, calls, snapshots, liveSessions, liveAgents, persistence }
}

test('cold deletion delegates to the official registry and includes subagent/side descendants only', async () => {
  const root = 'root'
  const child = 'subagent-child'
  const grandchild = 'side-grandchild'
  const fork = 'ordinary-fork'
  const snapshots = new Map([
    [root, { header: header(root) }],
    [child, { header: header(child, { parentSession: root, origin: 'subagent' }) }],
    [grandchild, { header: header(grandchild, { parentSession: child, origin: 'side' }) }],
    [fork, { header: header(fork, { parentSession: root }) }],
  ])
  const host = makeHost({ snapshots })
  const result = await host.service.delete(root)
  assert.equal(result.ok, true)
  assert.deepEqual(result.deletedIds, [root, child, grandchild])
  assert.deepEqual(host.calls.deleted, [root])
  assert.deepEqual(host.calls.disposed, [])
  assert.deepEqual([...snapshots.keys()], [fork])
  assert.deepEqual(result.warnings, [])
})

test('live Agent handles are released descendants-first before registry deletion', async () => {
  const root = 'live-root'
  const child = 'live-child'
  const snapshots = new Map([
    [root, { header: header(root) }],
    [child, { header: header(child, { parentSession: root, origin: 'subagent' }) }],
  ])
  const liveAgents = new Map([[root, {}], [child, {}]])
  const liveSessions = new Map([[root, { header: header(root) }], [child, { header: header(child) }]])
  const host = makeHost({ snapshots, liveSessions, liveAgents })
  const result = await host.service.delete(root)
  assert.equal(result.ok, true)
  assert.deepEqual(host.calls.disposed, [child, root])
  assert.deepEqual(host.calls.liveAtRegistryDelete, [])
  assert.deepEqual(host.calls.deleted, [root])
  assert.equal(host.calls.parallel[0].event, 'workspace/session-stop')
  assert.deepEqual(host.calls.parallel[0].request, { sessionIds: [root, child] })
})

test('invalid identifiers are rejected before touching services', async () => {
  const host = makeHost()
  for (const bad of ['', 'x'.repeat(1025), 42, null]) {
    const result = await host.service.delete(bad)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'invalid_id')
  }
  assert.deepEqual(host.calls.deleted, [])
})

for (const [name, arrange, code, assertUntouched] of [
  ['unsupported backend', () => {
    const root = 'unsupported'
    const snapshots = new Map([[root, { header: header(root) }]])
    const host = makeHost({ snapshots, capabilitiesDelete: false })
    return { host, root, snapshots }
  }, 'unsupported_backend', ({ host, snapshots }) => { assert.equal(snapshots.size, 1); assert.deepEqual(host.calls.deleted, []) }],
  ['subagent owned by a live parent', () => {
    const parent = 'parent'
    const root = 'child'
    const snapshots = new Map([[parent, { header: header(parent) }], [root, { header: header(root, { parentSession: parent, origin: 'subagent' }) }]])
    const liveAgents = new Map([[root, {}]])
    const liveSessions = new Map([[root, { header: header(root, { parentSession: parent, origin: 'subagent' }) }]])
    const host = makeHost({ snapshots, liveSessions, liveAgents })
    return { host, root, snapshots }
  }, 'subagent_owned', ({ host }) => { assert.deepEqual(host.calls.disposed, []); assert.deepEqual(host.calls.deleted, []) }],
  ['live session without an Agent owner', () => {
    const root = 'unowned'
    const snapshots = new Map([[root, { header: header(root) }]])
    const liveSessions = new Map([[root, { header: header(root) }]])
    const host = makeHost({ snapshots, liveSessions })
    return { host, root, snapshots }
  }, 'live_session_unsupported', ({ host }) => { assert.deepEqual(host.calls.disposed, []); assert.deepEqual(host.calls.deleted, []) }],
  ['missing lifecycle disposer', () => {
    const root = 'missing-disposer'
    const snapshots = new Map([[root, { header: header(root) }]])
    const liveAgents = new Map([[root, {}]])
    const liveSessions = new Map([[root, { header: header(root) }]])
    const host = makeHost({ snapshots, liveSessions, liveAgents, withoutDisposer: new Set([root]) })
    return { host, root, snapshots, liveAgents }
  }, 'dispose_unavailable', ({ host, liveAgents }) => { assert.deepEqual(host.calls.disposed, []); assert.equal(liveAgents.size, 1); assert.deepEqual(host.calls.deleted, []) }],
]) {
  test(`${name} is refused before changing storage or releasing Agents`, async () => {
    const { host, root, snapshots, liveAgents } = arrange()
    const result = await host.service.delete(root)
    assert.equal(result.ok, false)
    assert.equal(result.code, code)
    assertUntouched({ host, snapshots, liveAgents })
  })
}

test('stale or already-deleted identities complete idempotently', async () => {
  const host = makeHost()
  const result = await host.service.delete('missing')
  assert.deepEqual(result, { ok: true, sessionId: 'missing', deletedIds: [], alreadyGone: true, warnings: [] })
  assert.deepEqual(host.calls.deleted, ['missing'])
})

test('a lost success response followed by retry reports already deleted', async () => {
  const root = 'retry'
  const snapshots = new Map([[root, { header: header(root) }]])
  const host = makeHost({ snapshots })
  let loseResponse = true
  const originalGet = host.service.ctx.get
  host.service.ctx.get = name => name === 'workspaceRegistry'
    ? {
        async deleteSession(id) {
          const result = await originalGet(name).deleteSession(id)
          if (loseResponse) { loseResponse = false; throw new WorkspaceSessionDeleteFailedError() }
          return result
        },
      }
    : originalGet(name)
  const first = await host.service.delete(root)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'delete_failed')
  const second = await host.service.delete(root)
  assert.equal(second.ok, true)
  assert.equal(second.alreadyGone, true)
  assert.equal(snapshots.has(root), false)
})

test('pre-removal registry refusals map to definitive UI codes', async () => {
  for (const [error, code] of [
    [new SessionAlreadyOwnedError(), 'storage_busy'],
    [new WorkspaceSessionReleaseTimeoutError(), 'release_timeout'],
    [new WorkspaceSessionDeleteUnsupportedError('x'), 'unsupported_backend'],
    [new WorkspaceSessionDeleteOriginError('x'), 'subagent_owned'],
  ]) {
    const root = 'busy'
    const host = makeHost({ snapshots: new Map([[root, { header: header(root) }]]), deletionError: error })
    const result = await host.service.delete(root)
    assert.equal(result.ok, false)
    assert.equal(result.code, code)
  }
})

test('a partial deletion failure remains an uncertain delete_failed result for retry', async () => {
  const root = 'partial'
  const host = makeHost({ snapshots: new Map([[root, { header: header(root) }]]), deletionError: new WorkspaceSessionDeleteFailedError() })
  const result = await host.service.delete(root)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'delete_failed')
})

test('the Client contract no longer archives before calling the Host and recognises current failure codes', async () => {
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(client.includes("await ctx.uiWorkspace.archiveSession(sessionId"), false)
  for (const code of ['storage_busy', 'release_timeout', 'subagent_owned', 'registry_unavailable']) {
    assert.equal(client.includes(`'${code}'`), true, `missing Client classification for ${code}`)
  }
})
