'use strict'

/**
 * Atomic, idempotent loading of a group of plugins at runtime.
 *
 * The loader implements a validate-then-publish transaction:
 *
 *   1. The group is normalized into stable entries and its dependencies,
 *      declared names and scope options are checked as a whole.
 *   2. The whole group is executed inside an isolated, fully booted
 *      Fastify sandbox. Every route / 404 record the group inserts is
 *      captured together with its finalized context. The live instance is
 *      never touched while the sandbox runs.
 *   3. The captured records are checked against the live router for
 *      conflicts and then merged into the live routers in a single
 *      synchronous commit, so the published graph appears atomically.
 *
 * Because plugin bodies run only in the sandbox, a failed or cancelled
 * group leaves the previous plugin graph exactly as it was; callers read
 * the direct `status` / `ok` fields of the returned result and never need
 * to know about the internal phases. Repeated submissions with the same
 * idempotency key (or the same normalized group) coalesce onto one
 * operation and report `duplicate` instead of registering twice.
 */

const {
  kFourOhFour,
  kRouter,
  kRequest,
  kReply,
  kHooks,
  kOptions,
  kErrorHandler,
  kSchemaController,
  kContentTypeParser,
  kGenReqId,
  kSchemaErrorFormatter,
  kPluginNameChain,
  kTestInternals
} = require('./symbols.js')
const pluginUtils = require('./plugin-utils.js')
const { getPluginName } = pluginUtils
const SchemaController = require('./schema-controller')
const ContentTypeParser = require('./content-type-parser.js')
const Request = require('./request.js')
const Reply = require('./reply.js')
const {
  FST_ERR_PLUGIN_GROUP_INVALID
} = require('./errors.js')

const ENTRY_TAG = Symbol('fastify.pluginGroup.entry')
const BUILDER_TAG = Symbol('fastify.pluginGroup.builder')

const DEFAULT_SANDBOX_CLOSE_TIMEOUT_MS = 2000

// Stable identity of a plugin function reference within this process.
const pluginRefIds = new WeakMap()
let pluginRefSeq = 0
let builderHandleSeq = 0

function isPromiseLike (value) {
  return value != null && typeof value.then === 'function'
}

function getMeta (fn) {
  return typeof fn === 'function' ? fn[Symbol.for('plugin-meta')] : undefined
}

/**
 * Unwrap ESM / bundled plugin interop objects (`{ default: fn }`).
 */
function resolvePluginFn (plugin) {
  if (plugin && typeof plugin === 'object' && typeof plugin.default === 'function') {
    return plugin.default
  }
  return plugin
}

function pluginIdentity (plugin, explicitId) {
  // Identity is the plugin reference (or an explicit caller-provided id).
  // Declared meta names are used for conflict/dependency reporting, not for
  // identity, so two distinct plugins sharing a name are not collapsed.
  if (explicitId != null && explicitId !== '') {
    return `id:${String(explicitId)}`
  }
  const fn = resolvePluginFn(plugin)
  const target = typeof fn === 'function' ? fn : plugin
  if (typeof target === 'function' || (target && typeof target === 'object')) {
    let id = pluginRefIds.get(target)
    if (id == null) {
      id = `${typeof target === 'function' ? 'ref' : 'object'}:${++pluginRefSeq}`
      pluginRefIds.set(target, id)
    }
    return id
  }
  return `invalid:${String(plugin)}`
}

function declaredPluginName (plugin, index) {
  const fn = resolvePluginFn(plugin)
  return getPluginName(fn) ||
    (typeof plugin === 'function' ? plugin[Symbol.for('fastify.display-name')] : null) ||
    `plugin-${index + 1}`
}

/**
 * Compose a group prefix with an entry prefix using the same rules as
 * lib/plugin-override.js buildRoutePrefix.
 */
function joinPrefix (groupPrefix, entryPrefix) {
  const prefix = groupPrefix || ''
  const child = entryPrefix || ''
  if (!child) {
    return prefix
  }
  if (prefix.endsWith('/') && child[0] === '/') {
    return prefix + child.slice(1)
  }
  if (child[0] !== '/' && !prefix.endsWith('/')) {
    return `${prefix}/${child}`
  }
  return prefix + child
}

function instanceRef (entry) {
  if (!entry) {
    return { index: null, name: null, id: null }
  }
  return {
    index: entry.index,
    name: entry.name || null,
    id: entry.id || null
  }
}

function makeConflict (type, message, entry, extra = {}) {
  return Object.assign({
    code: extra.code || 'FST_ERR_PLUGIN_GROUP_CONFLICT',
    type,
    message,
    target: extra.target || null,
    instance: instanceRef(entry),
    instances: extra.instances || (entry ? [instanceRef(entry)] : [])
  }, extra.fields || {})
}

