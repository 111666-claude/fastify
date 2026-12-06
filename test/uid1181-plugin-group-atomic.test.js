'use strict'

// Acceptance tests for the atomic plugin-group loader (UID 1181).
//
// The feature under test loads a whole group of plugins at runtime with
// validate-then-publish semantics:
//   - the full group's dependencies, names and scopes are checked before
//     anything is published to the live graph,
//   - a failed or cancelled load leaves the previous plugin graph intact
//     and the result points at the conflicting instance,
//   - repeating the same group / triggering the same operation twice is
//     idempotent and reports a distinguishable `duplicate` outcome,
//   - success / failure / cancellation / duplication are all readable from
//     the returned result object (`status` + `ok`),
//   - ordinary register encapsulation, decorator visibility, prefixes and
//     404 behavior keep working, including for groups loaded onto a running
//     instance whose root hooks/decorators the group inherits.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('..')
const pluginGroup = require('../lib/plugin-group')
const { kTestInternals, kHooks, kPluginGroupManager } = require('../lib/symbols.js')

const internals = pluginGroup[kTestInternals]

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor (predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('timed out waiting for condition')
}

function namedPlugin (name, body, meta) {
  const plugin = async function namedGroupPlugin (server, options) {
    await body(server, options)
  }
  Object.defineProperty(plugin, 'name', { value: name, configurable: true })
  if (meta) {
    plugin[Symbol.for('plugin-meta')] = Object.assign({ name }, meta)
  }
  return plugin
}

test('a validated group is published atomically with routes, decorators, hooks, prefix and schema', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const users = namedPlugin('usersPlugin', async (f) => {
    f.decorate('groupState', { count: 3 })
    f.addHook('onSend', async (request, reply, payload) => {
      reply.header('x-group-on-send', 'applied')
      return payload
    })
    f.get('/users', async (request) => ({
      count: request.server.groupState.count,
      prefix: f.prefix
    }))
    f.post('/users', {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' } }
        }
      }
    }, async (request) => ({ created: request.body.name }))
  })

  const result = await app.loadPluginGroup([users], {
    name: 'users-group',
    prefix: '/api',
    key: 'users-group-v1'
  })

  assert.equal(result.status, 'success')
  assert.equal(result.ok, true)
  assert.equal(result.conflicts.length, 0)
  assert.equal(result.published.length, 1)
  assert.equal(result.published[0].name, 'usersPlugin')
  assert.equal(result.skipped.length, 0)
  assert.ok(typeof result.operationId === 'string' && result.operationId.length > 0)
  assert.ok(typeof result.durationMs === 'number')
  assert.equal(typeof result.retry, 'function')

  const get = await app.inject({ method: 'GET', url: '/api/users' })
  assert.equal(get.statusCode, 200)
  assert.deepEqual(get.json(), { count: 3, prefix: '/api' })
  assert.equal(get.headers['x-group-on-send'], 'applied')

  const postOk = await app.inject({
    method: 'POST',
    url: '/api/users',
    payload: { name: 'ada' }
  })
  assert.equal(postOk.statusCode, 200)
  assert.deepEqual(postOk.json(), { created: 'ada' })

  const postBad = await app.inject({
    method: 'POST',
    url: '/api/users',
    payload: {}
  })
  assert.equal(postBad.statusCode, 400)
  assert.equal(postBad.json().code, 'FST_ERR_VALIDATION')

  assert.equal(app.hasRoute({ method: 'GET', url: '/api/users' }), true)
  assert.equal(app.hasRoute({ method: 'POST', url: '/api/users' }), true)
  assert.match(app.printRoutes(), /users/)

  const missing = await app.inject({ method: 'GET', url: '/api/does-not-exist' })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().error, 'Not Found')
  assert.match(missing.json().message, /GET:\/api\/does-not-exist not found/)
})

