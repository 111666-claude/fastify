'use strict'

// Regression tests for the per-request unique terminal state:
//   - a short-circuiting hook (reply.send + done) must stop the chain,
//   - hook errors and repeated done() settle the chain exactly once,
//   - a failed request cannot leave duplicate/half-applied state that a
//     later request observes,
//   - request/reply decorators and the normal success path keep working.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('..')

test('preHandler short-circuit through an asynchronous onSend stops later hooks and the handler', async (t) => {
  const calls = []
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.addHook('onSend', (request, reply, payload, done) => {
    if (request.url === '/short') {
      setImmediate(() => done())
    } else {
      done()
    }
  })

  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-1')
    reply.send({ outcome: 'short-circuit' })
    // The hook still signals completion; the terminal state must win.
    done()
  })
  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-2')
    done()
  })

  app.get('/short', (request, reply) => {
    calls.push('handler')
    reply.send({ outcome: 'handler' })
  })

  const res = await app.inject({ method: 'GET', url: '/short' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.payload), { outcome: 'short-circuit' })
  assert.deepEqual(calls, ['preHandler-1'])
})

test('a throwing preHandler is handled once and later preHandlers do not run', async (t) => {
  const calls = []
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-1')
    done(new Error('boom'))
  })
  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-2')
    done()
  })

  app.get('/', (request, reply) => {
    calls.push('handler')
    reply.send({ ok: true })
  })

  const res = await app.inject({ method: 'GET', url: '/' })
  assert.equal(res.statusCode, 500)
  assert.equal(JSON.parse(res.payload).message, 'boom')
  assert.deepEqual(calls, ['preHandler-1'])
})

test('a preHandler calling done() repeatedly settles the chain exactly once', async (t) => {
  const calls = []
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-1')
    reply.send({ first: true })
    done()
    // Re-entrant duplicate completion must not dispatch the error path or
    // advance the chain again.
    done(new Error('duplicate-done'))
  })
  app.addHook('preHandler', (request, reply, done) => {
    calls.push('preHandler-2')
    done()
  })

  app.get('/', (request, reply) => {
    calls.push('handler')
    reply.send({ second: true })
  })

  const res = await app.inject({ method: 'GET', url: '/' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.payload), { first: true })
  assert.deepEqual(calls, ['preHandler-1'])
})

test('a failed terminal request applies its operation exactly once and the next request sees clean state', async (t) => {
  const state = { operations: 0, lastStep: null }
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  // Stateful multi-step operation guarded by the preHandler chain. The
  // framework must execute the chain exactly once per request even when a
  // hook short-circuits after mutating shared state.
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.startsWith('/op')) {
      state.operations += 1
      state.lastStep = 'reserved'
      if (request.query.fail === '1') {
        reply.code(409).send({ error: 'conflict' })
        return
      }
      state.lastStep = 'committed'
    }
  })

  app.get('/op', (request, reply) => {
    reply.send({ operations: state.operations, lastStep: state.lastStep })
  })
  app.get('/state', (request, reply) => reply.send({ ...state }))

  const failed = await app.inject({ method: 'GET', url: '/op?fail=1' })
  assert.equal(failed.statusCode, 409)
  assert.equal(JSON.parse(failed.payload).error, 'conflict')
  assert.equal(state.operations, 1)

  const nextState = await app.inject({ method: 'GET', url: '/state' })
  assert.equal(nextState.statusCode, 200)
  assert.deepEqual(JSON.parse(nextState.payload), { operations: 1, lastStep: 'reserved' })

  const success = await app.inject({ method: 'GET', url: '/op' })
  assert.equal(success.statusCode, 200)
  assert.deepEqual(JSON.parse(success.payload), { operations: 2, lastStep: 'committed' })

  const finalState = await app.inject({ method: 'GET', url: '/state' })
  assert.deepEqual(JSON.parse(finalState.payload), { operations: 2, lastStep: 'committed' })
})

test('request and reply decorators stay available to terminal short-circuit hooks', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.decorateRequest('traceId', null)
  app.decorateReply('withTrace', function (traceId) {
    this.header('x-trace-id', traceId)
    return this
  })

  app.addHook('onRequest', (request, reply, done) => {
    request.traceId = 'trace-uid1182'
    done()
  })

  app.addHook('preHandler', (request, reply, done) => {
    reply.withTrace(request.traceId).send({ traced: request.traceId })
    done()
  })

  app.get('/', (request, reply) => {
    reply.send({ traced: 'handler-should-not-run' })
  })

  const res = await app.inject({ method: 'GET', url: '/' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-trace-id'], 'trace-uid1182')
  assert.deepEqual(JSON.parse(res.payload), { traced: 'trace-uid1182' })
})

test('normal async success path with hooks and decorators is unchanged', async (t) => {
  const order = []
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.decorate('shared', { value: 42 })

  app.addHook('onRequest', async (request) => { order.push('onRequest') })
  app.addHook('preHandler', async (request) => { order.push('preHandler') })
  app.addHook('onSend', async (request, reply, payload) => {
    order.push('onSend')
    return payload
  })
  app.addHook('onResponse', async (request, reply) => { order.push('onResponse') })

  app.get('/ok', async (request, reply) => {
    order.push('handler')
    return { shared: request.server.shared.value }
  })

  const res = await app.inject({ method: 'GET', url: '/ok' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.payload), { shared: 42 })
  assert.deepEqual(order, ['onRequest', 'preHandler', 'handler', 'onSend', 'onResponse'])
})

test('client abort during a delayed request does not crash the server or affect later requests', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.get('/slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    return { slow: true }
  })
  app.get('/ping', async () => 'pong')

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  const controller = new AbortController()
  const aborted = fetch(`${base}/slow`, { signal: controller.signal })
  setTimeout(() => controller.abort(), 40)
  await assert.rejects(aborted)

  // Let the aborted request's teardown settle.
  await new Promise((resolve) => setTimeout(resolve, 600))

  assert.equal(app.server.listening, true)
  const ping = await fetch(`${base}/ping`)
  assert.equal(ping.status, 200)
  assert.equal(await ping.text(), 'pong')
})
