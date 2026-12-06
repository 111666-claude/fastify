'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const {
  selectResponsePublication,
  negotiateResponsePublication,
  republishResponseSchema,
  choosePreferredMedia,
  isJsonMediaType
} = require('../../lib/response-publication')
const {
  kSchemaResponse,
  kResponsePublicationVersion
} = require('../../lib/symbols')

const serializer = () => '{}'

function contextWithTable (table, version = 1) {
  return {
    [kSchemaResponse]: table,
    [kResponsePublicationVersion]: version,
    schema: { response: table }
  }
}

test('selectResponsePublication returns null without a response table', () => {
  assert.equal(selectResponsePublication({}, 200, 'application/json'), null)
})

test('selectResponsePublication binds version, status key, media type and serializer', () => {
  const table = { 200: { 'application/json': serializer } }
  const ctx = contextWithTable(table, 7)

  const publication = selectResponsePublication(ctx, 200, 'application/json; charset=utf-8')

  assert.equal(publication.version, 7)
  assert.equal(publication.statusKey, '200')
  assert.equal(publication.mediaType, 'application/json')
  assert.equal(publication.serializer, serializer)
  assert.ok(Object.isFrozen(publication))
})

test('selectResponsePublication resolves 2xx and default fallbacks', () => {
  const generic = contextWithTable({ '2xx': serializer })
  assert.equal(
    selectResponsePublication(generic, 201, 'application/json').statusKey,
    '2xx'
  )

  const fallback = contextWithTable({ default: { '*/*': serializer } })
  const publication = selectResponsePublication(fallback, 404, 'text/plain', {
    failClosed: false
  })
  assert.equal(publication.statusKey, 'default')
  assert.equal(publication.mediaType, 'text/plain')
  assert.equal(publication.serializer, serializer)
})

test('choosePreferredMedia applies the declared precedence', () => {
  assert.equal(
    choosePreferredMedia({ 'application/json': serializer, 'application/vnd.x+json': serializer })[0],
    'application/json'
  )
  assert.equal(
    choosePreferredMedia({ 'application/vnd.x+json': serializer, '*/*': serializer })[0],
    'application/vnd.x+json'
  )
  assert.equal(
    choosePreferredMedia({ '*/*': serializer, 'text/plain': serializer })[0],
    '*/*'
  )
  assert.equal(choosePreferredMedia({ 'text/plain': serializer })[0], 'text/plain')
  assert.equal(choosePreferredMedia({}), null)
})

test('negotiateResponsePublication selects the schema preferred media when none is declared', () => {
  const media = 'application/vnd.uid1183+json'
  const ctx = contextWithTable({ 200: { [media]: serializer } }, 2)

  const publication = negotiateResponsePublication(ctx, 200, undefined)

  assert.equal(publication.version, 2)
  assert.equal(publication.mediaType, media)
  assert.equal(publication.serializer, serializer)
  assert.equal(publication.boundContentType, `${media}; charset=utf-8`)
})

test('negotiateResponsePublication leaves an explicit non-JSON media type untouched', () => {
  const ctx = contextWithTable({ 200: { 'text/html': serializer } })

  const publication = negotiateResponsePublication(ctx, 200, 'text/html; charset=utf-8')

  assert.equal(publication.mediaType, 'text/html')
  assert.equal(publication.contentType, 'text/html; charset=utf-8')
  assert.equal(publication.boundContentType, null)
})

test('negotiateResponsePublication normalizes the charset of an explicit JSON media type', () => {
  const ctx = contextWithTable({ 200: { 'application/json': serializer } })

  const publication = negotiateResponsePublication(ctx, 200, 'application/json')

  assert.equal(publication.boundContentType, 'application/json; charset=utf-8')
})

test('negotiateResponsePublication matches */* for an explicit undeclared media type', () => {
  const ctx = contextWithTable({ 200: { '*/*': serializer } })

  const publication = negotiateResponsePublication(ctx, 200, 'application/hal+json')

  assert.equal(publication.serializer, serializer)
  assert.equal(publication.boundContentType, 'application/hal+json; charset=utf-8')
})

test('negotiateResponsePublication reports no serializer for an explicit miss without wildcard', () => {
  const ctx = contextWithTable({ 200: { 'application/json': serializer } })

  const publication = negotiateResponsePublication(ctx, 200, 'application/xml')

  assert.equal(publication.serializer, false)
  assert.equal(publication.boundContentType, null)
})

test('negotiateResponsePublication defaults a plain JSON schema stream to application/json', () => {
  const ctx = contextWithTable({ 200: serializer })

  const publication = negotiateResponsePublication(ctx, 200, undefined)

  assert.equal(publication.mediaType, 'application/json')
  assert.equal(publication.serializer, serializer)
  assert.equal(publication.boundContentType, 'application/json; charset=utf-8')
})

test('negotiateResponsePublication tolerates an unparsable explicit content type', () => {
  const ctx = contextWithTable({ 200: { 'application/json': serializer } })

  const publication = negotiateResponsePublication(ctx, 200, '???not-a-media-type???')

  assert.equal(publication.mediaType, null)
  assert.equal(publication.serializer, null)
  assert.equal(publication.boundContentType, null)
})

test('negotiateResponsePublication returns null without a table or matching status', () => {
  assert.equal(negotiateResponsePublication({}, 200, undefined), null)

  const ctx = contextWithTable({ 404: serializer })
  assert.equal(negotiateResponsePublication(ctx, 200, undefined), null)
})

test('republishResponseSchema recompiles the table and advances the publication version', () => {
  const ctx = { schema: { response: { 200: { type: 'object' } } } }
  const compiler = ({ schema }) => {
    assert.ok(schema)
    return serializer
  }

  const version = republishResponseSchema(ctx, { 200: { type: 'string' } }, compiler)

  assert.equal(version, 1)
  assert.equal(ctx[kResponsePublicationVersion], 1)
  assert.equal(ctx[kSchemaResponse][200], serializer)
  assert.equal(ctx.schema.response[200].type, 'string')
})

test('republishResponseSchema restores the previous schema when compilation fails', () => {
  const previousResponse = { 200: { type: 'object' } }
  const ctx = {
    schema: { response: previousResponse },
    [kSchemaResponse]: { 200: serializer },
    [kResponsePublicationVersion]: 3
  }

  assert.throws(
    () => republishResponseSchema(ctx, { 200: { invalid: true } }, () => {
      throw new Error('compile-boom')
    }),
    /compile-boom/
  )

  assert.equal(ctx.schema.response, previousResponse)
  assert.equal(ctx[kResponsePublicationVersion], 3)
  assert.equal(ctx[kSchemaResponse][200], serializer)
})

test('isJsonMediaType recognizes JSON and +json media types', () => {
  assert.equal(isJsonMediaType('application/json'), true)
  assert.equal(isJsonMediaType('application/vnd.uid1183+json'), true)
  assert.equal(isJsonMediaType('text/plain'), false)
  assert.equal(isJsonMediaType(undefined), false)
})