test('a failure in a later entry leaves the old graph intact and points at the conflicting instance', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  // The pre-existing graph: a classic root route + decorator and a group
  // previously published through the new API.
  app.get('/legacy/ping', async (request) => ({ dec: request.server.legacyDec }))
  app.decorate('legacyDec', 'keep-me')
  await app.ready()

  const oldGroup = namedPlugin('oldGroupPlugin', async (f) => {
    f.get('/old-group/value', async () => ({ old: true }))
  })
  const oldResult = await app.loadPluginGroup([oldGroup], { key: 'old-group' })
  assert.equal(oldResult.status, 'success')

  const partial = namedPlugin('partialFirst', async (f) => {
    f.get('/new-partial', async () => ({ partial: true }))
    f.decorate('partialDecorator', 'half-applied')
  })
  const broken = namedPlugin('brokenSecond', async () => {
    throw new Error('boom-from-second-plugin')
  })

  const failed = await app.loadPluginGroup([partial, broken], { key: 'bad-group' })

  // The call resolves with a directly readable outcome instead of rejecting.
  assert.equal(failed.status, 'failed')
  assert.equal(failed.ok, false)
  assert.equal(failed.conflicts.length, 1)
  const conflict = failed.conflicts[0]
  assert.equal(conflict.instance.index, 1)
  assert.equal(conflict.instance.name, 'brokenSecond')
  assert.match(conflict.message, /boom-from-second-plugin/)
  assert.equal(failed.error && failed.error.message, 'boom-from-second-plugin')

  // Nothing from the failed group reached the live graph.
  const partialRes = await app.inject({ method: 'GET', url: '/new-partial' })
  assert.equal(partialRes.statusCode, 404)
  assert.equal(app.hasDecorator('partialDecorator'), false)

  // The old plugin graph (both classic and previously published groups) is
  // still fully visible and serving.
  const legacy = await app.inject({ method: 'GET', url: '/legacy/ping' })
  assert.equal(legacy.statusCode, 200)
  assert.deepEqual(legacy.json(), { dec: 'keep-me' })

  const oldGroupRes = await app.inject({ method: 'GET', url: '/old-group/value' })
  assert.equal(oldGroupRes.statusCode, 200)
  assert.deepEqual(oldGroupRes.json(), { old: true })
})

test('a route duplicated inside the group is rejected with the owning entry and publishes nothing', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const first = namedPlugin('dupFirst', async (f) => {
    f.get('/dup-route', async () => ({ who: 'first' }))
  })
  const second = namedPlugin('dupSecond', async (f) => {
    f.get('/dup-route', async () => ({ who: 'second' }))
  })

  const result = await app.loadPluginGroup([first, second], { key: 'internal-dup' })
  assert.equal(result.status, 'failed')
  assert.equal(result.ok, false)
  assert.ok(result.conflicts.some(c => c.type === 'route-conflict'))
  const routeConflict = result.conflicts.find(c => c.type === 'route-conflict')
  assert.equal(routeConflict.instance.index, 1)
  assert.equal(routeConflict.instance.name, 'dupSecond')
  assert.match(routeConflict.message, /\/dup-route/)

  const res = await app.inject({ method: 'GET', url: '/dup-route' })
  assert.equal(res.statusCode, 404)
})

test('a route conflicting with the live graph is validated before merge and the whole group is rejected', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.get('/existing-route', async () => ({ existing: true }))
  await app.ready()

  const group = namedPlugin('conflictWithLive', async (f) => {
    f.get('/existing-route', async () => ({ should: 'not-win' }))
    f.get('/brand-new-route', async () => ({ brand: true }))
  })

  const result = await app.loadPluginGroup([group], { key: 'live-conflict' })
  assert.equal(result.status, 'failed')
  assert.ok(result.conflicts.some(c => c.type === 'route-conflict' && /GET \/existing-route/.test(c.target)))

  // The non-conflicting sibling route is not published either: the group is
  // an all-or-nothing unit.
  const brandNew = await app.inject({ method: 'GET', url: '/brand-new-route' })
  assert.equal(brandNew.statusCode, 404)

  const existing = await app.inject({ method: 'GET', url: '/existing-route' })
  assert.equal(existing.statusCode, 200)
  assert.deepEqual(existing.json(), { existing: true })
})