function normalizeEntry (raw, index) {
  let plugin = raw
  let options = {}
  let id = null
  let label = null
  let prefix
  let dependsOn = []

  if (Array.isArray(raw)) {
    plugin = raw[0]
    options = raw[1] || {}
  } else if (raw && typeof raw === 'object') {
    plugin = raw.plugin || raw.fn || raw.handler
    options = raw.options || raw.opts || {}
    id = raw.id != null ? String(raw.id) : null
    label = typeof raw.name === 'string' ? raw.name : null
    prefix = raw.prefix || options.prefix
    dependsOn = Array.isArray(raw.dependsOn)
      ? raw.dependsOn
      : (Array.isArray(raw.dependencies) ? raw.dependencies : [])
  }

  if (options && typeof options === 'object' && !Array.isArray(options)) {
    options = Object.assign({}, options)
  } else {
    options = {}
  }

  const resolved = resolvePluginFn(plugin)
  const invalid = typeof resolved !== 'function' && !isPromiseLike(plugin)
  const name = label || declaredPluginName(plugin, index)

  return {
    index,
    raw,
    plugin,
    options,
    id,
    name,
    prefix: prefix || options.prefix || null,
    dependsOn: dependsOn.map(String),
    identity: pluginIdentity(plugin, id),
    invalid,
    invalidReason: invalid ? `expected a plugin function, received ${typeof plugin}` : null
  }
}

function normalizeGroup (input, options = {}) {
  if (input && typeof input === 'object' && input[BUILDER_TAG] && typeof input.toGroupInput === 'function') {
    return normalizeGroup(input.toGroupInput(), options)
  }

  let spec = {}
  let rawEntries = []

  if (Array.isArray(input)) {
    rawEntries = input
  } else if (input && typeof input === 'object') {
    spec = input
    rawEntries = spec.plugins || spec.entries || spec.list || []
  } else {
    throw new FST_ERR_PLUGIN_GROUP_INVALID(
      'a group must be an array of plugins or a descriptor object with a "plugins" array'
    )
  }

  if (!Array.isArray(rawEntries)) {
    throw new FST_ERR_PLUGIN_GROUP_INVALID('the group "plugins" field must be an array')
  }

  const merged = Object.assign({}, spec, options)
  const groupPrefix = merged.prefix || ''
  const name = merged.name || null
  const explicitKey = merged.key || merged.idempotencyKey || null
  const signal = merged.signal || null
  const timeout = Number.isInteger(merged.timeout) && merged.timeout > 0 ? merged.timeout : undefined

  const entries = rawEntries.map((raw, index) => normalizeEntry(raw, index))

  // The same plugin instance listed twice in one group is applied once.
  const seenIdentities = new Map()
  const deduped = []
  const duplicates = []
  for (const entry of entries) {
    const previousIndex = seenIdentities.get(entry.identity)
    if (previousIndex != null) {
      duplicates.push({
        index: entry.index,
        name: entry.name,
        identity: entry.identity,
        duplicateOf: previousIndex
      })
      continue
    }
    seenIdentities.set(entry.identity, entry.index)
    deduped.push(entry)
  }

  const fingerprint = deduped
    .map(entry => `${entry.identity}@${entry.prefix || ''}`)
    .join('|') + `#${groupPrefix}`
  // Explicit keys are used verbatim; derived keys carry an `auto:` prefix so
  // the two namespaces can never collide.
  const key = explicitKey ? String(explicitKey) : `auto:${groupPrefix}:${fingerprint}`

  return {
    name,
    prefix: groupPrefix,
    key,
    fingerprint,
    entries: deduped,
    entryByIndex: new Map(deduped.map(entry => [entry.index, entry])),
    duplicates,
    signal,
    timeout,
    source: { input, options }
  }
}

/**
 * Collect plugin names already registered on the live root graph.
 */
function collectLivePluginNames (app) {
  const names = new Set()
  const registered = app[pluginUtils.kRegisteredPlugins]
  if (Array.isArray(registered)) {
    for (const name of registered) {
      if (typeof name === 'string') names.add(name)
    }
  }
  const chain = app[kPluginNameChain]
  if (Array.isArray(chain)) {
    for (const name of chain) {
      if (typeof name === 'string') names.add(name)
    }
  }
  return names
}

function entryProvidedNames (entry) {
  const names = new Set()
  if (entry.name) names.add(entry.name)
  if (entry.id) names.add(entry.id)
  const meta = getMeta(resolvePluginFn(entry.plugin))
  if (meta?.name) names.add(meta.name)
  const display = typeof entry.plugin === 'function'
    ? entry.plugin[Symbol.for('fastify.display-name')]
    : null
  if (display) names.add(display)
  return [...names]
}

/**
 * Whole-group static validation: entry shape, name collisions between
 * distinct instances and dependency satisfaction / ordering.
 *
 * Returns `{ conflicts, order }` where `order` is the execution order of
 * original entry indices (dependency-first, stable for ties).
 */
