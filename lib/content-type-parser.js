'use strict'

const { AsyncResource } = require('node:async_hooks')
const { FifoMap: Fifo } = require('toad-cache')
const { parse: secureJsonParse } = require('secure-json-parse')
const ContentType = require('./content-type')
const {
  kDefaultJsonParse,
  kContentTypeParser,
  kBodyLimit,
  kRequestPayloadStream,
  kState,
  kTestInternals,
  kReplyIsError,
  kRouteContext,
  kContentTypeParserMode
} = require('./symbols')

const {
  FST_ERR_CTP_INVALID_TYPE,
  FST_ERR_CTP_EMPTY_TYPE,
  FST_ERR_CTP_ALREADY_PRESENT,
  FST_ERR_CTP_INVALID_HANDLER,
  FST_ERR_CTP_INVALID_PARSE_TYPE,
  FST_ERR_CTP_BODY_TOO_LARGE,
  FST_ERR_CTP_INVALID_MEDIA_TYPE,
  FST_ERR_CTP_INVALID_CONTENT_LENGTH,
  FST_ERR_CTP_EMPTY_JSON_BODY,
  FST_ERR_CTP_INSTANCE_ALREADY_STARTED,
  FST_ERR_CTP_INVALID_JSON_BODY,
  FST_ERR_CTP_PARSER_FAILED,
  FST_ERR_CTP_ALIAS_UNKNOWN,
  FST_ERR_CTP_INVALID_MODE
} = require('./errors')
const { FSTSEC001 } = require('./warnings')

function ContentTypeParser (bodyLimit, onProtoPoisoning, onConstructorPoisoning) {
  this[kDefaultJsonParse] = getDefaultJsonParser(onProtoPoisoning, onConstructorPoisoning)
  // using a map instead of a plain object to avoid prototype hijack attacks
  this.customParsers = new Map()
  this.customParsers.set('application/json', new Parser(true, false, bodyLimit, this[kDefaultJsonParse]))
  this.customParsers.set('text/plain', new Parser(true, false, bodyLimit, defaultPlainTextParser))
  this.parserList = ['application/json', 'text/plain']
  this.parserRegExpList = []
  // Legacy media type aliases registered during a migration window. Maps a
  // normalized legacy media type to the normalized canonical media type whose
  // parser should handle it.
  this.aliases = new Map()
  // Shared, mutable parser mode box. Copied by reference into encapsulated
  // contexts so the mode can be switched — and rolled back — at runtime
  // without restarting the instance. Read on every request.
  this[kContentTypeParserMode] = { current: 'legacy' }
  this.cache = new Fifo(100)
}

ContentTypeParser.prototype.add = function (contentType, opts, parserFn) {
  const contentTypeIsString = typeof contentType === 'string'

  if (contentTypeIsString) {
    contentType = contentType.trim().toLowerCase()
    if (contentType.length === 0) throw new FST_ERR_CTP_EMPTY_TYPE()
  } else if (!(contentType instanceof RegExp)) {
    throw new FST_ERR_CTP_INVALID_TYPE()
  }

  if (typeof parserFn !== 'function') {
    throw new FST_ERR_CTP_INVALID_HANDLER()
  }

  if (this.existingParser(contentType)) {
    throw new FST_ERR_CTP_ALREADY_PRESENT(contentType)
  }

  if (opts.parseAs !== undefined) {
    if (opts.parseAs !== 'string' && opts.parseAs !== 'buffer') {
      throw new FST_ERR_CTP_INVALID_PARSE_TYPE(opts.parseAs)
    }
  }

  const parser = new Parser(
    opts.parseAs === 'string',
    opts.parseAs === 'buffer',
    opts.bodyLimit,
    parserFn
  )

  if (contentType === '*') {
    this.customParsers.set('', parser)
  } else {
    if (contentTypeIsString) {
      const ct = new ContentType(contentType)
      if (ct.isValid === false) {
        throw new FST_ERR_CTP_INVALID_TYPE()
      }
      const normalizedContentType = ct.toString()
      this.parserList.unshift(normalizedContentType)
      this.customParsers.set(normalizedContentType, parser)
    } else {
      validateRegExp(contentType)
      this.parserRegExpList.unshift(contentType)
      this.customParsers.set(contentType.toString(), parser)
    }
  }
}