test('a decorator redeclaration inside one scope is a structured decorator conflict', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const plugin = namedPlugin('decoratorClash', async (f) => {
    f.get('/dec-clash-route', async () => ({ ok: true }))
    f.decorate('clashingDecorator', 1)
    f.decorate('clashingDecorator', 2)
  })

  const result = await app.loadPluginGroup([plugin], { key: 'dec-clash' })
  assert.equal(result.status, 'failed')
  const conflict = result.conflicts[0]
  assert.equal(conflict.type, 'decorator-conflict')
  assert.equal(conflict.target, 'clashingDecorator')
  assert.equal(conflict.instance.name, 'decoratorClash')

  const res = await app.inject({ method: 'GET', url: '/dec-clash-route' })
  assert.equal(res.statusCode, 404)
})

test('missing plugin dependencies are reported as conflicts naming the requiring instance', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const needsMissing = namedPlugin('needsMissingDep', async (f) => {
    f.get('/needs-dep', async () => ({ ok: true }))
  }, { dependencies: ['does-not-exist-dep'] })

  const result = await app.loadPluginGroup([needsMissing], { key: 'missing-dep' })
  assert.equal(result.status, 'failed')
  const depConflict = result.conflicts.find(c => c.type === 'dependency-conflict')
  assert.ok(depConflict)
  assert.equal(depConflict.target, 'does-not-exist-dep')
  assert.equal(depConflict.instance.name, 'needsMissingDep')

  const res = await app.inject({ method: 'GET', url: '/needs-dep' })
  assert.equal(res.statusCode, 404)
})

test('intra-group dependencies are topologically ordered even when declared out of order', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const base = namedPlugin('base-service', async (f) => {
    f.decorate('baseReady', true)
    f.get('/base', async () => ({ base: true }))
  }, {})
  const dependent = namedPlugin('dependent-service', async (f) => {
    f.get('/dependent', async () => ({ baseReady: f.hasDecorator('baseReady') }))
  }, { dependencies: ['base-service'] })

  // Declared dependent first; the planner must run the provider first.
  const result = await app.loadPluginGroup([dependent, base], { key: 'topo-deps' })
  assert.equal(result.status, 'success', result.conflicts.map(c => c.message).join('; '))

  const baseRes = await app.inject({ method: 'GET', url: '/base' })
  assert.equal(baseRes.statusCode, 200)
})

test('two distinct plugin instances claiming the same declared name are a naming conflict', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const one = namedPlugin('shared-name', async () => {})
  const two = namedPlugin('shared-name', async () => {})

  const result = await app.loadPluginGroup([one, two], { key: 'name-clash' })
  assert.equal(result.status, 'failed')
  const nameConflict = result.conflicts.find(c => c.type === 'name-conflict')
  assert.ok(nameConflict)
  assert.equal(nameConflict.target, 'shared-name')
  assert.equal(nameConflict.instances.length, 2)
})

test('repeating the same group is idempotent and reports a distinguishable duplicate', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let derivedRuns = 0
  const derivedPlugin = async function derivedIdempotentPlugin (f) {
    derivedRuns += 1
    f.get('/idem/ping', async () => ({ runs: derivedRuns }))
  }

  const first = await app.loadPluginGroup([derivedPlugin], { name: 'idem' })
  assert.equal(first.status, 'success')
  assert.equal(first.ok, true)
  assert.equal(derivedRuns, 1)

  // Same function references and same prefix -> the derived idempotency key
  // is stable even without an explicit key.
  const second = await app.loadPluginGroup([derivedPlugin], { name: 'idem' })
  assert.equal(second.status, 'duplicate')
  assert.equal(second.ok, true)
  assert.equal(second.duplicateOf, first.operationId)
  assert.equal(derivedRuns, 1)

  const res = await app.inject({ method: 'GET', url: '/idem/ping' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { runs: 1 })

  // An explicit key is independently idempotent for its own group.
  let keyedRuns = 0
  const keyedPlugin = async function keyedIdempotentPlugin (f) {
    keyedRuns += 1
    f.get('/keyed/ping', async () => ({ runs: keyedRuns }))
  }
  const keyedFirst = await app.loadPluginGroup([keyedPlugin], { key: 'explicit-idem-key' })
  assert.equal(keyedFirst.status, 'success')
  const keyedSecond = await app.loadPluginGroup([keyedPlugin], { key: 'explicit-idem-key' })
  assert.equal(keyedSecond.status, 'duplicate')
  assert.equal(keyedRuns, 1)
})

