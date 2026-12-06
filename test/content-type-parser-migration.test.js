'use strict'

const { test } = require('node:test')
const Fastify = require('..')

test('parser selection and body decoding share the same normalization result', async t => {
  for (const contentTypeParserMode of ['legacy', 'normalized']) {
    await t.test(`mode: ${contentTypeParserMode}`, async t => {
      t.plan(4)
      const fastify = Fastify({ contentTypeParserMode })

      fastify.post('/', (req, reply) => reply.send(req.body))

      // Parameter names and the media type itself are case-insensitive: all
      // of these must be normalized to the same ContentType and therefore
      // reach the same parser.
      for (const header of [
        'application/json',
        'Application/JSON',
        'application/json; charset=utf-8',
        'Application/JSON; CHARSET="UTF-8"'
      ]) {
        const res = await fastify.inject({
          method: 'POST',
          url: '/',
          headers: { 'content-type': header },
          payload: JSON.stringify({ hello: 'world' })
        })
        t.assert.strictEqual(res.statusCode, 200, header)
      }
    })
  }
})

test('duplicated content-type headers', async t => {
  await t.test('legacy mode rejects folded duplicates', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json, application/json' },
      payload: '{}'
    })
    t.assert.strictEqual(res.statusCode, 415)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE')
  })

  await t.test('normalized mode degrades when duplicates differ in parameters', async t => {
    t.plan(2)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json, Application/JSON; charset="utf-8", application/json; charset="utf-8"' },
      payload: JSON.stringify({ hello: 'world' })
    })
    t.assert.strictEqual(res.statusCode, 415)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE')
  })

  await t.test('normalized mode folds byte-identical duplicates', async t => {
    t.plan(2)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json, application/json' },
      payload: JSON.stringify({ hello: 'world' })
    })
    t.assert.strictEqual(res.statusCode, 200)
    t.assert.deepStrictEqual(res.json(), { hello: 'world' })
  })

  await t.test('normalized mode degrades explicitly on conflicting duplicates', async t => {
    t.plan(2)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json, text/plain' },
      payload: '{}'
    })
    t.assert.strictEqual(res.statusCode, 415)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE')
  })

  await t.test('normalized mode does not split on commas inside quoted-string parameters', async t => {
    t.plan(2)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.addContentTypeParser('application/x-quoted', { parseAs: 'string' }, (req, body, done) => done(null, body))
    fastify.post('/', (req, reply) => reply.send({ body: req.body }))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/x-quoted; note="a,b"' },
      payload: 'hi'
    })
    t.assert.strictEqual(res.statusCode, 200)
    t.assert.deepStrictEqual(res.json(), { body: 'hi' })
  })

  await t.test('a hook reading request.mediaType cannot change parser selection', async t => {
    t.plan(3)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.addHook('preValidation', (req, reply, done) => {
      // Reading the media type eagerly must not fork the normalization
      // result the parser selection will use.
      t.assert.strictEqual(req.mediaType, 'application/json')
      done()
    })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json, application/json' },
      payload: JSON.stringify({ hello: 'world' })
    })
    t.assert.strictEqual(res.statusCode, 200)
    t.assert.deepStrictEqual(res.json(), { hello: 'world' })
  })
})

test('empty body allowance is an explicit route decision', async t => {
  await t.test('default behavior: empty JSON body is rejected', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json' },
      payload: ''
    })
    t.assert.strictEqual(res.statusCode, 400)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_EMPTY_JSON_BODY')
  })

  for (const contentTypeParserMode of ['legacy', 'normalized']) {
    await t.test(`allowEmptyBody: true lets the route accept an empty payload (mode: ${contentTypeParserMode})`, async t => {
      t.plan(4)
      const fastify = Fastify({ contentTypeParserMode })
      fastify.post('/', { allowEmptyBody: true }, (req, reply) => {
        reply.send({ body: req.body === undefined ? 'undefined' : req.body })
      })

      const empty = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/json' },
        payload: ''
      })
      t.assert.strictEqual(empty.statusCode, 200)
      t.assert.deepStrictEqual(empty.json(), { body: 'undefined' })

      const nonEmpty = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ hello: 'world' })
      })
      t.assert.strictEqual(nonEmpty.statusCode, 200)
      t.assert.deepStrictEqual(nonEmpty.json(), { body: { hello: 'world' } })
    })
  }

  await t.test('allowEmptyBody: false keeps the default rejection', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.post('/', { allowEmptyBody: false }, (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json' },
      payload: ''
    })
    t.assert.strictEqual(res.statusCode, 400)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_EMPTY_JSON_BODY')
  })

  await t.test('allowEmptyBody must be a boolean', t => {
    t.plan(1)
    const fastify = Fastify()
    try {
      fastify.post('/', { allowEmptyBody: 'yes' }, (req, reply) => reply.send(req.body))
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_ROUTE_ALLOW_EMPTY_BODY_OPTION_NOT_BOOL')
    }
  })
})

