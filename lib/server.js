'use strict'

const http = require('node:http')
const https = require('node:https')
const http2 = require('node:http2')
const dns = require('node:dns')
const os = require('node:os')

const { kState, kOptions, kServerBindings, kHttp2ServerSessions, kLogController } = require('./symbols')
const { FSTWRN003 } = require('./warnings')
const { onListenHookRunner } = require('./hooks')
const {
  FST_ERR_REOPENED_CLOSE_SERVER,
  FST_ERR_REOPENED_SERVER,
  FST_ERR_LISTEN_OPTIONS_INVALID,
  FST_ERR_FORCE_CLOSE_CONNECTIONS_IDLE_NOT_AVAILABLE
} = require('./errors')
const noopSet = require('./noop-set')

module.exports.createServer = createServer
module.exports.closeServerBindings = closeServerBindings

// Close handlers of the secondary servers, keyed by server instance.
// Closing a secondary server is idempotent: the first call performs the
// close, further calls return the same promise, so every waiter observes
// the fully drained state and no socket is closed twice.
const bindingCloseHandlers = new WeakMap()

function defaultResolveServerListeningText (address) {
  return `Server listening at ${address}`
}

function createServer (options, httpHandler) {
  const server = getServerInstance(options, httpHandler)

  // `this` is the Fastify object
  function listen (
    listenOptions = { port: 0, host: 'localhost' },
    cb = undefined
  ) {
    if (typeof cb === 'function') {
      if (cb.constructor.name === 'AsyncFunction') {
        FSTWRN003('listen method')
      }

      listenOptions.cb = cb
    }
    if (listenOptions.signal) {
      if (typeof listenOptions.signal.on !== 'function' && typeof listenOptions.signal.addEventListener !== 'function') {
        throw new FST_ERR_LISTEN_OPTIONS_INVALID('Invalid options.signal')
      }

      // copy the current signal state
      this[kState].aborted = listenOptions.signal.aborted

      if (this[kState].aborted) {
        return this.close()
      } else {
        const onAborted = () => {
          this[kState].aborted = true
          this.close()
        }
        listenOptions.signal.addEventListener('abort', onAborted, { once: true })
      }
    }

    // If we have a path specified, don't default host to 'localhost' so we don't end up listening
    // on both path and host
    // See https://github.com/fastify/fastify/issues/4007
    let host
    if (listenOptions.path == null) {
      host = listenOptions.host ?? 'localhost'
    } else {
      host = listenOptions.host
    }
    if (!Object.hasOwn(listenOptions, 'host') ||
      listenOptions.host == null) {
      listenOptions.host = host
    }
    if (host === 'localhost') {
      listenOptions.cb = (err, address) => {
        if (err) {
          // the server did not start
          cb(err, address)
          return
        }

        multipleBindings.call(this, server, httpHandler, options, listenOptions, (bindErr) => {
          if (bindErr) {
            // a secondary address could not be bound and every socket
            // opened by this attempt has been rolled back
            cb(bindErr)
            return
          }
          this[kState].listening = true
          cb(null, address)
          onListenHookRunner(this)
        })
      }
    } else {
      listenOptions.cb = (err, address) => {
        // the server did not start
        if (err) {
          cb(err, address)
          return
        }
        this[kState].listening = true
        cb(null, address)
        onListenHookRunner(this)
      }
    }

    // https://github.com/nodejs/node/issues/9390
    // If listening to 'localhost', listen to both 127.0.0.1 or ::1 if they are available.
    // If listening to 127.0.0.1, only listen to 127.0.0.1.
    // If listening to ::1, only listen to ::1.

    if (cb === undefined) {
      const listening = listenPromise.call(this, server, listenOptions)
      return listening.then(address => {
        const { promise, resolve, reject } = Promise.withResolvers()
        if (host === 'localhost') {
          multipleBindings.call(this, server, httpHandler, options, listenOptions, (bindErr) => {
            if (bindErr) {
              // a secondary address could not be bound and every socket
              // opened by this attempt has been rolled back
              reject(bindErr)
              return
            }
            this[kState].listening = true
            resolve(address)
            onListenHookRunner(this)
          })
        } else {
          resolve(address)
          onListenHookRunner(this)
        }
        return promise
      })
    }

    this.ready(listenCallback.call(this, server, listenOptions))
  }

  const serverHasCloseAllConnections = typeof server.closeAllConnections === 'function'
  const serverHasCloseIdleConnections = typeof server.closeIdleConnections === 'function'
  const serverHasCloseHttp2Sessions = typeof server.closeHttp2Sessions === 'function'

  let forceCloseConnections = options.forceCloseConnections
  if (forceCloseConnections === 'idle' && !serverHasCloseIdleConnections) {
    throw new FST_ERR_FORCE_CLOSE_CONNECTIONS_IDLE_NOT_AVAILABLE()
  } else if (typeof forceCloseConnections !== 'boolean') {
    /* istanbul ignore next: only one branch can be valid in a given Node.js version */
    forceCloseConnections = serverHasCloseIdleConnections ? 'idle' : false
  }

  const keepAliveConnections = !serverHasCloseAllConnections && forceCloseConnections === true ? new Set() : noopSet()

  return {
    server,
    listen,
    forceCloseConnections,
    serverHasCloseAllConnections,
    serverHasCloseHttp2Sessions,
    keepAliveConnections
  }
}