function validatePlan (plan, app) {
  const conflicts = []

  for (const entry of plan.entries) {
    if (entry.invalid) {
      conflicts.push(makeConflict(
        'invalid-plugin',
        `Group entry #${entry.index + 1} (${entry.name}) is not a valid plugin: ${entry.invalidReason}`,
        entry,
        { code: 'FST_ERR_PLUGIN_GROUP_INVALID' }
      ))
    }
  }

  // Declared-name collisions only count when the instances are different:
  // the same plugin registered twice is the idempotent case.
  const nameOwners = new Map()
  for (const entry of plan.entries) {
    for (const name of entryProvidedNames(entry)) {
      const owner = nameOwners.get(name)
      if (owner && owner.identity !== entry.identity) {
        conflicts.push(makeConflict(
          'name-conflict',
          `Plugin name '${name}' is claimed by two distinct group instances: ` +
            `#${owner.index + 1} (${owner.name}) and #${entry.index + 1} (${entry.name})`,
          entry,
          {
            code: 'FST_ERR_PLUGIN_GROUP_CONFLICT',
            target: name,
            instances: [instanceRef(owner), instanceRef(entry)]
          }
        ))
      } else if (!owner) {
        nameOwners.set(name, entry)
      }
    }
  }

  const liveNames = collectLivePluginNames(app)
  const groupProviders = new Map()
  for (const entry of plan.entries) {
    for (const name of entryProvidedNames(entry)) {
      if (!groupProviders.has(name)) groupProviders.set(name, entry)
    }
  }

  const dependencyEdges = new Map()
  for (const entry of plan.entries) {
    const deps = new Set(entry.dependsOn)
    const meta = getMeta(resolvePluginFn(entry.plugin))
    if (Array.isArray(meta?.dependencies)) {
      for (const dep of meta.dependencies) {
        if (typeof dep === 'string') deps.add(dep)
      }
    }
    const intraGroup = new Set()
    for (const dep of deps) {
      if (liveNames.has(dep)) continue
      const provider = groupProviders.get(dep)
      if (provider) {
        intraGroup.add(provider.index)
      } else {
        conflicts.push(makeConflict(
          'dependency-conflict',
          `Plugin '${entry.name}' (#${entry.index + 1}) requires dependency '${dep}' ` +
            'which is not registered in the current plugin graph or provided by the group',
          entry,
          {
            code: 'FST_ERR_PLUGIN_GROUP_CONFLICT',
            target: dep
          }
        ))
      }
    }
    dependencyEdges.set(entry.index, intraGroup)
  }

  // Kahn topological sort with original index as the tie-breaker so the
  // execution order is deterministic and dependency-first.
  const remaining = new Set(plan.entries.map(entry => entry.index))
  const indegree = new Map()
  for (const index of remaining) {
    let degree = 0
    for (const dep of dependencyEdges.get(index) || []) {
      if (remaining.has(dep)) degree++
    }
    indegree.set(index, degree)
  }
  const order = []
  while (order.length < plan.entries.length) {
    const ready = [...remaining]
      .filter(index => indegree.get(index) === 0)
      .sort((a, b) => a - b)
    if (ready.length === 0) {
      const cycle = [...remaining].sort((a, b) => a - b).map(index => `#${index + 1}`)
      conflicts.push(makeConflict(
        'dependency-cycle',
        `Plugin group dependencies form a cycle among entries ${cycle.join(', ')}`,
        plan.entries[0] || null,
        { code: 'FST_ERR_PLUGIN_GROUP_CONFLICT', target: cycle.join(' -> ') }
      ))
      order.push(...[...remaining].sort((a, b) => a - b))
      break
    }
    for (const index of ready) {
      order.push(index)
      remaining.delete(index)
      for (const [other, deps] of dependencyEdges) {
        if (deps.has(index) && remaining.has(other)) {
          indegree.set(other, indegree.get(other) - 1)
        }
      }
    }
  }

  return { conflicts, order }
}

// A throwaway bare instance used only to tell framework-owned decorator
// names apart from names added by user plugins on the live graph.
let bareApp = null
function getBareApp () {
  if (bareApp == null) {
    const Fastify = require('../fastify.js')
    bareApp = Fastify({ logger: false })
  }
  return bareApp
}

/**
 * Copy a live root instance decorator (data value or getter/setter
 * descriptor) onto the sandbox root so group scopes inherit the same
 * decorators through their prototype chain. Framework-owned keys are
 * excluded by comparison with a bare instance.
 */
