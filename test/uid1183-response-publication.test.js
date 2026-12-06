'use strict'

// UID 1183 acceptance regression tests.
//
// The response schema, the compiled serializer and the media type must be
// bound as ONE versioned publication that is selected before the first
// byte. Switching the response schema on the same route must never leave a
// request encoded with the previous definition, and streams / empty
// replies must participate in the same negotiation instead of bypassing
// it.
//
// The tests observe the three terminal outcomes the task requires:
//   - success: schema-encoded body with the bound media type,
//   - failure: a safe stable error before commit, or a stopped stream
//     after commit,
//   - cancellation: client abort tears the source stream down and leaves
//     no timers, sockets or background reads behind.
// Repeated cycles must not accumulate connections, caches or tasks.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { Readable } = require('node:stream')

const Fastify = require('..')
const ContentType = require('../lib/content-type')
const {
  republishResponseSchema,
  selectResponsePublication
} = require('../lib/response-publication')
const {
  kRouteContext,
  kSchemaController,
  kSchemaResponse,
  kResponsePublicationVersion,
  kReplyCacheSerializeFns,
  kSchemaRevision
} = require('../lib/symbols')

const MEDIA_V1 = 'application/vnd.uid1183.v1+json'
const MEDIA_V2 = 'application/vnd.uid1183.v2+json'
const MEDIA_STREAM = 'application/vnd.uid1183.stream+json'

function responseSchemaV1 () {
  return {
    200: {
      content: {
        [MEDIA_V1]: {
          schema: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string' } }
          }
        }
      }
    }
  }
}

function responseSchemaV2 () {
  return {
    200: {
      content: {
        [MEDIA_V2]: {
          schema: {
            type: 'object',
            required: ['label'],
            properties: { label: { type: 'string' } }
          }
        }
      }
    }
  }
}

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('switching the response schema on the same route republishes version, serializer and media type atomically', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let dataContext = null

  app.get('/data', { schema: { response: responseSchemaV1() } }, (req, reply) => {
    dataContext = reply[kRouteContext]
    const compiler = dataContext.serializerCompiler || app[kSchemaController].serializerCompiler

    if (req.query.v === '2') {
      const version = republishResponseSchema(dataContext, responseSchemaV2(), compiler)
      assert.equal(version, 2)
      reply.type(MEDIA_V2)
    } else if (req.query.v === 'v1-again') {
      const version = republishResponseSchema(dataContext, responseSchemaV1(), compiler)
      assert.equal(version, 3)
      reply.type(MEDIA_V1)
    } else {
      reply.type(MEDIA_V1)
    }

    reply.send({ name: 'alice', label: 'ALICE' })
  })

  const first = await app.inject({ method: 'GET', url: '/data?v=1' })
  assert.equal(first.statusCode, 200)
  assert.match(first.headers['content-type'], new RegExp(`${MEDIA_V1.replace(/[+.]/g, '\\$&')}(;|$)`))
  // The v1 serializer only knows `name`; `label` must not leak through.
  assert.equal(first.payload, JSON.stringify({ name: 'alice' }))

  const switched = await app.inject({ method: 'GET', url: '/data?v=2' })
  assert.equal(switched.statusCode, 200)
  assert.match(switched.headers['content-type'], new RegExp(`${MEDIA_V2.replace(/[+.]/g, '\\$&')}(;|$)`))
  // The republished v2 serializer encodes `label`; the old v1 fn is gone
  // from the route publication table.
  assert.equal(switched.payload, JSON.stringify({ label: 'ALICE' }))

  const switchedBack = await app.inject({ method: 'GET', url: '/data?v=v1-again' })
  assert.equal(switchedBack.statusCode, 200)
  assert.match(switchedBack.headers['content-type'], new RegExp(`${MEDIA_V1.replace(/[+.]/g, '\\$&')}(;|$)`))
  assert.equal(switchedBack.payload, JSON.stringify({ name: 'alice' }))

  assert.equal(dataContext[kResponsePublicationVersion], 3)

  const publication = selectResponsePublication(
    dataContext,
    200,
    `${MEDIA_V1}; charset=utf-8`
  )
  assert.ok(publication)
  assert.equal(publication.version, 3)
  assert.equal(publication.mediaType, MEDIA_V1)
  assert.ok(Object.isFrozen(publication))
  assert.equal(
    publication.serializer,
    dataContext[kSchemaResponse][200][MEDIA_V1]
  )

  // The main route path compiles through the response table, not the
  // per-reply ad-hoc WeakMap cache, so repeated requests do not grow it.
  assert.equal(dataContext[kReplyCacheSerializeFns], null)
})