test('stable error categories', async t => {
  await t.test('unknown media type is a stable 415 in both modes', async t => {
    t.plan(4)
    for (const contentTypeParserMode of ['legacy', 'normalized']) {
      const fastify = Fastify({ contentTypeParserMode })
      fastify.post('/', (req, reply) => reply.send(req.body))

      const res = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/x-unknown' },
        payload: 'body'
      })
      t.assert.strictEqual(res.statusCode, 415, contentTypeParserMode)
      t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE', contentTypeParserMode)
    }
  })

  await t.test('parser failure without statusCode: legacy keeps the generic 500', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.addContentTypeParser('application/x-boom', (req, payload, done) => {
      done(new Error('kaboom'))
    })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/x-boom' },
      payload: 'body'
    })
    t.assert.strictEqual(res.statusCode, 500)
    t.assert.strictEqual(res.json().message, 'kaboom')
  })

  await t.test('parser failure without statusCode: normalized reports a stable category', async t => {
    t.plan(3)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.addContentTypeParser('application/x-boom', (req, payload, done) => {
      done(new Error('kaboom'))
    })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/x-boom' },
      payload: 'body'
    })
    t.assert.strictEqual(res.statusCode, 400)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_PARSER_FAILED')
    t.assert.strictEqual(res.json().message, "The content type parser failed to parse the request body: 'kaboom'")
  })

  await t.test('synchronous parser throw: normalized reports a stable category', async t => {
    t.plan(2)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      throw new Error('parser boom')
    })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json' },
      payload: '{}'
    })
    t.assert.strictEqual(res.statusCode, 400)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_PARSER_FAILED')
  })

  await t.test('parser failure with its own statusCode is preserved in both modes', async t => {
    t.plan(4)
    for (const contentTypeParserMode of ['legacy', 'normalized']) {
      const fastify = Fastify({ contentTypeParserMode })
      fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
        const err = new Error('too big')
        err.statusCode = 413
        done(err)
      })
      fastify.post('/', (req, reply) => reply.send(req.body))

      const res = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      })
      t.assert.strictEqual(res.statusCode, 413, contentTypeParserMode)
      t.assert.strictEqual(res.json().message, 'too big', contentTypeParserMode)
    }
  })

  await t.test('built-in parser errors keep their category in normalized mode', async t => {
    t.plan(4)
    const fastify = Fastify({ contentTypeParserMode: 'normalized' })
    fastify.post('/', (req, reply) => reply.send(req.body))

    const invalidJson = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json' },
      payload: '{invalid'
    })
    t.assert.strictEqual(invalidJson.statusCode, 400)
    t.assert.strictEqual(invalidJson.json().code, 'FST_ERR_CTP_INVALID_JSON_BODY')

    const tooLarge = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 2) },
      payload: `{${' '.repeat(1024 * 1024)}}`
    })
    t.assert.strictEqual(tooLarge.statusCode, 413)
    t.assert.strictEqual(tooLarge.json().code, 'FST_ERR_CTP_BODY_TOO_LARGE')
  })
})

test('legacy media type aliases', async t => {
  await t.test('alias routes requests to the canonical parser', async t => {
    t.plan(4)
    const fastify = Fastify()
    fastify.addContentTypeAlias('text/json', 'application/json')
    fastify.post('/', (req, reply) => reply.send(req.body))

    t.assert.strictEqual(fastify.hasContentTypeParser('text/json'), true)

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'text/json' },
      payload: JSON.stringify({ hello: 'world' })
    })
    t.assert.strictEqual(res.statusCode, 200)
    t.assert.deepStrictEqual(res.json(), { hello: 'world' })

    const withParams = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'text/json; charset=utf-8' },
      payload: JSON.stringify({ hello: 'world' })
    })
    t.assert.strictEqual(withParams.statusCode, 200)
  })

  await t.test('alias to an unregistered canonical fails fast at registration', t => {
    t.plan(1)
    const fastify = Fastify()
    try {
      fastify.addContentTypeAlias('text/json', 'application/x-missing')
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_CTP_ALIAS_UNKNOWN')
    }
  })

  await t.test('alias values must be valid media types', t => {
    t.plan(2)
    const fastify = Fastify()
    try {
      fastify.addContentTypeAlias('not a media type', 'application/json')
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_CTP_INVALID_TYPE')
    }
    try {
      fastify.addContentTypeAlias('text/json', 42)
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_CTP_INVALID_TYPE')
    }
  })

  await t.test('aliases cannot be registered once the instance has started', async t => {
    t.plan(1)
    const fastify = Fastify()
    await fastify.listen({ port: 0 })
    t.after(() => fastify.close())
    try {
      fastify.addContentTypeAlias('text/json', 'application/json')
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_CTP_INSTANCE_ALREADY_STARTED')
    }
  })

  await t.test('removeAllContentTypeParsers clears aliases', t => {
    t.plan(1)
    const fastify = Fastify()
    fastify.addContentTypeAlias('text/json', 'application/json')
    fastify.removeAllContentTypeParsers()
    t.assert.strictEqual(fastify.hasContentTypeParser('text/json'), false)
  })

  await t.test('alias whose canonical parser was removed degrades to 415', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.addContentTypeParser('application/x-canonical', { parseAs: 'string' }, (req, body, done) => done(null, body))
    fastify.addContentTypeAlias('application/x-legacy', 'application/x-canonical')
    fastify.removeContentTypeParser('application/x-canonical')
    fastify.post('/', (req, reply) => reply.send(req.body))

    const res = await fastify.inject({
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/x-legacy' },
      payload: 'body'
    })
    t.assert.strictEqual(res.statusCode, 415)
    t.assert.strictEqual(res.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE')
  })
})