function multipleBindings (mainServer, httpHandler, serverOpts, listenOptions, onListen) {
  // The main server is started, we need to start the secondary servers.
  // Binding is a distinct phase: the instance is not ready until every
  // address is bound. If any binding fails, every socket opened by this
  // attempt is rolled back and the original error is reported, so the
  // instance goes back to a clean state and listen can be retried.
  this[kState].listening = false

  // let's check if we need to bind additional addresses
  dns.lookup(listenOptions.host, { all: true }, (dnsErr, addresses) => {
    if (dnsErr || this[kState].aborted) {
      // not blocking the main server listening
      // this.log.warn('dns.lookup error:', dnsErr)
      onListen(null)
      return
    }

    const isMainServerListening = mainServer.listening && serverOpts.serverFactory

    if (isMainServerListening) {
      // no extra bindings are necessary
      onListen(null)
      return
    }

    const primaryAddress = mainServer.address()
    const secondaryAddresses = []
    // dns.lookup may return duplicated addresses
    // (rhel8-s390x rhel8-ppc64le debian10-x64)
    const seenAddresses = new Set([primaryAddress.address])
    for (const adr of addresses) {
      if (!seenAddresses.has(adr.address)) {
        seenAddresses.add(adr.address)
        secondaryAddresses.push(adr)
      }
    }

    // no extra bindings are necessary
    if (secondaryAddresses.length === 0) {
      onListen(null)
      return
    }

    // in test files we are using unref so we need to propagate the unref event
    // to the secondary servers. It is valid only when the user is
    // listening on localhost
    const originUnref = mainServer.unref
    mainServer.unref = function () {
      originUnref.call(mainServer)
      mainServer.emit('unref')
    }

    let settled = 0
    let bindError = null
    const boundServers = []

    const rollback = () => {
      // Close every socket this listen attempt opened, then report the
      // original error. Rollback errors are swallowed on purpose: the
      // bind error is the one the user needs to see.
      this[kServerBindings] = this[kServerBindings].filter(server => !boundServers.includes(server))

      const closers = boundServers.map(server => bindingCloseHandlers.get(server)())
      closers.push(new Promise((resolve) => {
        mainServer.close(() => resolve())
      }))
      Promise.all(closers).then(() => { onListen(bindError) })
    }

    for (const adr of secondaryAddresses) {
      const secondaryServer = getServerInstance(serverOpts, httpHandler)
      const closeSecondary = createBindingCloseHandler(secondaryServer, serverOpts)
      bindingCloseHandlers.set(secondaryServer, closeSecondary)

      secondaryServer.on('upgrade', mainServer.emit.bind(mainServer, 'upgrade'))
      mainServer.on('unref', closeSecondary)
      mainServer.on('close', closeSecondary)
      mainServer.on('error', closeSecondary)

      const secondaryOpts = Object.assign({}, listenOptions, {
        host: adr.address,
        port: primaryAddress.port
      })

      bindSecondaryServer.call(this, secondaryServer, secondaryOpts, (err) => {
        settled++

        if (err) {
          // keep the first failure: it is the error to report
          bindError = bindError || err
          closeSecondary()
        } else if (this[kState].aborted || this[kState].closing) {
          /* c8 ignore next 4 - cannot deterministically abort while a secondary binds */
          // The instance was closed while this socket was binding.
          // Do not register it, close it right away so the cancel does
          // not leave a half-bound server behind.
          closeSecondary()
        } else {
          boundServers.push(secondaryServer)
          this[kServerBindings].push(secondaryServer)
        }

        if (settled === secondaryAddresses.length) {
          if (bindError) {
            rollback()
          } else {
            onListen(null)
          }
        }
      })
    }
  })
}

