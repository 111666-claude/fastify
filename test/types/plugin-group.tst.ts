import { expect } from 'tstyche'
import fastify, { FastifyPluginAsync, FastifyPluginCallback } from '../../fastify.js'
import type {
  PluginGroupBuilder,
  PluginGroupHandle,
  PluginGroupLoadResult
} from '../../types/plugin-group.js'

const app = fastify()

const pluginCallback: FastifyPluginCallback = function (instance, opts, done) {
  done()
}
const pluginAsync: FastifyPluginAsync = async function (instance, opts) {}

// The result-based API accepts the supported group shapes and options.
const resultPromise = app.loadPluginGroup(
  [
    pluginAsync,
    [pluginCallback, { prefix: '/tuple' }],
    { plugin: pluginAsync, id: 'explicit-id', prefix: '/entry', dependsOn: ['base'] }
  ],
  { key: 'group-key', name: 'my-group', prefix: '/api', signal: new AbortController().signal, timeout: 5000 }
)
expect(resultPromise).type.toBe<Promise<PluginGroupLoadResult>>()

// The registerGroup alias has the same signature.
expect(app.registerGroup([pluginAsync], { name: 'alias-group' })).type.toBe<Promise<PluginGroupLoadResult>>()

// The fluent builder returns itself for chaining and a cancelable handle.
const builder: PluginGroupBuilder = app.pluginGroup({ prefix: '/builder', key: 'builder-key' })
expect(builder.add(pluginAsync)).type.toBe<PluginGroupBuilder>()
expect(builder.add(pluginCallback, { prefix: '/add-opts' })).type.toBe<PluginGroupBuilder>()
expect(builder.add([pluginCallback, { prefix: '/tuple-add' }])).type.toBe<PluginGroupBuilder>()
expect(builder.use(pluginAsync)).type.toBe<PluginGroupBuilder>()
expect(builder.key('other-key').name('named').prefix('/p').signal(new AbortController().signal)).type.toBe<PluginGroupBuilder>()

const handle: PluginGroupHandle = builder.start()
expect(handle.promise).type.toBe<Promise<PluginGroupLoadResult>>()
expect(handle.cancel).type.toBe<(reason?: unknown) => void>()
expect(builder.load()).type.toBe<Promise<PluginGroupLoadResult>>()

// The result is directly inspectable without knowing internal phases.
resultPromise.then((result) => {
  expect(result.status).type.toBe<'success' | 'failed' | 'cancelled' | 'duplicate'>()
  expect(result.ok).type.toBe<boolean>()
  expect(result.operationId).type.toBe<string>()
  expect(result.conflicts).type.toBe<PluginGroupLoadResult['conflicts']>()
  expect(result.conflicts[0]?.instance.name).type.toBe<string | null>()
  expect(result.published[0]?.name).type.toBe<string>()
  expect(result.retry()).type.toBe<Promise<PluginGroupLoadResult>>()
})

// Invalid group inputs are rejected by the types.
expect(app.loadPluginGroup).type.not.toBeCallableWith(123)
expect(app.loadPluginGroup).type.not.toBeCallableWith([123])
expect(app.loadPluginGroup).type.not.toBeCallableWith({ plugins: [42] })
