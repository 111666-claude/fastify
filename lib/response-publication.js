'use strict'

const ContentType = require('./content-type')
const { findResponseSerializer } = require('./schemas')
const { compileSchemasForSerialization } = require('./validation')
const {
  kSchemaResponse,
  kResponsePublicationVersion
} = require('./symbols')

const JSON_MEDIA_TYPE = 'application/json'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const JSON_MEDIA_SUFFIX = /(?:^|\+)json$/i

/**
 * A response publication is the atomic selection for one reply: the schema
 * generation (`version`), the compiled serializer bound to the exact
 * status/media-type and the media type that will be sent.
 *
 * The publication is frozen and request-scoped. It is resolved before the
 * first byte is written and pinned to the reply, so republishing the route
 * response schema while a request is in flight cannot change that response's
 * encoding. New requests resolve the newest generation.
 *
 * @typedef {Object} ResponsePublication
 * @property {number} version route-context publication generation
 * @property {string} statusKey resolved schema status key (`200`, `2xx`, `default`)
 * @property {string|null} mediaType canonical selected media type
 * @property {string|null} contentType requested content-type header value
 * @property {Function|false|null} serializer compiled schema serializer
 * @property {string|null} [boundContentType] content-type header to bind
 */

/**
 * Build a frozen publication from a resolver selection.
 *
 * @param {object} context the route context
 * @param {{serializer: Function|false, statusKey: string, mediaType: string|undefined}|null} selection
 * @param {string} [contentType]
 * @returns {ResponsePublication|null}
 */
function createPublication (context, selection, contentType) {
  if (selection === null) {
    return null
  }

  return Object.freeze({
    version: context[kResponsePublicationVersion] || 1,
    statusKey: String(selection.statusKey),
    mediaType: selection.mediaType || null,
    contentType: contentType || null,
    serializer: selection.serializer === undefined ? null : selection.serializer
  })
}

/**
 * Select the current publication for an object/JSON payload. This is the
 * single resolution point used while serializing: schema version, serializer
 * and media type come from one atomic lookup.
 *
 * @param {object} context the route context
 * @param {number|string} statusCode the response status code
 * @param {string} [contentType] the outgoing content-type header
 * @param {{failClosed?: boolean}} [opts]
 * @returns {ResponsePublication|null}
 */
function selectResponsePublication (context, statusCode, contentType, opts = {}) {
  const selection = findResponseSerializer(
    context,
    statusCode,
    contentType,
    opts.failClosed === true
  )
  return createPublication(context, selection, contentType)
}

function isJsonMediaType (mediaType) {
  return typeof mediaType === 'string' &&
    (mediaType === JSON_MEDIA_TYPE || JSON_MEDIA_SUFFIX.test(mediaType))
}

/**
 * Append the utf-8 charset to a JSON-ish media type when the header does not
 * already declare one. Mirrors the defaulting applied to object payloads in
 * `Reply#send`.
 *
 * @param {string} headerValue the current content-type header
 * @param {string} mediaType canonical media type
 * @returns {string|null} the normalized header, or null when unchanged
 */
function withJsonCharset (headerValue, mediaType) {
  if (!isJsonMediaType(mediaType)) {
    return null
  }
  const parsed = ContentType.from(headerValue)
  if (parsed.isValid === false || parsed.parameters.has('charset')) {
    return null
  }
  return `${parsed.toString()}; charset=utf-8`
}

/**
 * Pick the preferred media type from a per-media-type response map when the
 * reply did not declare a content type. Exact `application/json` wins, then
 * any `+json` vendor type, then the wildcard media range, then the first
 * declared entry.
 *
 * @param {Record<string, Function>} contentMap
 * @returns {[string, Function]|null}
 */
function choosePreferredMedia (contentMap) {
  const mediaNames = Object.keys(contentMap)
  if (mediaNames.length === 0) {
    return null
  }
  if (Object.hasOwn(contentMap, JSON_MEDIA_TYPE)) {
    return [JSON_MEDIA_TYPE, contentMap[JSON_MEDIA_TYPE]]
  }
  const jsonVariant = mediaNames.find((name) => JSON_MEDIA_SUFFIX.test(name.toLowerCase()))
  if (jsonVariant !== undefined) {
    return [jsonVariant, contentMap[jsonVariant]]
  }
  if (Object.hasOwn(contentMap, '*/*')) {
    return ['*/*', contentMap['*/*']]
  }
  const first = mediaNames[0]
  return [first, contentMap[first]]
}