ContentTypeParser.prototype.addAlias = function (alias, canonical) {
  if (typeof alias !== 'string' || typeof canonical !== 'string') {
    throw new FST_ERR_CTP_INVALID_TYPE()
  }

  const aliasCt = new ContentType(alias.trim().toLowerCase())
  const canonicalCt = new ContentType(canonical.trim().toLowerCase())
  if (aliasCt.isValid === false || canonicalCt.isValid === false) {
    throw new FST_ERR_CTP_INVALID_TYPE()
  }

  const normalizedCanonical = canonicalCt.toString()
  // Fail fast at registration time when the alias cannot be safely
  // resolved: the canonical parser must already be registered under the
  // exact (or bare media type) key the request-time lookup will use.
  if (this.customParsers.has(normalizedCanonical)) {
    this.aliases.set(aliasCt.toString(), normalizedCanonical)
  } else if (this.customParsers.has(canonicalCt.mediaType)) {
    this.aliases.set(aliasCt.toString(), canonicalCt.mediaType)
  } else {
    throw new FST_ERR_CTP_ALIAS_UNKNOWN(alias, canonical)
  }
}

ContentTypeParser.prototype.getMode = function () {
  return this[kContentTypeParserMode].current
}

ContentTypeParser.prototype.setMode = function (mode) {
  if (mode !== 'legacy' && mode !== 'normalized') {
    throw new FST_ERR_CTP_INVALID_MODE(mode)
  }
  this[kContentTypeParserMode].current = mode
}

ContentTypeParser.prototype.hasParser = function (contentType) {
  if (typeof contentType === 'string') {
    contentType = new ContentType(contentType).toString()
  } else {
    if (!(contentType instanceof RegExp)) throw new FST_ERR_CTP_INVALID_TYPE()
    contentType = contentType.toString()
  }

  return this.customParsers.has(contentType) || this.aliases.has(contentType)
}

ContentTypeParser.prototype.existingParser = function (contentType) {
  if (typeof contentType === 'string') {
    const ct = new ContentType(contentType).toString()
    if (contentType === 'application/json' && this.customParsers.has(contentType)) {
      return this.customParsers.get(ct).fn !== this[kDefaultJsonParse]
    }
    if (contentType === 'text/plain' && this.customParsers.has(contentType)) {
      return this.customParsers.get(ct).fn !== defaultPlainTextParser
    }
  }

  return this.hasParser(contentType)
}

ContentTypeParser.prototype.getParser = function (contentType) {
  if (typeof contentType === 'string') {
    const cached = this.cache.get(contentType)
    if (cached !== undefined) return cached
    contentType = new ContentType(contentType)
  }
  const ct = contentType.toString()

  let parser = this.cache.get(ct)
  if (parser !== undefined) return parser
  parser = this.customParsers.get(ct)
  if (parser !== undefined) {
    this.cache.set(ct, parser)
    return parser
  }

  // Legacy media type aliases registered during a migration window resolve
  // to the parser of their canonical media type. If the canonical parser was
  // removed after the alias was registered, fall through to the regular
  // lookup chain instead of guessing.
  const aliasTarget = this.aliases.get(ct)
  if (aliasTarget !== undefined) {
    parser = this.customParsers.get(aliasTarget)
    if (parser !== undefined) {
      this.cache.set(ct, parser)
      return parser
    }
  }

  // We have conflicting desires across our test suite. In some cases, we
  // expect to get a parser by just passing the media-type. In others, we expect
  // to get a parser registered under the media-type while also providing
  // parameters. And in yet others, we expect to register a parser under the
  // media-type and have it apply to any request with a header that starts
  // with that type.
  parser = this.customParsers.get(contentType.mediaType)
  if (parser !== undefined) {
    this.cache.set(ct, parser)
    return parser
  }

  // An alias registered for the bare media type also applies to requests
  // that carry parameters, e.g. `text/json; charset=utf-8`.
  const mediaTypeAlias = this.aliases.get(contentType.mediaType)
  if (mediaTypeAlias !== undefined) {
    parser = this.customParsers.get(mediaTypeAlias)
    if (parser !== undefined) {
      this.cache.set(ct, parser)
      return parser
    }
  }

  for (let j = 0; j !== this.parserRegExpList.length; ++j) {
    const parserRegExp = this.parserRegExpList[j]
    // A parser registered with a `g`/`y` flagged RegExp keeps a mutable
    // lastIndex between calls, so a plain `.test()` would skip part of the
    // next content type and match inconsistently. Reset it before testing.
    parserRegExp.lastIndex = 0
    if (parserRegExp.test(ct)) {
      parser = this.customParsers.get(parserRegExp.toString())
      this.cache.set(ct, parser)
      return parser
    }
  }

  return this.customParsers.get('')
}

ContentTypeParser.prototype.removeAll = function () {
  this.customParsers = new Map()
  this.parserRegExpList = []
  this.parserList = []
  this.aliases = new Map()
  this.cache = new Fifo(100)
}