function mirrorInstanceDecorators (sandbox, app) {
  const bare = getBareApp()
  const frameworkKeys = new Set(Object.getOwnPropertyNames(bare))
  for (const name of Object.getOwnPropertyNames(app)) {
    if (frameworkKeys.has(name) || name === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(app, name)
    if (!descriptor) continue
    try {
      Object.defineProperty(sandbox, name, descriptor)
    } catch {
      try {
        sandbox[name] = app[name]
      } catch {
        // best-effort mirror
      }
    }
  }
}

const MIRRORED_HOOKS = [
  'onRequest',
  'preParsing',
  'preValidation',
  'preSerialization',
  'preHandler',
  'onSend',
  'onResponse',
  'onError',
  'onTimeout',
  'onRequestAbort',
  'onRoute',
  'onRegister'
]

/**
 * Make the validation sandbox observe the live graph's cross-cutting
 * context: root lifecycle/route/register hooks, the Request/Reply
 * constructor chains (which carry request/reply decorators), the error
 * handler chain, schema controller, content-type parsers, request id
 * generator and root instance decorators.
 *
 * The sandbox keeps its OWN router (so validation never mutates the live
 * graph); only the context objects that the captured routes reference are
 * wired to the live chains. After the synchronous merge the published
 * routes therefore behave exactly like plugins registered in an
 * encapsulated subtree of the live app.
 */
function mirrorLiveContext (sandbox, app) {
  try {
    const liveHooks = app[kHooks]
    const sandboxHooks = sandbox[kHooks]
    if (liveHooks && sandboxHooks) {
      for (const name of MIRRORED_HOOKS) {
        const functions = liveHooks[name]
        if (!Array.isArray(functions) || !Array.isArray(sandboxHooks[name])) continue
        for (const fn of functions) {
          if (typeof fn === 'function' && !sandboxHooks[name].includes(fn)) {
            sandboxHooks[name].push(fn)
          }
        }
      }
    }

    // Chain the per-instance Request/Reply builders from the live ones;
    // buildX copies decorator props and links the prototypes.
    sandbox[kRequest] = Request.buildRequest(app[kRequest], app[kOptions] ? app[kOptions].trustProxy : false)
    sandbox[kReply] = Reply.buildReply(app[kReply])

    if (app[kErrorHandler]) sandbox[kErrorHandler] = app[kErrorHandler]
    if (app[kSchemaController]) {
      sandbox[kSchemaController] = SchemaController.buildSchemaController(app[kSchemaController])
    }
    if (app[kContentTypeParser]) {
      sandbox[kContentTypeParser] = ContentTypeParser.helpers.buildContentTypeParser(app[kContentTypeParser])
    }
    if (app[kGenReqId]) sandbox[kGenReqId] = app[kGenReqId]
    if (app[kSchemaErrorFormatter]) sandbox[kSchemaErrorFormatter] = app[kSchemaErrorFormatter]

    mirrorInstanceDecorators(sandbox, app)
  } catch {
    // Mirroring is best-effort; the sandbox load plus the explicit live
    // route/conflict checks still provide the transactional guarantees.
  }
}

function createSandbox () {
  const Fastify = require('../fastify.js')
  return Fastify({ logger: false })
}

/**
 * Wrap the sandbox routers' `on` so every inserted route record (main
 * router and encapsulated 404 routers) is captured with its finalized
 * context. The wrappers are local to the sandbox and discarded with it.
 */
function attachRouteCapture (sandbox) {
  const mainFmw = sandbox[kRouter].routerInstance
  const notFoundFmw = sandbox[kFourOhFour].router
  const records = []

  const install = (fmw, kind) => {
    const originalOn = fmw.on
    fmw.on = function capturedOn (method, path, opts, handler, store) {
      let entryIndex = null
      if (store && store.server) {
        entryIndex = store.server[ENTRY_TAG] == null ? null : store.server[ENTRY_TAG]
        if (entryIndex == null) {
          // Nested scopes inherit the tag through the prototype chain; the
          // direct own lookup above already covers the common case.
          let scope = store.server
          while (scope && entryIndex == null) {
            if (Object.prototype.hasOwnProperty.call(scope, ENTRY_TAG)) {
              entryIndex = scope[ENTRY_TAG]
              break
            }
            scope = Object.getPrototypeOf(scope)
          }
        }
      }
      records.push({
        kind,
        method,
        path,
        opts,
        handler,
        store,
        entryIndex,
        args: [method, path, opts, handler, store]
      })
      return originalOn.call(this, method, path, opts, handler, store)
    }
  }

  install(mainFmw, 'main')
  install(notFoundFmw, '404')
  return { records }
}

function copyPluginMetadata (original, wrapper) {
  const metaSymbol = Symbol.for('plugin-meta')
  const displaySymbol = Symbol.for('fastify.display-name')
  if (original[metaSymbol] != null) {
    wrapper[metaSymbol] = original[metaSymbol]
  }
  if (original[displaySymbol] != null) {
    wrapper[displaySymbol] = original[displaySymbol]
  }
  try {
    Object.defineProperty(wrapper, 'name', {
      value: original.name || 'plugin-group-entry',
      configurable: true
    })
  } catch {
    // function name is already configurable in modern Node
  }
}

/**
 * Wrap an entry plugin so its settlement and originating index are
 * observable while preserving Fastify/avvio metadata and calling style.
 */
function makeTrackedEntry (entry) {
  const tracker = { index: entry.index, status: 'pending', error: null }
  const original = entry.plugin

  const wrapper = function pluginGroupEntry (server, opts, done) {
    if (server && (typeof server === 'object' || typeof server === 'function')) {
      try {
        server[ENTRY_TAG] = entry.index
      } catch {
        // scope is frozen or a proxy; tagging is only used for reporting
      }
    }

    let settled = false
    const mark = (err) => {
      if (settled) return
      settled = true
      tracker.status = err ? 'failed' : 'fulfilled'
      tracker.error = err || null
    }
    const wrappedDone = typeof done === 'function'
      ? function trackedDone (err) {
        mark(err)
        return done(err)
      }
      : done

    let ret
    try {
      ret = original(server, opts, wrappedDone)
    } catch (err) {
      mark(err)
      if (typeof wrappedDone === 'function' && typeof original === 'function' && original.length >= 3) {
        wrappedDone(err)
        return
      }
      throw err
    }

    if (isPromiseLike(ret)) {
      ret.then(
        () => mark(null),
        (err) => mark(err)
      )
    } else if (typeof original === 'function' && original.length < 3) {
      mark(null)
    }
    return ret
  }

  copyPluginMetadata(original, wrapper)
  return { wrapper, tracker }
}

async function closeSandbox (sandbox) {
  if (!sandbox) return
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, DEFAULT_SANDBOX_CLOSE_TIMEOUT_MS)
  })
  try {
    await Promise.race([
      sandbox.close().catch(() => {}),
      timeout
    ])
  } catch {
    // The sandbox is isolated and is being discarded; close errors must not
    // affect the transaction result.
  } finally {
    clearTimeout(timer)
  }
}

