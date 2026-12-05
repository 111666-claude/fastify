'use strict'

const { kReplyTerminal } = require('./symbols')

/**
 * Mark the request lifecycle attached to `reply` as terminal.
 *
 * A request has exactly one terminal outcome: a hook short-circuiting with
 * `reply.send`, an error routed through the unified error handler, or the
 * normal handler result. The first transition wins; every later stage/callback
 * observes the terminal state and must not advance the hook chains again.
 *
 * Note that this only gates the pre-response hook chains. The actual bytes are
 * still guarded by `reply.sent` (hijacked or `raw.writableEnded`) and
 * `raw.headersSent`, so an already transmitted response can never be rewritten.
 *
 * @param {import('./reply')} reply
 * @returns {boolean} `true` when this call performed the terminal transition
 */
function markRequestTerminal (reply) {
  if (reply[kReplyTerminal] === true) {
    return false
  }
  reply[kReplyTerminal] = true
  return true
}

/**
 * @param {import('./reply')} reply
 * @returns {boolean}
 */
function isRequestTerminal (reply) {
  return reply[kReplyTerminal] === true
}

module.exports = {
  markRequestTerminal,
  isRequestTerminal
}