test('streams, web-style streams and empty replies negotiate and bind the schema media type', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.get('/stream', {
    schema: {
      response: {
        200: {
          content: {
            [MEDIA_STREAM]: {
              schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' } }
              }
            }
          }
        }
      }
    }
  }, (_req, reply) => {
    const source = new Readable({ read () {} })
    source.push(Buffer.from('{"ok":true}'))
    source.push(null)
    reply.send(source)
  })

  app.get('/empty', {
    schema: {
      response: {
        200: {
          content: {
            [MEDIA_STREAM]: {
              schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' } }
              }
            }
          }
        }
      }
    }
  }, (_req, reply) => {
    reply.code(200).send()
  })

  app.get('/wildcard', {
    schema: {
      response: {
        200: {
          content: {
            '*/*': { schema: { type: 'string' } }
          }
        }
      }
    }
  }, (_req, reply) => {
    reply.type('application/json').send(Readable.from(['hello']))
  })

  const stream = await app.inject({ method: 'GET', url: '/stream' })
  assert.equal(stream.statusCode, 200)
  assert.equal(stream.headers['content-type'], `${MEDIA_STREAM}; charset=utf-8`)
  assert.equal(stream.payload, '{"ok":true}')

  const empty = await app.inject({ method: 'GET', url: '/empty' })
  assert.equal(empty.statusCode, 200)
  assert.equal(empty.headers['content-type'], `${MEDIA_STREAM}; charset=utf-8`)
  assert.equal(empty.payload, '')
  assert.equal(empty.headers['content-length'], '0')

  const wildcard = await app.inject({ method: 'GET', url: '/wildcard' })
  assert.equal(wildcard.statusCode, 200)
  assert.equal(wildcard.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(wildcard.payload, 'hello')
})

test('success path keeps plain JSON schemas, validation failures and custom serializers compatible', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.get('/plain', {
    schema: {
      response: {
        200: {
          type: 'object',
          properties: { name: { type: 'string' } }
        }
      }
    }
  }, (_req, reply) => {
    reply.send({ name: 'alice', extra: 'dropped' })
  })

  app.get('/validated', {
    schema: {
      querystring: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'integer' } }
      }
    }
  }, () => ({ ok: true }))

  app.get('/reply-serializer', (_req, reply) => {
    reply.serializer((data) => `CUSTOM-${JSON.stringify(data)}`).send({ a: 1 })
  })

  let compilerCalls = 0
  app.get('/compiler', {
    schema: {
      response: {
        200: {
          type: 'object',
          properties: { a: { type: 'number' } }
        }
      }
    },
    serializerCompiler: () => {
      compilerCalls += 1
      return () => '{"compiled":true}'
    }
  }, () => ({ a: 1 }))

  app.get('/ping', async () => 'pong')

  const plain = await app.inject('/plain')
  assert.equal(plain.statusCode, 200)
  assert.equal(plain.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(plain.payload, '{"name":"alice"}')

  const validation = await app.inject('/validated')
  assert.equal(validation.statusCode, 400)
  assert.equal(validation.json().code, 'FST_ERR_VALIDATION')

  const custom = await app.inject('/reply-serializer')
  assert.equal(custom.statusCode, 200)
  assert.equal(custom.payload, 'CUSTOM-{"a":1}')

  const compiled = await app.inject('/compiler')
  assert.equal(compiled.statusCode, 200)
  assert.equal(compiled.payload, '{"compiled":true}')
  // The route compiles its response table once; Fastify's generated HEAD
  // route may compile the same schema a second time, so only the lower
  // bound is asserted here.
  assert.ok(compilerCalls >= 1)

  const ping = await app.inject('/ping')
  assert.equal(ping.statusCode, 200)
  assert.equal(ping.payload, 'pong')
})