test('content type parser mode switching and rollback', async t => {
  await t.test('default mode is legacy', t => {
    t.plan(1)
    const fastify = Fastify()
    t.assert.strictEqual(fastify.initialConfig.contentTypeParserMode, 'legacy')
  })

  await t.test('invalid mode option is rejected', t => {
    t.plan(1)
    try {
      Fastify({ contentTypeParserMode: 'bogus' })
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_INIT_OPTS_INVALID')
    }
  })

  await t.test('setContentTypeParserMode validates its input', t => {
    t.plan(1)
    const fastify = Fastify()
    try {
      fastify.setContentTypeParserMode('bogus')
      t.assert.fail('must throw')
    } catch (err) {
      t.assert.strictEqual(err.code, 'FST_ERR_CTP_INVALID_MODE')
    }
  })

  await t.test('mode can be switched and rolled back at runtime without restart', async t => {
    t.plan(4)
    const fastify = Fastify()
    fastify.post('/', (req, reply) => reply.send(req.body))

    await fastify.listen({ port: 0 })
    t.after(() => fastify.close())
    const url = `http://localhost:${fastify.server.address().port}`

    const request = () => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json, application/json' },
      body: '{}'
    })

    // legacy: folded duplicates are rejected
    t.assert.strictEqual((await request()).status, 415)

    // switch to the normalized path without restarting
    fastify.setContentTypeParserMode('normalized')
    t.assert.strictEqual((await request()).status, 200)

    // roll back without restarting: the legacy behavior is used again
    fastify.setContentTypeParserMode('legacy')
    t.assert.strictEqual((await request()).status, 415)

    // and forth again: old and new clients can coexist during the window
    fastify.setContentTypeParserMode('normalized')
    t.assert.strictEqual((await request()).status, 200)
  })

  await t.test('mode switch applies to encapsulated contexts too', async t => {
    t.plan(2)
    const fastify = Fastify()
    fastify.register((instance, opts, done) => {
      instance.post('/plugin', (req, reply) => reply.send(req.body))
      done()
    })

    await fastify.ready()

    fastify.setContentTypeParserMode('normalized')
    const res = await fastify.inject({
      method: 'POST',
      url: '/plugin',
      headers: { 'content-type': 'application/json, application/json' },
      payload: '{}'
    })
    t.assert.strictEqual(res.statusCode, 200)

    fastify.setContentTypeParserMode('legacy')
    const rolledBack = await fastify.inject({
      method: 'POST',
      url: '/plugin',
      headers: { 'content-type': 'application/json, application/json' },
      payload: '{}'
    })
    t.assert.strictEqual(rolledBack.statusCode, 415)
  })
})

test('default parsers stay compatible in both modes', async t => {
  for (const contentTypeParserMode of ['legacy', 'normalized']) {
    await t.test(`mode: ${contentTypeParserMode}`, async t => {
      t.plan(6)
      const fastify = Fastify({ contentTypeParserMode })

      fastify.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body)))
      })
      fastify.addContentTypeParser('application/x-stream', (req, stream, done) => {
        let data = ''
        stream.on('data', chunk => { data += chunk })
        stream.on('end', () => done(null, data))
      })
      fastify.post('/', (req, reply) => reply.send(req.body))

      const json = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ hello: 'world' })
      })
      t.assert.strictEqual(json.statusCode, 200)
      t.assert.deepStrictEqual(json.json(), { hello: 'world' })

      const form = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'hello=world'
      })
      t.assert.strictEqual(form.statusCode, 200)
      t.assert.deepStrictEqual(form.json(), { hello: 'world' })

      const stream = await fastify.inject({
        method: 'POST',
        url: '/',
        headers: { 'content-type': 'application/x-stream' },
        payload: 'stream-body'
      })
      t.assert.strictEqual(stream.statusCode, 200)
      t.assert.strictEqual(stream.body, 'stream-body')
    })
  }
})