// Fire-and-forget teardown for sandboxes belonging to failed/cancelled
// transactions; their cleanup is bounded inside closeSandbox.
function discardSandbox (sandbox) {
  closeSandbox(sandbox).catch(() => {})
}

/**
 * Execute the planned group inside the isolated sandbox.
 */
async function runSandbox (app, plan, order) {
  const sandbox = createSandbox()

  // Mirror the live registered-plugin names so meta.dependencies checks
  // against the existing graph resolve inside the sandbox.
  const liveRegistered = app[pluginUtils.kRegisteredPlugins]
  const sandboxRegistered = sandbox[pluginUtils.kRegisteredPlugins]
  if (Array.isArray(liveRegistered) && Array.isArray(sandboxRegistered)) {
    for (const name of liveRegistered) {
      if (typeof name === 'string' && !sandboxRegistered.includes(name)) {
        sandboxRegistered.push(name)
      }
    }
  }
  const liveChain = app[kPluginNameChain]
  if (Array.isArray(liveChain)) {
    for (const name of liveChain) {
      if (typeof name === 'string' && !sandboxRegistered.includes(name)) {
        sandboxRegistered.push(name)
      }
    }
  }

  mirrorLiveContext(sandbox, app)
  const capture = attachRouteCapture(sandbox)

  const tracked = new Map()
  for (const index of order) {
    const entry = plan.entryByIndex.get(index)
    if (!entry) continue
    const trackedEntry = makeTrackedEntry(entry)
    tracked.set(index, trackedEntry)
    const registerOptions = Object.assign({}, entry.options, {
      prefix: joinPrefix(plan.prefix, entry.prefix) || undefined
    })
    sandbox.register(trackedEntry.wrapper, registerOptions)
  }

  const readyOutcome = sandbox.ready().then(
    () => ({ kind: 'ready', err: null }),
    (err) => ({ kind: 'ready', err })
  )

  let abortOutcome
  if (plan.signal) {
    abortOutcome = new Promise(resolve => {
      if (plan.signal.aborted) {
        resolve({ kind: 'abort' })
        return
      }
      plan.signal.addEventListener('abort', () => resolve({ kind: 'abort' }), { once: true })
    })
  } else {
    abortOutcome = new Promise(() => {})
  }

  const outcome = await Promise.race([readyOutcome, abortOutcome])
  return { sandbox, capture, tracked, outcome }
}

function extractQuoted (message) {
  if (!message) return null
  const match = String(message).match(/'([^']+)'/)
  return match ? match[1] : null
}

/**
 * Turn a sandbox load error into a structured, instance-annotated conflict.
 */
