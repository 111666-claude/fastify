'use strict'

const { test, before } = require('node:test')
const dns = require('node:dns').promises
const dnsCb = require('node:dns')
const http = require('node:http')
const { networkInterfaces } = require('node:os')
const proxyquire = require('proxyquire')
const Fastify = require('../fastify')
const helper = require('./helper')

const isIPv6Missing = !Object.values(networkInterfaces()).flat().some(({ family }) => family === 'IPv6')

const localhostAddresses = [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 }
]

// A Fastify constructor whose dns.lookup always resolves localhost to both
// 127.0.0.1 and ::1, regardless of the host machine configuration, so the
// multiple bindings code path is exercised everywhere.
function doubleLocalhostFastify () {
  return proxyquire('..', {
    './lib/server.js': proxyquire('../lib/server.js', {
      'node:dns': {
        lookup (host, options, callback) {
          if (host === 'localhost') {
            callback = typeof options === 'function' ? options : callback
            if (typeof options === 'object' && options.all) {
              callback(null, localhostAddresses)
            } else {
              callback(null, localhostAddresses[0].address, localhostAddresses[0].family)
            }
            return
          }
          dnsCb.lookup(host, options, callback)
        }
      }
    })
  })
}

function localhostUrl ({ address, family }, port) {
  return family === 'IPv6' || family === 6 ? `http://[${address}]:${port}/` : `http://${address}:${port}/`
}

function listen (server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
}

let localhostForURL

function getUrl (fastify, lookup) {
  const { port } = fastify.server.address()
  if (lookup.family === 6) {
    return `http://[${lookup.address}]:${port}/`
  } else {
    return `http://${lookup.address}:${port}/`
  }
}

before(async function () {
  [, localhostForURL] = await helper.getLoopbackHost()
})

test('listen twice on the same port without callback rejects', (t, done) => {
  t.plan(1)
  const fastify = Fastify()
  t.after(() => fastify.close())

  fastify.listen({ port: 0 })
    .then(() => {
      const server2 = Fastify()
      t.after(() => server2.close())
      server2.listen({ port: fastify.server.address().port })
        .catch(err => {
          t.assert.ok(err)
          done()
        })
    })
    .catch(err => {
      t.assert.ifError(err)
    })
})

test('listen twice on the same port without callback rejects with (address)', (t, done) => {
  t.plan(2)
  const fastify = Fastify()
  t.after(() => fastify.close())
  fastify.listen({ port: 0 })
    .then(address => {
      const server2 = Fastify()
      t.after(() => server2.close())
      t.assert.strictEqual(address, `http://${localhostForURL}:${fastify.server.address().port}`)

      server2.listen({ port: fastify.server.address().port })
        .catch(err => {
          t.assert.ok(err)
          done()
        })
    })
    .catch(err => {
      t.assert.ifError(err)
    })
})

test('listen on invalid port without callback rejects', t => {
  const fastify = Fastify()
  t.after(() => fastify.close())
  return fastify.listen({ port: -1 })
    .catch(err => {
      t.assert.ok(err)
      return true
    })
})