/**
 * Resolve the publication for payloads that are not encoded by the schema
 * serializer themselves — node streams, web streams, `Response` bodies,
 * buffers, strings and empty replies. They must still pass through response
 * negotiation so the outgoing media type is bound to the same schema
 * publication as a JSON body instead of bypassing the schema.
 *
 * An explicitly declared content type stays authoritative; when none is
 * declared the schema's preferred media type for the resolved status is
 * selected and bound.
 *
 * @param {object} context the route context
 * @param {number} statusCode the response status code
 * @param {string|undefined} contentTypeHeader the current content-type header
 * @returns {ResponsePublication|null}
 */
function negotiateResponsePublication (context, statusCode, contentTypeHeader) {
  const table = context[kSchemaResponse]
  if (table == null) {
    return null
  }

  const hasHeader = contentTypeHeader !== undefined && contentTypeHeader !== null && contentTypeHeader !== ''
  const parsedHeader = hasHeader ? ContentType.from(contentTypeHeader) : null

  // Resolve the status definition with the same exact -> class -> default
  // fallback order as the serializer lookup.
  const statusKeys = [String(statusCode), `${String(statusCode)[0]}xx`, 'default']
  let statusKey
  let definition
  for (const key of statusKeys) {
    if (table[key] !== undefined && table[key] !== null) {
      statusKey = key
      definition = table[key]
      break
    }
  }
  if (definition == null) {
    return null
  }

  const version = context[kResponsePublicationVersion] || 1

  // Plain response schema (no `content` map): the compiled serializer is
  // the publication and JSON is the implicit media type.
  if (definition.constructor !== Object) {
    const resolvedMediaType = hasHeader && parsedHeader.isValid
      ? parsedHeader.mediaType
      : JSON_MEDIA_TYPE
    let boundContentType = null
    if (!hasHeader) {
      boundContentType = JSON_CONTENT_TYPE
    } else if (parsedHeader.isValid) {
      boundContentType = withJsonCharset(contentTypeHeader, resolvedMediaType)
    }

    return Object.freeze({
      version,
      statusKey,
      mediaType: resolvedMediaType,
      contentType: hasHeader ? contentTypeHeader : null,
      serializer: definition,
      boundContentType
    })
  }

  const contentMap = definition

  // Explicit content type: match it (exact, then */*) without overriding
  // the caller's media type. A miss simply yields no schema serializer;
  // the raw payload is still sent as-is.
  if (hasHeader) {
    if (parsedHeader.isValid === false) {
      return Object.freeze({
        version,
        statusKey,
        mediaType: null,
        contentType: contentTypeHeader,
        serializer: null,
        boundContentType: null
      })
    }

    const mediaType = parsedHeader.mediaType
    const serializer = Object.hasOwn(contentMap, mediaType)
      ? contentMap[mediaType]
      : (Object.hasOwn(contentMap, '*/*') ? contentMap['*/*'] : false)
    const boundContentType = serializer !== false
      ? withJsonCharset(contentTypeHeader, mediaType)
      : null

    return Object.freeze({
      version,
      statusKey,
      mediaType,
      contentType: contentTypeHeader,
      serializer,
      boundContentType
    })
  }

  // No explicit media type: publish the schema's preferred declared media.
  const preferred = choosePreferredMedia(contentMap)
  if (preferred === null) {
    return null
  }
  const [mediaType, serializer] = preferred
  const boundContentType = isJsonMediaType(mediaType)
    ? `${mediaType}; charset=utf-8`
    : mediaType

  return Object.freeze({
    version,
    statusKey,
    mediaType,
    contentType: null,
    serializer,
    boundContentType
  })
}

/**
 * Switch the response schema of an already compiled route context and
 * publish a new generation atomically.
 *
 * The response table is recompiled from `responseSchema`;
 * `compileSchemasForSerialization` advances the publication version. If
 * compilation fails the previous schema/table stay in place and the error
 * is rethrown so callers can return a safe error.
 *
 * @param {object} context the route context captured by a handler
 * @param {object} responseSchema the new `schema.response` definition
 * @param {Function} [serializerCompiler] compiler to use (route or server)
 * @returns {number} the new publication version
 */
function republishResponseSchema (context, responseSchema, serializerCompiler) {
  if (context == null || context.schema == null) {
    throw new Error('republishResponseSchema requires a route context with a schema')
  }

  const previousResponseSchema = context.schema.response
  context.schema.response = responseSchema
  try {
    compileSchemasForSerialization(context, serializerCompiler)
  } catch (err) {
    context.schema.response = previousResponseSchema
    throw err
  }

  return context[kResponsePublicationVersion]
}

module.exports = {
  selectResponsePublication,
  negotiateResponsePublication,
  republishResponseSchema,
  isJsonMediaType,
  choosePreferredMedia
}