function classifyLoadError (err, plan, failedIndex) {
  const entry = failedIndex != null ? plan.entryByIndex.get(failedIndex) : null
  const code = err?.code || 'FST_ERR_PLUGIN_LOAD_FAILED'
  const message = err?.message || String(err)
  let type = 'plugin-error'
  let target = null

  if (code === 'FST_ERR_DUPLICATED_ROUTE') {
    type = 'route-conflict'
    target = extractQuoted(message)
  } else if (code === 'FST_ERR_DEC_ALREADY_PRESENT') {
    type = 'decorator-conflict'
    target = extractQuoted(message)
  } else if (code === 'FST_ERR_PLUGIN_DEPENDENCY_NOT_REGISTERED') {
    type = 'dependency-conflict'
    target = extractQuoted(message)
  } else if (code === 'FST_ERR_PLUGIN_NOT_PRESENT_IN_INSTANCE') {
    type = 'decorator-dependency'
    target = extractQuoted(message)
  } else if (code === 'FST_ERR_PLUGIN_VERSION_MISMATCH') {
    type = 'version-conflict'
  } else if (code === 'AVV_ERR_PLUGIN_EXEC_TIMEOUT' || code === 'FST_ERR_PLUGIN_TIMEOUT') {
    type = 'timeout'
  } else if (code === 'AVV_ERR_ROOT_PLG_BOOTED') {
    type = 'boot-state'
  }

  return makeConflict(type, message, entry, { code, target })
}

function isRootDefault404Record (record) {
  return record.kind === '404' && (record.path === '/' || record.path === '/*')
}

/**
 * Detect collisions between validated sandbox records and the current live
 * routers before anything is merged.
 */
function findLiveConflicts (capture, app, plan) {
  const liveMain = app[kRouter].routerInstance
  const liveNotFound = app[kFourOhFour].router
  const conflicts = []
  const checked = new Set()

  for (const record of capture.records) {
    if (isRootDefault404Record(record)) continue
    const fmw = record.kind === '404' ? liveNotFound : liveMain
    const methods = Array.isArray(record.method) ? record.method : [record.method]
    const constraints = record.opts?.constraints
    for (const method of methods) {
      const dedupeKey = `${record.kind}:${method}:${record.path}:${JSON.stringify(constraints || {})}`
      if (checked.has(dedupeKey)) continue
      checked.add(dedupeKey)

      let exists = false
      try {
        exists = fmw.hasRoute(method, record.path, constraints)
      } catch {
        exists = false
      }
      if (exists) {
        const entry = record.entryIndex != null ? plan.entryByIndex.get(record.entryIndex) : null
        conflicts.push(makeConflict(
          record.kind === '404' ? 'not-found-route-conflict' : 'route-conflict',
          `Cannot publish ${record.kind === '404' ? '404 route' : 'route'} ${method} ${record.path}: ` +
            'a route with the same method and path already exists in the live plugin graph',
          entry,
          {
            code: 'FST_ERR_PLUGIN_GROUP_CONFLICT',
            target: `${method} ${record.path}`
          }
        ))
      }
    }
  }
  return conflicts
}

/**
 * Synchronously merge the captured records into the live routers. The loop
 * has no await, so it is a single atomic commit from the request loop's
 * perspective. Returns the inserted journal used for rollback.
 */
function commitRecords (capture, app) {
  const liveMain = app[kRouter].routerInstance
  const liveNotFound = app[kFourOhFour].router
  const on = {
    main: liveMain.on.bind(liveMain),
    404: liveNotFound.on.bind(liveNotFound)
  }
  const off = {
    main: liveMain.off.bind(liveMain),
    404: liveNotFound.off.bind(liveNotFound)
  }
  const inserted = []

  try {
    for (const record of capture.records) {
      if (isRootDefault404Record(record)) continue
      on[record.kind](...record.args)
      const methods = Array.isArray(record.method) ? record.method : [record.method]
      for (const method of methods) {
        inserted.push({
          kind: record.kind,
          method,
          path: record.path,
          constraints: record.opts?.constraints
        })
      }
    }
  } catch (err) {
    for (let i = inserted.length - 1; i >= 0; i--) {
      const item = inserted[i]
      try {
        off[item.kind](item.method, item.path, item.constraints)
      } catch {
        // best-effort rollback
      }
    }
    throw err
  }

  return inserted
}

class PluginGroupOperation {
  constructor (key, plan, id) {
    this.key = key
    this.plan = plan
    this.id = id
    this.settled = false
    this.result = null
    const resolvers = Promise.withResolvers()
    this.promise = resolvers.promise
    this._resolve = resolvers.resolve
  }

  complete (result) {
    this.result = result
    this.settled = true
    this._resolve(result)
  }
}

class PluginGroupManager {
  constructor (app) {
    this.app = app
    this.operations = new Map()
    this.groups = new Map()
    this.seq = 0
    this.mutex = Promise.resolve()

    // Released sandbox graphs are closed when the live instance closes, so
    // plugin onClose hooks and resources are not leaked.
    try {
      app.onClose(async () => {
        await Promise.allSettled(
          [...this.groups.values()].map(group => closeSandbox(group.sandbox))
        )
      })
    } catch {
      // The app always exposes onClose after Avvio installation.
    }
  }

  _nextCallId () {
    this.seq += 1
    return `plugin-group-call-${this.seq}`
  }