ContentTypeParser.prototype.remove = function (contentType) {
  let parsers

  if (typeof contentType === 'string') {
    contentType = new ContentType(contentType).toString()
    parsers = this.parserList
  } else {
    if (!(contentType instanceof RegExp)) throw new FST_ERR_CTP_INVALID_TYPE()
    contentType = contentType.toString()
    parsers = this.parserRegExpList
  }

  const removed = this.customParsers.delete(contentType)
  const idx = parsers.findIndex(ct => ct.toString() === contentType)

  if (idx > -1) {
    parsers.splice(idx, 1)
  }

  return removed || idx > -1
}

ContentTypeParser.prototype.run = function (contentType, handler, request, reply) {
  // `contentType` is either the shared ContentType instance produced while
  // validating the request (so parser selection and body decoding observe
  // the same normalization result) or a raw string (legacy callers).
  const parser = this.getParser(contentType)

  if (parser === undefined) {
    if (request.is404 === true) {
      handler(request, reply)
      return
    }

    reply[kReplyIsError] = true
    reply.send(new FST_ERR_CTP_INVALID_MEDIA_TYPE())
    return
  }

  const resource = new AsyncResource('content-type-parser:run', request)
  const mode = this[kContentTypeParserMode]

  // Preserve the request's async context without the per-request function
  // properties and wrappers created by AsyncResource.bind().
  function done (error, body) {
    resource.runInAsyncScope(onDone, undefined, error, body)
  }

  if (parser.asString === true || parser.asBuffer === true) {
    rawBody(
      request,
      reply,
      reply[kRouteContext]._parserOptions,
      parser,
      done
    )
    return
  }

  let result
  try {
    result = parser.fn(request, request[kRequestPayloadStream], done)
  } catch (error) {
    done(error, undefined)
    return
  }
  if (result && typeof result.then === 'function') {
    result.then(body => { done(null, body) }, done)
  }

  function onDone (error, body) {
    resource.emitDestroy()
    if (error != null) {
      // In normalized mode, a parser failure without its own status code is
      // reported through a stable error category instead of a generic 500.
      if (mode.current === 'normalized' && typeof error.statusCode !== 'number' && typeof error.status !== 'number') {
        const wrapped = new FST_ERR_CTP_PARSER_FAILED(error.message)
        wrapped.cause = error
        error = wrapped
      }
      // We must close the connection as the client may
      // send more data
      reply.header('connection', 'close')
      reply[kReplyIsError] = true
      reply.send(error)
      return
    }
    request.body = body
    handler(request, reply)
  }
}

function rawBody (request, reply, options, parser, done) {
  const asString = parser.asString === true
  const limit = options.limit === null ? parser.bodyLimit : options.limit
  const contentLength = Number(request.headers['content-length'])

  if (contentLength > limit) {
    done(new FST_ERR_CTP_BODY_TOO_LARGE(), undefined)
    return
  }

  let receivedLength = 0
  const chunks = []
  const payload = request[kRequestPayloadStream] || request.raw

  // Always read raw Buffers and decode once at the end: setEncoding() would
  // allocate a StringDecoder per request and force a Buffer.byteLength()
  // rescan of every decoded chunk just to enforce the byte limit.

  payload.on('data', onData)
  payload.on('end', onEnd)
  payload.on('error', onEnd)
  payload.resume()

  function onData (chunk) {
    // A custom preParsing stream may still emit strings
    if (typeof chunk === 'string') {
      chunk = Buffer.from(chunk)
    }
    receivedLength += chunk.length
    const { receivedEncodedLength = 0 } = payload
    // The resulting body length must not exceed bodyLimit (see "zip bomb").
    // The case when encoded length is larger than received length is rather theoretical,
    // unless the stream returned by preParsing hook is broken and reports wrong value.
    if (receivedLength > limit || receivedEncodedLength > limit) {
      payload.removeListener('data', onData)
      payload.removeListener('end', onEnd)
      payload.removeListener('error', onEnd)
      done(new FST_ERR_CTP_BODY_TOO_LARGE(), undefined)
      return
    }

    chunks.push(chunk)
  }

  function onEnd (err) {
    payload.removeListener('data', onData)
    payload.removeListener('end', onEnd)
    payload.removeListener('error', onEnd)

    if (err != null) {
      if (!(typeof err.statusCode === 'number' && err.statusCode >= 400)) {
        err.statusCode = 400
      }
      done(err, undefined)
      return
    }

    if (!Number.isNaN(contentLength) && (payload.receivedEncodedLength || receivedLength) !== contentLength) {
      done(new FST_ERR_CTP_INVALID_CONTENT_LENGTH(), undefined)
      return
    }

    // Whether an empty payload is acceptable is an explicit route decision
    // (`allowEmptyBody` route option). When allowed, the parser is skipped
    // and the handler observes `request.body === undefined`.
    if (receivedLength === 0 && options.allowEmptyBody === true) {
      done(null, undefined)
      return
    }

    let body
    if (asString) {
      // Decoding the whole body at once also keeps multi-byte characters
      // split across chunks intact
      body = chunks.length === 1
        ? chunks[0].toString('utf8')
        : Buffer.concat(chunks, receivedLength).toString('utf8')
    } else {
      // Always copy so the parser never receives a view over the shared
      // socket read buffer
      body = Buffer.concat(chunks, receivedLength)
    }

    let result
    try {
      result = parser.fn(request, body, done)
    } catch (error) {
      done(error, undefined)
      return
    }
    if (result && typeof result.then === 'function') {
      result.then(body => { done(null, body) }, done)
    }
  }
}