test('listen logs the port as info', async t => {
  t.plan(1)
  const fastify = Fastify()
  t.after(() => fastify.close())

  const msgs = []
  fastify.log.info = function (msg) {
    msgs.push(msg)
  }

  await fastify.listen({ port: 0 })
  t.assert.ok(/http:\/\//.test(msgs[0]))
})

test('listen on localhost binds IPv4 and IPv6 - promise interface', async t => {
  const localAddresses = await dns.lookup('localhost', { all: true })
  t.plan(3 * localAddresses.length)

  const app = Fastify()
  app.get('/', async () => 'hello localhost')
  t.after(() => app.close())
  await app.listen({ port: 0, host: 'localhost' })

  for (const lookup of localAddresses) {
    const result = await fetch(getUrl(app, lookup), {
      method: 'GET'
    })

    t.assert.ok(result.ok)
    t.assert.deepEqual(result.status, 200)
    t.assert.deepStrictEqual(await result.text(), 'hello localhost')
  }
})

test('listen on localhost binds to all interfaces (both IPv4 and IPv6 if present) - callback interface', async (t) => {
  const lookups = await new Promise((resolve, reject) => {
    dnsCb.lookup('localhost', { all: true }, (err, lookups) => {
      if (err) return reject(err)
      resolve(lookups)
    })
  })

  t.plan(3 * lookups.length)

  const app = Fastify()
  app.get('/', async () => 'hello localhost')
  t.after(() => app.close())

  await app.listen({ port: 0, host: 'localhost' })

  // Loop over each lookup and perform the assertions
  for (const lookup of lookups) {
    const result = await fetch(getUrl(app, lookup), {
      method: 'GET'
    })

    t.assert.ok(result.ok)
    t.assert.deepEqual(result.status, 200)
    t.assert.deepStrictEqual(await result.text(), 'hello localhost')
  }
})

test('addresses getter', async t => {
  let localAddresses = await dns.lookup('localhost', { all: true })

  t.plan(4)
  const app = Fastify()
  app.get('/', async () => 'hello localhost')
  t.after(() => app.close())

  t.assert.deepStrictEqual(app.addresses(), [], 'before ready')
  await app.ready()

  t.assert.deepStrictEqual(app.addresses(), [], 'after ready')
  await app.listen({ port: 0, host: 'localhost' })

  // fix citgm
  // dns lookup may have duplicated addresses (rhel8-s390x rhel8-ppc64le debian10-x64)

  localAddresses = [...new Set([...localAddresses.map(a => JSON.stringify({
    address: a.address,
    family: typeof a.family === 'number' ? 'IPv' + a.family : a.family
  }))])].sort()

  const appAddresses = app.addresses().map(a => JSON.stringify({
    address: a.address,
    family: typeof a.family === 'number' ? 'IPv' + a.family : a.family
  })).sort()

  t.assert.deepStrictEqual(appAddresses, localAddresses, 'after listen')

  await app.close()
  t.assert.deepStrictEqual(app.addresses(), [], 'after close')
})

test('failed secondary binding rolls back every open socket - promise interface', { skip: isIPv6Missing }, async t => {
  t.plan(3)
  const Fastify = doubleLocalhostFastify()
  const app = Fastify()
  t.after(() => app.close())

  // occupy ::1 so that the secondary binding fails
  const blocker = http.createServer()
  t.after(() => blocker.close())
  await listen(blocker, 0, '::1')
  const { port } = blocker.address()

  await app.listen({ port, host: 'localhost' }).then(
    () => t.assert.fail('listen should reject'),
    (err) => t.assert.strictEqual(err.code, 'EADDRINUSE')
  )

  // the primary socket was rolled back: the port is free on 127.0.0.1 again
  const probe = http.createServer()
  t.after(() => probe.close())
  await listen(probe, port, '127.0.0.1')
  t.assert.strictEqual(probe.address().port, port)
  t.assert.strictEqual(app.server.listening, false)
})

test('failed secondary binding rolls back every open socket - callback interface', { skip: isIPv6Missing }, (t, done) => {
  t.plan(3)
  const Fastify = doubleLocalhostFastify()
  const app = Fastify()
  t.after(() => app.close())

  const blocker = http.createServer()
  t.after(() => blocker.close())
  blocker.listen(0, '::1', () => {
    const { port } = blocker.address()
    app.listen({ port, host: 'localhost' }, (err) => {
      t.assert.strictEqual(err.code, 'EADDRINUSE')
      t.assert.strictEqual(app.server.listening, false)

      // the primary socket was rolled back: the port is free again
      const probe = http.createServer()
      t.after(() => probe.close())
      probe.listen(port, '127.0.0.1', () => {
        t.assert.ok(probe.listening)
        done()
      })
    })
  })
})

test('listen can be retried after a secondary binding failure', { skip: isIPv6Missing }, async t => {
  t.plan(4)
  const Fastify = doubleLocalhostFastify()
  const app = Fastify()
  t.after(() => app.close())
  app.get('/', async () => 'hello localhost')

  const blocker = http.createServer()
  await listen(blocker, 0, '::1')
  const { port } = blocker.address()

  await app.listen({ port, host: 'localhost' }).then(
    () => t.assert.fail('first listen should reject'),
    (err) => t.assert.strictEqual(err.code, 'EADDRINUSE')
  )

  // free the conflicting address and retry from the rolled back state
  await new Promise((resolve) => blocker.close(resolve))
  const address = await app.listen({ port, host: 'localhost' })
  t.assert.ok(address)

  for (const lookup of localhostAddresses) {
    const result = await fetch(localhostUrl(lookup, port))
    t.assert.strictEqual(await result.text(), 'hello localhost')
  }
})

test('close waits for in-flight requests on secondary bindings', { skip: isIPv6Missing }, async t => {
  t.plan(3)
  const Fastify = doubleLocalhostFastify()
  const app = Fastify()
  t.after(() => app.close())

  let requestReceived
  const received = new Promise((resolve) => { requestReceived = resolve })
  let requestFinished = false
  app.get('/slow', async (req, reply) => {
    requestReceived()
    await new Promise((resolve) => setTimeout(resolve, 500))
    requestFinished = true
    reply.header('connection', 'close')
    return 'done'
  })

  await app.listen({ port: 0, host: 'localhost' })
  const mainAddress = app.server.address().address
  const secondary = app.addresses().find((addr) => addr.address !== mainAddress)
  t.assert.ok(secondary, 'a secondary binding exists')

  const responsePromise = fetch(localhostUrl(secondary, secondary.port) + 'slow', {
    headers: { connection: 'close' }
  })
  // make sure the request is being processed before closing
  await received

  await app.close()
  t.assert.strictEqual(requestFinished, true, 'close resolved before the secondary server drained')
  t.assert.strictEqual(await responsePromise.then((res) => res.text()), 'done')
})