test('concurrent duplicate triggers coalesce into one execution with success and duplicate outcomes', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let runs = 0
  const slow = async function coalescePlugin (f) {
    runs += 1
    await sleep(80)
    f.get('/coalesce/ping', async () => ({ runs }))
  }

  const [first, second] = await Promise.all([
    app.loadPluginGroup([slow], { key: 'coalesce-key' }),
    app.loadPluginGroup([slow], { key: 'coalesce-key' })
  ])

  assert.equal(runs, 1)
  const statuses = [first.status, second.status].sort()
  assert.deepEqual(statuses, ['duplicate', 'success'])
  const success = first.status === 'success' ? first : second
  const duplicate = first.status === 'duplicate' ? first : second
  assert.equal(success.ok, true)
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.duplicateOf, success.operationId)

  const res = await app.inject({ method: 'GET', url: '/coalesce/ping' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { runs: 1 })
})

test('an aborted load is cancelled with a distinguishable result and publishes nothing', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let entered = false
  const hanging = async function hangingPlugin (f) {
    entered = true
    // Never settles; the abort path must not wait for the plugin body.
    await new Promise(() => {})
    f.get('/cancelled-route', async () => ({}))
  }

  const controller = new AbortController()
  const loadPromise = app.loadPluginGroup([hanging], {
    key: 'cancel-signal',
    signal: controller.signal
  })

  await waitFor(() => entered)
  controller.abort(new Error('operator cancelled'))

  const result = await loadPromise
  assert.equal(result.status, 'cancelled')
  assert.equal(result.ok, false)
  assert.ok(result.error)
  assert.match(result.error.message, /operator cancelled/)

  const res = await app.inject({ method: 'GET', url: '/cancelled-route' })
  assert.equal(res.statusCode, 404)
})

test('the fluent builder exposes a cancelable handle with the same result contract', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let entered = false
  const hanging = async function builderHanging (f) {
    entered = true
    await new Promise(() => {})
    f.get('/builder-cancelled', async () => ({}))
  }

  const handle = app.pluginGroup({ name: 'builder-group', key: 'builder-cancel' })
    .add(hanging)
    .start()

  assert.ok(handle.id)
  assert.equal(typeof handle.cancel, 'function')
  await waitFor(() => entered)
  handle.cancel()

  const result = await handle.promise
  assert.equal(result.status, 'cancelled')
  assert.equal(result.ok, false)

  const res = await app.inject({ method: 'GET', url: '/builder-cancelled' })
  assert.equal(res.statusCode, 404)
})

test('a failed operation is recoverable: the result carries retry and a corrected group can succeed', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const bad = namedPlugin('recoverBad', async () => {
    throw new Error('temporary failure')
  })
  const failed = await app.loadPluginGroup([bad], { key: 'recover-key' })
  assert.equal(failed.status, 'failed')
  assert.equal(typeof failed.retry, 'function')

  // Retrying the same failing definition reports failure again without
  // rejecting or duplicating state.
  const retried = await failed.retry()
  assert.equal(retried.status, 'failed')

  const good = namedPlugin('recoverGood', async (f) => {
    f.get('/recovered', async () => ({ recovered: true }))
  })
  const recovered = await app.loadPluginGroup([good], { key: 'recover-key' })
  assert.equal(recovered.status, 'success')
  assert.equal(recovered.ok, true)

  const res = await app.inject({ method: 'GET', url: '/recovered' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { recovered: true })
})