function getDefaultJsonParser (onProtoPoisoning, onConstructorPoisoning) {
  const parseOptions = { protoAction: onProtoPoisoning, constructorAction: onConstructorPoisoning }

  return defaultJsonParser

  function defaultJsonParser (req, body, done) {
    if (body.length === 0) {
      done(new FST_ERR_CTP_EMPTY_JSON_BODY(), undefined)
      return
    }
    try {
      done(null, secureJsonParse(body, parseOptions))
    } catch {
      done(new FST_ERR_CTP_INVALID_JSON_BODY(), undefined)
    }
  }
}

function defaultPlainTextParser (req, body, done) {
  done(null, body)
}

function Parser (asString, asBuffer, bodyLimit, fn) {
  this.asString = asString
  this.asBuffer = asBuffer
  this.bodyLimit = bodyLimit
  this.fn = fn
}

function buildContentTypeParser (c) {
  const contentTypeParser = new ContentTypeParser()
  contentTypeParser[kDefaultJsonParse] = c[kDefaultJsonParse]
  contentTypeParser.customParsers = new Map(c.customParsers.entries())
  contentTypeParser.parserList = c.parserList.slice()
  contentTypeParser.parserRegExpList = c.parserRegExpList.slice()
  contentTypeParser.aliases = new Map(c.aliases.entries())
  // The mode box is shared by reference so a runtime switch or rollback
  // applies to every encapsulated context at once.
  contentTypeParser[kContentTypeParserMode] = c[kContentTypeParserMode]
  return contentTypeParser
}

function addContentTypeParser (contentType, opts, parser) {
  if (this[kState].started) {
    throw new FST_ERR_CTP_INSTANCE_ALREADY_STARTED('addContentTypeParser')
  }

  if (typeof opts === 'function') {
    parser = opts
    opts = {}
  }

  if (!opts) opts = {}
  if (!opts.bodyLimit) opts.bodyLimit = this[kBodyLimit]

  if (Array.isArray(contentType)) {
    contentType.forEach((type) => this[kContentTypeParser].add(type, opts, parser))
  } else {
    this[kContentTypeParser].add(contentType, opts, parser)
  }

  return this
}

function hasContentTypeParser (contentType) {
  return this[kContentTypeParser].hasParser(contentType)
}

function addContentTypeAlias (alias, canonical) {
  if (this[kState].started) {
    throw new FST_ERR_CTP_INSTANCE_ALREADY_STARTED('addContentTypeAlias')
  }

  this[kContentTypeParser].addAlias(alias, canonical)

  return this
}

function setContentTypeParserMode (mode) {
  // Deliberately no `started` check: the mode is read on every request so
  // the normalized path can be enabled — or rolled back to legacy — at
  // runtime without restarting the instance.
  this[kContentTypeParser].setMode(mode)

  return this
}

function removeContentTypeParser (contentType) {
  if (this[kState].started) {
    throw new FST_ERR_CTP_INSTANCE_ALREADY_STARTED('removeContentTypeParser')
  }

  if (Array.isArray(contentType)) {
    for (const type of contentType) {
      this[kContentTypeParser].remove(type)
    }
  } else {
    this[kContentTypeParser].remove(contentType)
  }
}

function removeAllContentTypeParsers () {
  if (this[kState].started) {
    throw new FST_ERR_CTP_INSTANCE_ALREADY_STARTED('removeAllContentTypeParsers')
  }

  this[kContentTypeParser].removeAll()
}

function validateRegExp (regexp) {
  // RegExp should either start with ^ or include ;?
  // It can ensure the user is properly detect the essence
  // MIME types.
  if (regexp.source[0] !== '^' && regexp.source.includes(';?') === false) {
    FSTSEC001(regexp.source)
  }
}

module.exports = ContentTypeParser
module.exports.helpers = {
  buildContentTypeParser,
  addContentTypeParser,
  hasContentTypeParser,
  addContentTypeAlias,
  setContentTypeParserMode,
  removeContentTypeParser,
  removeAllContentTypeParsers
}
module.exports.defaultParsers = {
  getDefaultJsonParser,
  defaultTextParser: defaultPlainTextParser
}
module.exports[kTestInternals] = { rawBody }