  _buildResult (status, op, plan, startedAt, details = {}) {
    const callId = details.callId || op?.id || this._nextCallId()
    const result = {
      ok: status === 'success',
      status,
      operationId: op?.id || callId,
      callId,
      key: plan?.key || null,
      group: plan?.name || null,
      fingerprint: plan?.fingerprint || null,
      published: details.published || [],
      skipped: details.skipped || [],
      conflicts: details.conflicts || [],
      error: details.error || null,
      errorCode: details.error?.code || details.conflicts?.[0]?.code || null,
      durationMs: Date.now() - startedAt,
      duplicateOf: details.duplicateOf || null,
      outcome: details.outcome || null,
      retry: (overrides) => this.load(
        plan?.source?.input,
        Object.assign({}, plan?.source?.options, { signal: undefined }, overrides)
      )
    }
    return result
  }

  _duplicateResult (callId, originating, outcome) {
    const base = outcome || originating.result
    return Object.assign({}, base, {
      ok: base?.ok === true,
      status: 'duplicate',
      operationId: callId,
      callId,
      duplicateOf: originating.id,
      outcome: base,
      retry: (overrides) => this.load(
        originating.plan.source.input,
        Object.assign({}, originating.plan.source.options, { signal: undefined }, overrides)
      )
    })
  }

  /**
   * Load a plugin group atomically. Resolves to a result object; operational
   * failures are reported via `status: 'failed'` + `conflicts`, never by
   * rejecting, so callers can branch on `result.ok` directly.
   */
  load (input, options) {
    const callId = this._nextCallId()
    let plan
    try {
      plan = normalizeGroup(input, options)
    } catch (err) {
      const startedAt = Date.now()
      const conflict = makeConflict(
        'invalid-group',
        err.message || String(err),
        null,
        { code: err.code || 'FST_ERR_PLUGIN_GROUP_INVALID' }
      )
      return Promise.resolve(this._buildResult('failed', null, {
        key: options?.key || null,
        name: options?.name || null,
        fingerprint: null,
        source: { input, options }
      }, startedAt, { callId, conflicts: [conflict], error: err }))
    }

    const key = plan.key
    const existing = this.operations.get(key)
    if (existing) {
      if (existing.settled) {
        if (existing.result && existing.result.status === 'success') {
          return Promise.resolve(this._duplicateResult(callId, existing, existing.result))
        }
        // A failed/cancelled attempt is not cached: allow a fresh retry.
        this.operations.delete(key)
      } else {
        return existing.promise.then(outcome => this._duplicateResult(callId, existing, outcome))
      }
    }

    const op = new PluginGroupOperation(key, plan, `plugin-group-op-${++this.seq}`)
    this.operations.set(key, op)

    const job = this.mutex.then(() => this._execute(op, plan))
    // Keep the serialization chain alive even if a transaction throws.
    this.mutex = job.then(() => undefined, () => undefined)

    job.then(
      result => {
        op.complete(result)
        if (result.status === 'success') {
          this.operations.set(key, op)
        } else {
          this.operations.delete(key)
        }
      },
      err => {
        const result = this._buildResult('failed', op, plan, Date.now(), {
          conflicts: [makeConflict('internal-error', err?.message || String(err), null, {
            code: err?.code || 'FST_ERR_PLUGIN_GROUP_INTERNAL'
          })],
          error: err
        })
        op.complete(result)
        this.operations.delete(key)
      }
    )

    return op.promise
  }