test('classic register, encapsulation, prefixes and 404 behavior coexist with the new API', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.register(async function classicPlugin (f) {
    f.decorate('classicDec', 'classic-value')
    f.get('/hello', async (request) => ({ dec: request.server.classicDec }))
  }, { prefix: '/classic' })

  await app.ready()

  const classic = await app.inject({ method: 'GET', url: '/classic/hello' })
  assert.equal(classic.statusCode, 200)
  assert.deepEqual(classic.json(), { dec: 'classic-value' })

  const classic404 = await app.inject({ method: 'GET', url: '/classic/missing' })
  assert.equal(classic404.statusCode, 404)
  assert.equal(classic404.json().error, 'Not Found')
  assert.match(classic404.json().message, /GET:\/classic\/missing not found/)

  const root404 = await app.inject({ method: 'GET', url: '/totally-missing' })
  assert.equal(root404.statusCode, 404)
  assert.equal(root404.json().error, 'Not Found')

  // The new capability is available on the same instance after boot.
  const group = namedPlugin('coexistGroup', async (f) => {
    f.get('/new-hello', async () => ({ newApi: true }))
  })
  const result = await app.registerGroup([group], { prefix: '/new', key: 'coexist' })
  assert.equal(result.status, 'success')

  const both = await Promise.all([
    app.inject({ method: 'GET', url: '/classic/hello' }),
    app.inject({ method: 'GET', url: '/new/new-hello' })
  ])
  assert.equal(both[0].statusCode, 200)
  assert.equal(both[1].statusCode, 200)
  assert.deepEqual(both[1].json(), { newApi: true })
})

test('a runtime group inherits live root hooks and decorators (hot-reload context compatibility)', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.decorate('rootDec', { answer: 42 })
  app.decorateRequest('rootTrace', null)
  app.addHook('onRequest', async (request) => {
    request.rootTrace = 'root-hook-ran'
  })
  app.get('/root-route', async (request) => ({
    dec: request.server.rootDec.answer,
    trace: request.rootTrace
  }))
  await app.ready()

  const group = namedPlugin('hotGroup', async (f) => {
    f.addHook('onRequest', async (request) => {
      request.groupSawRoot = request.rootTrace
    })
    f.get('/hot', async (request) => ({
      rootDecorator: request.server.rootDec.answer,
      rootTrace: request.rootTrace,
      groupSawRoot: request.groupSawRoot
    }))
  })

  const result = await app.loadPluginGroup([group], { prefix: '/hot', key: 'hot-context' })
  assert.equal(result.status, 'success', result.conflicts.map(c => c.message).join('; '))

  const res = await app.inject({ method: 'GET', url: '/hot/hot' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), {
    rootDecorator: 42,
    rootTrace: 'root-hook-ran',
    groupSawRoot: 'root-hook-ran'
  })

  const root = await app.inject({ method: 'GET', url: '/root-route' })
  assert.equal(root.statusCode, 200)
  assert.deepEqual(root.json(), { dec: 42, trace: 'root-hook-ran' })
})

test('in-flight requests to the old graph complete while a group is published and a bad group is rejected', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let releaseOld
  let oldEntered
  const oldEnteredPromise = new Promise(resolve => { oldEntered = resolve })

  app.get('/slow-old', async () => {
    oldEntered()
    await new Promise(resolve => { releaseOld = resolve })
    return { servedBy: 'old-graph' }
  })
  app.get('/fast-old', async () => ({ servedBy: 'old-graph' }))

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  // Start a request that stays inside the old handler while the swap happens.
  const oldRequest = fetch(`${base}/slow-old`)
  await oldEnteredPromise
  await waitFor(() => typeof releaseOld === 'function')

  const goodGroup = namedPlugin('hotGood', async (f) => {
    f.get('/ping', async () => ({ servedBy: 'new-group' }))
  })
  const badPartial = namedPlugin('hotBadPartial', async (f) => {
    f.get('/bad-partial', async () => ({ partial: true }))
  })
  const badBoom = namedPlugin('hotBadBoom', async () => {
    throw new Error('hot swap failure')
  })

  const [goodResult, badResult] = await Promise.all([
    app.loadPluginGroup([goodGroup], { prefix: '/new', key: 'hot-good' }),
    app.loadPluginGroup([badPartial, badBoom], { key: 'hot-bad' })
  ])

  assert.equal(goodResult.status, 'success')
  assert.equal(badResult.status, 'failed')
  assert.equal(badResult.conflicts[0].instance.name, 'hotBadBoom')
  assert.equal(badResult.conflicts[0].instance.index, 1)

  // Let the in-flight old request finish; it must still succeed.
  releaseOld()
  const oldRes = await oldRequest
  assert.equal(oldRes.status, 200)
  assert.deepEqual(await oldRes.json(), { servedBy: 'old-graph' })

  const fastOld = await fetch(`${base}/fast-old`)
  assert.equal(fastOld.status, 200)
  assert.deepEqual(await fastOld.json(), { servedBy: 'old-graph' })

  const newRes = await fetch(`${base}/new/ping`)
  assert.equal(newRes.status, 200)
  assert.deepEqual(await newRes.json(), { servedBy: 'new-group' })

  // The earlier entry of the failed group must not be reachable even over
  // a real socket: the failed transaction published nothing.
  const partial = await fetch(`${base}/bad-partial`)
  assert.equal(partial.status, 404)

  const missing = await fetch(`${base}/any-missing-path`)
  assert.equal(missing.status, 404)
})