test('serialization failure before commit returns a safe stable error and the server keeps serving', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.get('/bad-schema', {
    schema: {
      response: {
        200: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' } }
        }
      }
    }
  }, (_req, reply) => {
    reply.send({})
  })

  app.get('/undeclared-media', {
    schema: {
      response: {
        200: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { name: { type: 'string' } }
              }
            }
          }
        }
      }
    }
  }, (_req, reply) => {
    reply.type('application/hal+json').send({ name: 'alice', secret: 'must-not-leak' })
  })

  app.get('/ping', async () => 'pong')

  const badSchema = await app.inject('/bad-schema')
  assert.equal(badSchema.statusCode, 500)
  assert.equal(badSchema.headers['content-type'], 'application/json; charset=utf-8')
  const body = badSchema.json()
  assert.equal(body.statusCode, 500)
  assert.equal(body.error, 'Internal Server Error')
  assert.match(body.message, /"name" is required/)

  const undeclared = await app.inject('/undeclared-media')
  assert.equal(undeclared.statusCode, 500)
  const errorBody = undeclared.json()
  assert.equal(errorBody.code, 'FST_ERR_MISSING_CONTENTTYPE_SERIALIZATION_FN')
  assert.match(errorBody.message, /200:application\/hal\+json/)
  assert.equal(errorBody.message.includes('secret'), false)

  const ping = await app.inject('/ping')
  assert.equal(ping.statusCode, 200)
  assert.equal(ping.payload, 'pong')
})

test('an error completing after an asynchronous onSend hook is handled as a safe error before commit', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  app.addHook('onSend', (_request, _reply, payload, done) => {
    setImmediate(() => done())
  })

  app.get('/', (req, reply) => {
    reply.redirect(req.query.to)
  })
  app.get('/health', async () => 'healthy')

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  const response = await fetch(`${base}/?to=/%E2%80%99`, { redirect: 'manual' })
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.code, 'ERR_INVALID_CHAR')
  assert.equal(response.headers.get('location'), null)

  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200)
  assert.equal(await health.text(), 'healthy')

  await app.close()
})

test('a late send completion error after headers were sent stops the response instead of crashing', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let onErrorCalled = false
  app.addHook('onError', (_request, _reply, _error, done) => {
    onErrorCalled = true
    done()
  })

  app.addHook('onSend', (request, reply, payload, done) => {
    if (request.url !== '/committed') {
      done()
      return
    }
    // Commit headers and a partial chunk ourselves, then complete the hook
    // asynchronously; the normal send path will hit ERR_HTTP_HEADERS_SENT.
    reply.raw.writeHead(200, { 'content-type': 'text/plain' })
    reply.raw.write('partial')
    setImmediate(() => done())
  })

  app.get('/committed', () => 'hello')
  app.get('/health', async () => 'healthy')

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  await assert.rejects(async () => {
    const response = await fetch(`${base}/committed`)
    await response.text()
  })
  assert.equal(onErrorCalled, false)

  await delay(100)
  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200)
  assert.equal(await health.text(), 'healthy')

  await app.close()
})

test('a stream failure after headers are committed stops the stream and later requests succeed', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let source = null
  app.get('/stream-fail', (_req, reply) => {
    source = new Readable({ read () {} })
    source.push(Buffer.from('partial-'))
    setTimeout(() => {
      if (!source.destroyed) {
        source.destroy(new Error('stream-boom'))
      }
    }, 40)
    reply.send(source)
  })
  app.get('/ping', async () => 'pong')

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  const response = await fetch(`${base}/stream-fail`)
  assert.ok(response.status >= 200)
  let readError = null
  try {
    await response.text()
  } catch (err) {
    readError = err
  }
  assert.ok(readError, 'the client body read must fail when the stream is destroyed')

  await delay(150)
  assert.equal(source.destroyed, true)

  const ping = await fetch(`${base}/ping`)
  assert.equal(ping.status, 200)
  assert.equal(await ping.text(), 'pong')

  await app.close()
})