  async _execute (op, plan) {
    const startedAt = Date.now()

    const { conflicts: staticConflicts, order } = validatePlan(plan, this.app)
    if (staticConflicts.length > 0) {
      return this._buildResult('failed', op, plan, startedAt, { conflicts: staticConflicts })
    }

    if (plan.signal && plan.signal.aborted) {
      return this._buildResult('cancelled', op, plan, startedAt, {
        conflicts: [],
        error: plan.signal.reason || null
      })
    }

    let run
    try {
      run = await runSandbox(this.app, plan, order)
    } catch (err) {
      return this._buildResult('failed', op, plan, startedAt, {
        conflicts: [makeConflict('sandbox-error', err?.message || String(err), null, {
          code: err?.code || 'FST_ERR_PLUGIN_GROUP_SANDBOX'
        })],
        error: err
      })
    }

    if (run.outcome.kind === 'abort' || (plan.signal && plan.signal.aborted)) {
      // The sandbox is discarded on every non-publish path. Tear it down in
      // the background (bounded internally) so a plugin that never settles
      // cannot delay the distinguishable result.
      discardSandbox(run.sandbox)
      return this._buildResult('cancelled', op, plan, startedAt, {
        error: plan.signal?.reason || new Error('Plugin group load cancelled')
      })
    }

    if (run.outcome.err) {
      let failedIndex = null
      let sourceErr = run.outcome.err
      for (const [index, trackedEntry] of run.tracked) {
        if (trackedEntry.tracker.status === 'failed') {
          failedIndex = index
          if (trackedEntry.tracker.error) sourceErr = trackedEntry.tracker.error
          break
        }
      }
      const conflict = classifyLoadError(sourceErr, plan, failedIndex)
      // The sandbox is discarded on every non-publish path. Tear it down in
      // the background (bounded internally) so a plugin that never settles
      // cannot delay the distinguishable result.
      discardSandbox(run.sandbox)
      return this._buildResult('failed', op, plan, startedAt, {
        conflicts: [conflict],
        error: sourceErr
      })
    }

    const liveConflicts = findLiveConflicts(run.capture, this.app, plan)
    if (liveConflicts.length > 0) {
      // The sandbox is discarded on every non-publish path. Tear it down in
      // the background (bounded internally) so a plugin that never settles
      // cannot delay the distinguishable result.
      discardSandbox(run.sandbox)
      return this._buildResult('failed', op, plan, startedAt, { conflicts: liveConflicts })
    }

    let inserted
    try {
      inserted = commitRecords(run.capture, this.app)
    } catch (err) {
      // The sandbox is discarded on every non-publish path. Tear it down in
      // the background (bounded internally) so a plugin that never settles
      // cannot delay the distinguishable result.
      discardSandbox(run.sandbox)
      const conflict = classifyLoadError(err, plan, null)
      conflict.type = 'commit-conflict'
      return this._buildResult('failed', op, plan, startedAt, {
        conflicts: [conflict],
        error: err
      })
    }

    this.groups.set(plan.key, {
      key: plan.key,
      name: plan.name,
      sandbox: run.sandbox,
      records: run.capture.records,
      inserted
    })

    const published = plan.entries.map(entry => ({
      index: entry.index,
      name: entry.name,
      id: entry.id,
      identity: entry.identity,
      routeCount: run.capture.records.filter(record => record.entryIndex === entry.index).length
    }))
    const skipped = plan.duplicates.map(duplicate => ({
      index: duplicate.index,
      name: duplicate.name,
      identity: duplicate.identity,
      reason: 'duplicate-plugin-in-group',
      duplicateOf: duplicate.duplicateOf
    }))

    return this._buildResult('success', op, plan, startedAt, { published, skipped })
  }

  /**
   * Introspection helpers used by tests and tooling.
   */
  hasGroup (key) {
    return this.groups.has(key) || this.operations.has(key)
  }

  getGroup (key) {
    return this.groups.get(key) || null
  }
}

class PluginGroupBuilder {
  constructor (app, spec = {}) {
    this.app = app
    this.spec = Object.assign({}, spec)
    this.rawEntries = []
    this[BUILDER_TAG] = true
    this._lastHandle = null
  }

  add (plugin, options) {
    if (plugin && typeof plugin === 'object' && !Array.isArray(plugin) && typeof plugin.add !== 'function' &&
      (plugin.plugin || plugin.fn)) {
      this.rawEntries.push(plugin)
    } else {
      this.rawEntries.push({ plugin, options: options || {} })
    }
    return this
  }

  // Alias matching the common plugin vocabulary.
  use (plugin, options) {
    return this.add(plugin, options)
  }

  key (key) {
    this.spec.key = key
    return this
  }

  name (name) {
    this.spec.name = name
    return this
  }

  prefix (prefix) {
    this.spec.prefix = prefix
    return this
  }

  signal (signal) {
    this.spec.signal = signal
    return this
  }

  toGroupInput () {
    return Object.assign({}, this.spec, { plugins: this.rawEntries })
  }

  start () {
    const controller = new AbortController()
    const externalSignal = this.spec.signal
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason)
      } else {
        externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), { once: true })
      }
    }

    const promise = this.app.loadPluginGroup(this.toGroupInput(), { signal: controller.signal })
    builderHandleSeq += 1
    const handle = {
      id: `plugin-group-handle-${builderHandleSeq}`,
      promise,
      signal: controller.signal,
      cancelled: false,
      cancel (reason) {
        this.cancelled = true
        controller.abort(reason)
      }
    }
    controller.signal.addEventListener('abort', () => {
      handle.cancelled = true
    }, { once: true })
    this._lastHandle = handle
    return handle
  }

  async load (options) {
    if (options && options.signal) {
      this.spec.signal = options.signal
    }
    return this.start().promise
  }

  cancel (reason) {
    if (this._lastHandle) {
      this._lastHandle.cancel(reason)
    }
    return this
  }
}

// Sequence counter shared by builder handles is declared at the top.

function createPluginGroupManager (app) {
  return new PluginGroupManager(app)
}

function createPluginGroupBuilder (app, spec) {
  return new PluginGroupBuilder(app, spec)
}

module.exports = {
  createPluginGroupManager,
  createPluginGroupBuilder,
  normalizeGroup,
  validatePlan,
  joinPrefix,
  classifyLoadError,
  pluginIdentity
}

module.exports[kTestInternals] = {
  normalizeGroup,
  validatePlan,
  joinPrefix,
  classifyLoadError,
  pluginIdentity,
  makeConflict
}