test('planning helpers normalize entry shapes and compose prefixes', () => {
  assert.equal(internals.joinPrefix('', '/api'), '/api')
  assert.equal(internals.joinPrefix('/v1', 'users'), '/v1/users')
  assert.equal(internals.joinPrefix('/v1/', '/users'), '/v1/users')
  assert.equal(internals.joinPrefix('/v1', '/users'), '/v1/users')

  const plugin = async function helperPlugin () {}
  const tuplePlugin = async function tupleHelperPlugin () {}
  const planA = internals.normalizeGroup([plugin, [tuplePlugin, { prefix: '/x' }]], { prefix: '/p' })
  assert.equal(planA.entries.length, 2) // function entry + [plugin, options] tuple entry
  assert.equal(planA.prefix, '/p')
  assert.equal(planA.entries[0].plugin, plugin)
  assert.equal(planA.entries[1].plugin, tuplePlugin)
  assert.equal(planA.entries[1].options.prefix, '/x')

  const inlinePlugin = async function inlineEntry () {}
  const descriptor = internals.normalizeGroup({
    name: 'desc',
    key: 'desc-key',
    prefix: '/d',
    plugins: [
      { plugin, id: 'explicit-id', prefix: '/e', dependsOn: ['dep-a'] },
      [inlinePlugin, { prefix: '/i' }]
    ]
  })
  assert.equal(descriptor.key, 'desc-key')
  assert.equal(descriptor.entries[0].id, 'explicit-id')
  assert.equal(descriptor.entries[0].prefix, '/e')
  assert.deepEqual(descriptor.entries[0].dependsOn, ['dep-a'])
  assert.equal(descriptor.entries[1].plugin, inlinePlugin)
  assert.equal(descriptor.entries[1].prefix, '/i')
  assert.equal(descriptor.entries.length, 2)

  // Stable derived key for the same references and prefix.
  const first = internals.normalizeGroup([plugin], { prefix: '/same' })
  const second = internals.normalizeGroup([plugin], { prefix: '/same' })
  assert.equal(first.key, second.key)
})

test('the manager exposes per-app groups and the hook registry is untouched by planning', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())
  const manager = app[kPluginGroupManager]
  assert.ok(manager)
  assert.equal(typeof manager.load, 'function')
  assert.equal(app[kHooks].onRequest.length, 0)

  const plugin = namedPlugin('registryProbe', async (f) => {
    f.get('/registry-probe', async () => ({ ok: true }))
  })
  const result = await app.loadPluginGroup([plugin], { key: 'registry-probe' })
  assert.equal(result.status, 'success')
  assert.equal(manager.hasGroup(result.key), true)
  assert.ok(manager.getGroup(result.key).sandbox)

  const res = await app.inject({ method: 'GET', url: '/registry-probe' })
  assert.equal(res.statusCode, 200)
})