test('client cancellation across repeated cycles tears streams down and accumulates no timers or connections', async (t) => {
  const cycles = 8
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  const activeTimers = new Set()
  const sources = []

  app.get('/slow', (_req, reply) => {
    const source = new Readable({ read () {} })
    sources.push(source)

    let ticks = 0
    const timer = setInterval(() => {
      if (source.destroyed) {
        clearInterval(timer)
        activeTimers.delete(timer)
        return
      }
      ticks += 1
      source.push(Buffer.from(`tick-${ticks}\n`))
    }, 15)
    activeTimers.add(timer)

    source.on('close', () => {
      clearInterval(timer)
      activeTimers.delete(timer)
    })

    reply.send(source)
  })

  app.get('/ok', async () => ({ ok: true }))
  app.get('/fail', (_req, reply) => {
    reply.code(500).send({ broken: true })
  })

  const base = await app.listen({ port: 0, host: '127.0.0.1' })

  const cancelOneCycle = () => new Promise((resolve) => {
    const req = http.get(`${base}/slow`, (res) => {
      let receivedChunk = false
      res.on('data', () => {
        if (!receivedChunk) {
          receivedChunk = true
          // Let the stream be actively piped, then cancel the client.
          setTimeout(() => req.destroy(), 10)
        }
      })
      res.on('close', () => resolve())
      res.on('error', () => resolve())
    })
    req.on('error', () => resolve())
  })

  for (let i = 0; i < cycles; i += 1) {
    // Interleave the three terminal outcomes: success, failure, cancellation.
    const ok = await app.inject('/ok')
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.json(), { ok: true })

    const fail = await app.inject('/fail')
    assert.equal(fail.statusCode, 500)
    assert.deepEqual(fail.json(), { broken: true })

    await cancelOneCycle()
    // Allow the server-side response `close`/eos teardown to settle.
    await delay(60)

    assert.equal(activeTimers.size, 0, `cycle ${i}: no interval timer survives cancellation`)
    assert.ok(
      sources.every((source) => source.destroyed),
      `cycle ${i}: every source stream is destroyed`
    )
  }

  assert.equal(sources.length, cycles)

  const ping = await app.inject('/ok')
  assert.equal(ping.statusCode, 200)

  await app.close()
  await delay(150)
  assert.equal(app.server.listening, false)

  const leftoverServers = process._getActiveHandles()
    .filter((handle) => handle != null && handle.constructor?.name === 'Server')
  assert.equal(leftoverServers.length, 0, 'no listening server handle remains after close')

  // The shared content-type parse cache is bounded (Fifo 100) and the
  // publication layer keeps no per-request growing cache.
  assert.ok(ContentType.cache.size <= 100)
})

test('compileSerializationSchema does not reuse a serializer compiled for a mutated schema revision', async (t) => {
  const app = Fastify({ logger: false })
  t.after(() => app.close())

  let observed = null

  app.get('/cache', (_req, reply) => {
    const schema = {
      [kSchemaRevision]: 1,
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } }
    }

    const fnV1 = reply.compileSerializationSchema(schema)
    const outV1 = fnV1({ name: 'alice', extra: 1 })

    // Switch the same schema object to a new definition and advance revision.
    schema[kSchemaRevision] = 2
    schema.required = ['label']
    schema.properties = { label: { type: 'string' } }

    const fnV2 = reply.compileSerializationSchema(schema)
    const outV2 = fnV2({ label: 'bob', name: 'stale' })
    const outV1Again = fnV1({ name: 'carol' })

    observed = {
      sameFn: fnV1 === fnV2,
      outV1,
      outV2,
      outV1Again
    }

    reply.send({ ok: true })
  })

  const res = await app.inject('/cache')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(observed, {
    sameFn: false,
    outV1: '{"name":"alice"}',
    outV2: '{"label":"bob"}',
    outV1Again: '{"name":"carol"}'
  })
})