function bindSecondaryServer (server, listenOptions, cb) {
  const wrap = (err) => {
    server.removeListener('error', wrap)
    server.removeListener('listening', wrap)
    if (err) {
      cb(err)
      return
    }
    logServerAddress.call(
      this,
      server,
      listenOptions.listenTextResolver || defaultResolveServerListeningText
    )
    cb(null)
  }

  server.once('error', wrap)
  server.once('listening', wrap)
  server.listen(listenOptions)
}

function createBindingCloseHandler (server, serverOpts) {
  let closePromise = null
  return function closeBinding () {
    if (closePromise) {
      return closePromise
    }

    closePromise = new Promise((resolve) => {
      // No new TCP connections are accepted.
      // We swallow any error from the secondary server: it may already
      // be closed, and the waiters only care about the drained state.
      server.close(() => resolve())
      if (typeof server.closeAllConnections === 'function' && serverOpts.forceCloseConnections === true) {
        server.closeAllConnections()
      }
      if (typeof server.closeHttp2Sessions === 'function') {
        server.closeHttp2Sessions()
      }
    })

    return closePromise
  }
}

function closeServerBindings (fastify) {
  const bindings = fastify[kServerBindings]
  if (bindings.length === 0) {
    return Promise.resolve()
  }

  return Promise.all(bindings.map((server) => {
    const closeBinding = bindingCloseHandlers.get(server)
    /* c8 ignore next - bindings are always registered with a close handler */
    return closeBinding ? closeBinding() : Promise.resolve()
  }))
}

function listenCallback (server, listenOptions) {
  const wrap = (err) => {
    server.removeListener('error', wrap)
    server.removeListener('listening', wrap)
    if (!err) {
      const address = logServerAddress.call(
        this,
        server,
        listenOptions.listenTextResolver || defaultResolveServerListeningText
      )
      listenOptions.cb(null, address)
    } else {
      this[kState].listening = false
      listenOptions.cb(err, null)
    }
  }

  return (err) => {
    if (err != null) return listenOptions.cb(err)

    if (this[kState].listening && this[kState].closing) {
      return listenOptions.cb(new FST_ERR_REOPENED_CLOSE_SERVER(), null)
    }
    if (this[kState].listening) {
      return listenOptions.cb(new FST_ERR_REOPENED_SERVER(), null)
    }

    server.once('error', wrap)
    if (!this[kState].closing) {
      server.once('listening', wrap)
      server.listen(listenOptions)
      this[kState].listening = true
    }
  }
}

function listenPromise (server, listenOptions) {
  if (this[kState].listening && this[kState].closing) {
    return Promise.reject(new FST_ERR_REOPENED_CLOSE_SERVER())
  }
  if (this[kState].listening) {
    return Promise.reject(new FST_ERR_REOPENED_SERVER())
  }

  return this.ready().then(() => {
    // skip listen when aborted during ready
    if (this[kState].aborted) return

    const { promise, resolve, reject } = Promise.withResolvers()

    const errEventHandler = (err) => {
      cleanup()
      this[kState].listening = false
      reject(err)
    }
    const listeningEventHandler = () => {
      cleanup()
      this[kState].listening = true
      resolve(logServerAddress.call(
        this,
        server,
        listenOptions.listenTextResolver || defaultResolveServerListeningText
      ))
    }
    function cleanup () {
      server.removeListener('error', errEventHandler)
      server.removeListener('listening', listeningEventHandler)
    }
    server.once('error', errEventHandler)
    server.once('listening', listeningEventHandler)

    server.listen(listenOptions)

    return promise
  })
}

