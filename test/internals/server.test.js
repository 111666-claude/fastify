'use strict'

const { test } = require('node:test')
const proxyquire = require('proxyquire')
const { networkInterfaces } = require('node:os')

const Fastify = require('../../fastify')
const { createServer } = require('../../lib/server')

const isIPv6Missing = !Object.values(networkInterfaces()).flat().some(({ family }) => family === 'IPv6')

const handler = (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ data: 'Hello World!' }))
}

test('start listening', async t => {
  t.plan(1)
  const { server, listen } = createServer({}, handler)
  t.after(() => server.close())
  await listen.call(Fastify(), { port: 0, host: 'localhost' })
  t.assert.ok(server.listening, 'the server is listening')
})

test('DNS errors does not stop the main server on localhost - promise interface', async t => {
  t.plan(1)
  const { createServer } = proxyquire('../../lib/server', {
    'node:dns': {
      lookup: (hostname, options, cb) => {
        cb(new Error('DNS error'))
      }
    }
  })
  const { server, listen } = createServer({}, handler)
  t.after(() => server.close())
  await listen.call(Fastify(), { port: 0, host: 'localhost' })
  t.assert.ok(server.listening, 'the DNS error did not stop the server listening')
})

test('DNS errors does not stop the main server on localhost - callback interface', (t, done) => {
  t.plan(2)
  const { createServer } = proxyquire('../../lib/server', {
    'node:dns': {
      lookup: (hostname, options, cb) => {
        cb(new Error('DNS error'))
      }
    }
  })
  const { server, listen } = createServer({}, handler)
  listen.call(Fastify(), { port: 0, host: 'localhost' }, (err) => {
    t.assert.ifError(err)
    server.close()
    t.assert.ok(true, 'server started')
    done()
  })
})

test('DNS returns empty binding', (t, done) => {
  t.plan(2)
  const { createServer } = proxyquire('../../lib/server', {
    'node:dns': {
      lookup: (hostname, options, cb) => {
        cb(null, [])
      }
    }
  })
  const { server, listen } = createServer({}, handler)
  listen.call(Fastify(), { port: 0, host: 'localhost' }, (err) => {
    t.assert.ifError(err)
    server.close()
    t.assert.ok(true, 'server started')
    done()
  })
})

test('DNS returns more than two binding', { skip: isIPv6Missing }, (t, done) => {
  t.plan(2)
  const { createServer } = proxyquire('../../lib/server', {
    'node:dns': {
      lookup: (hostname, options, cb) => {
        cb(null, [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
          // dns.lookup may return duplicated addresses, they must be
          // bound only once
          { address: '::1', family: 6 }
        ])
      }
    }
  })
  const { server, listen } = createServer({}, handler)
  listen.call(Fastify(), { port: 0, host: 'localhost' }, (err) => {
    t.assert.ifError(err)
    server.close()
    t.assert.ok(true, 'server started')
    done()
  })
})