function getServerInstance (options, httpHandler) {
  if (options.serverFactory) {
    // User provided server instance
    return options.serverFactory(httpHandler, options)
  }

  // We have accepted true as a valid way to init https but node requires an options obj
  const httpsOptions = options.https === true ? {} : options.https

  if (options.http2) {
    const server = typeof httpsOptions === 'object' ? http2.createSecureServer(httpsOptions, httpHandler) : http2.createServer(options.http, httpHandler)
    server.on('session', (session) => session.setTimeout(options.http2SessionTimeout, () => {
      session.close()
    }))

    // This is only needed for Node.js versions < 24.0.0 since Node.js added native
    // closeAllSessions() on server.close() support for HTTP/2 servers in v24.0.0
    if (options.forceCloseConnections === true) {
      server.closeHttp2Sessions = createCloseHttp2SessionsByHttp2Server(server)
    }

    server.setTimeout(options.connectionTimeout)

    return server
  }

  // HTTP1 server instance
  const server = httpsOptions
    ? https.createServer(httpsOptions, httpHandler)
    : http.createServer(options.http, httpHandler)
  server.keepAliveTimeout = options.keepAliveTimeout
  server.requestTimeout = options.requestTimeout
  server.setTimeout(options.connectionTimeout)
  // We treat zero as null(node default) so we do not pass zero to the server instance
  if (options.maxRequestsPerSocket > 0) {
    server.maxRequestsPerSocket = options.maxRequestsPerSocket
  }

  return server
}

/**
 * Inspects the provided `server.address` object and returns a
 * normalized list of IP address strings. Normalization in this
 * case refers to mapping wildcard `0.0.0.0` to the list of IP
 * addresses the wildcard refers to.
 *
 * @see https://nodejs.org/docs/latest/api/net.html#serveraddress
 *
 * @param {object} A server address object as described in the
 * linked docs.
 *
 * @returns {string[]}
 */
function getAddresses (address) {
  if (address.address === '0.0.0.0') {
    let interfaces
    try {
      interfaces = os.networkInterfaces()
    } catch {
      // The interface list cannot be enumerated on this platform. This happens
      // on Android, where getifaddrs() fails with EACCES, and in sandboxes
      // that forbid reading it. Fall back to the address we bound to instead
      // of letting the exception escape the 'listening' event handler, where it
      // would take the whole process down.
      return [address.address]
    }
    return Object.values(interfaces).flatMap((iface) => {
      return iface.filter((iface) => iface.family === 'IPv4')
    }).sort((iface) => {
      /* c8 ignore next 2 */
      // Order the interfaces so that internal ones come first
      return iface.internal ? -1 : 1
    }).map((iface) => { return iface.address })
  }
  return [address.address]
}

function logServerAddress (server, listenTextResolver) {
  let addresses
  const isUnixSocket = typeof server.address() === 'string'
  if (!isUnixSocket) {
    if (server.address().address.indexOf(':') === -1) {
      // IPv4
      addresses = getAddresses(server.address()).map((address) => address + ':' + server.address().port)
    } else {
      // IPv6
      addresses = ['[' + server.address().address + ']:' + server.address().port]
    }

    addresses = addresses.map((address) => ('http' + (this[kOptions].https ? 's' : '') + '://') + address)
  } else {
    addresses = [server.address()]
  }

  for (const address of addresses) {
    this[kLogController].serverListening(this.log, this, address, listenTextResolver)
  }
  return addresses[0]
}

/**
 * @param {http2.Http2Server} http2Server
 * @returns {() => void}
 */
function createCloseHttp2SessionsByHttp2Server (http2Server) {
  /**
   * @type {Set<http2.Http2Session>}
   */
  http2Server[kHttp2ServerSessions] = new Set()

  http2Server.on('session', function (session) {
    session.once('connect', function () {
      http2Server[kHttp2ServerSessions].add(session)
    })

    session.once('close', function () {
      http2Server[kHttp2ServerSessions].delete(session)
    })

    session.once('frameError', function (type, code, streamId) {
      if (streamId === 0) {
        // The stream ID is 0, which means that the error is related to the session itself.
        // If the event is not associated with a stream, the Http2Session will be shut down immediately
        http2Server[kHttp2ServerSessions].delete(session)
      }
    })

    session.once('goaway', function () {
      // The Http2Session instance will be shut down automatically when the 'goaway' event is emitted.
      http2Server[kHttp2ServerSessions].delete(session)
    })
  })

  return function closeHttp2Sessions () {
    if (http2Server[kHttp2ServerSessions].size === 0) {
      return
    }

    for (const session of http2Server[kHttp2ServerSessions]) {
      session.close()
    }
  }
}
