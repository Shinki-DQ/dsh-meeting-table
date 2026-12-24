import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDispatcher } from '../dispatcher.js'
import { openStore } from '../store.js'
import { visibleTurnFailure } from '../turn-failures.js'

const failed = (turn, message, code = 'TIMEOUT', extra = {}) => ({
  type: 'turn/end', data: { turn, reason: { kind: 'error', error: { code, message, ...extra } } },
})
const started = turn => ({ type: 'turn/start', data: { turn } })
const ended = (turn, kind) => ({ type: 'turn/end', data: { turn, reason: { kind } } })
const splice = (inserted, removedCount = 0, target = 'next-turn', outcome) => ({
  type: 'agent/inbox/spliced', data: { target, start: 0, inserted, removedCount, outcome },
})
const privateInput = id => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '私聊测试输入' }] })

function roomFixture() {
  const members = new Map()
  const batches = new Map()
  const next = new Map()
  const turns = new Map()
  const checkpoints = []
  const settled = []
  const room = {
    members, checkpoints, settled,
    bind(sessionId, version = 1) {
      const member = { id: 'member-' + sessionId, sessionId, nick: sessionId, version }
      members.set(sessionId, member)
      return member
    },
    plan(member, fields = {}) {
      const batch = {
        id: 'batch-' + (batches.size + 1), sessionId: member.sessionId, memberId: member.id, version: member.version,
        messages: [], triggers: [], reminders: [], gaps: [], roomId: 'main',
        ...fields,
      }
      batches.set(batch.id, batch)
      next.set(member.id, batch)
      return batch
    },
    tick() {},
    inflight: () => [...batches.values()].filter(batch => ['prepared', 'queued', 'uncertain'].includes(batch.status)),
    forSession: id => members.get(id),
    snapshot: () => ({ paused: false }),
    candidates: () => [...members.values()].filter(member => next.has(member.id)),
    prepare(id) {
      const batch = next.get(id)
      next.delete(id)
      batch.status = 'prepared'
      return batch
    },
    canDispatch: () => true,
    markBatch(id, state) {
      batches.get(id).status = state
      checkpoints.push(state)
    },
    trackTurn(batchId, sessionId, turn) {
      assert.ok(room.inflight().some(batch => batch.id === batchId && batch.sessionId === sessionId))
      const key = JSON.stringify([sessionId, turn])
      if (turns.has(key)) return false
      turns.set(key, { batchId, sessionId, turn, finished: false })
      checkpoints.push('tracked')
      return true
    },
    pendingTurns: () => [...turns.values()].filter(row => !row.finished),
    finishTurn(sessionId, turn, text) {
      const row = turns.get(JSON.stringify([sessionId, turn]))
      if (!row || row.finished) return null
      row.finished = true
      settled.push({ batchId: row.batchId, sessionId, turn, text })
      return row
    },
  }
  return room
}

function hostFixture(t, store = roomFixture()) {
  const bus = new EventEmitter()
  const agents = new Map()
  const logs = new Map()
  const observed = []
  const followups = []
  const resolutions = []
  const archived = []
  const hooks = {}
  const warnings = []
  function log(id) {
    if (!logs.has(id)) logs.set(id, { events: [], inheritedEventCount: 0 })
    return logs.get(id)
  }
  function append(id, event) {
    const { events } = log(id)
    const record = { ...event, seq: events.length, time: 0 }
    events.push(record)
    if (agents.has(id)) bus.emit('session/event', agents.get(id).session, record)
  }
  function attach(id) {
    const session = { id, header: { id }, get seq() { return log(id).events.length } }
    const agent = {
      id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      followup(message) {
        followups.push(id)
        this.inbox.nextTurn.push(message)
        append(id, splice([message]))
      },
    }
    agents.set(id, agent)
    return agent
  }
  function claim(agent, turn, { extras = [], admit = true, open = true } = {}) {
    const { id } = agent
    for (const message of extras) append(id, splice([message], 0, 'next-step'))
    agent.status = 'running'
    if (open) append(id, started(turn))
    const [message] = agent.inbox.nextTurn.splice(0)
    if (extras.length) append(id, splice([], extras.length, 'next-step'))
    assert.ok(message)
    append(id, splice([], 1))
    for (const item of [...extras, message]) bus.emit('agent/inbox/claimed', { agent, message: item, turn })
    if (admit) for (const item of [...extras, message]) append(id, { type: 'user/message', data: item })
    return message
  }
  const ctx = {
    on(name, listener) {
      bus.on(name, listener)
      return () => bus.off(name, listener)
    },
    agents: { get: id => agents.get(id) },
    workspaceRegistry: { archivedSessionIds: archived },
    sessionController: {
      list: async () => ({ items: [...agents.keys()].map(sessionId => ({ sessionId })) }),
      async resolveAgent(id) {
        resolutions.push(id)
        throw new Error('Test must stay passive')
      },
    },
    sessions: {
      get: id => agents.get(id)?.session,
      flush: async () => { store.checkpoints?.push('flush') },
    },
    sessionQuery: {
      async observeSession(id, { projectionMode, signal }) {
        signal.throwIfAborted()
        assert.equal(projectionMode, 'none')
        observed.push(id)
        if (hooks.beforeObserve) await hooks.beforeObserve(id)
        const { events, inheritedEventCount } = log(id)
        return { header: { id }, source: agents.has(id) ? 'live' : 'prepared', events: [...events], inheritedEventCount,
          cursor: events.length - 1,
          [Symbol.dispose]() {} }
      },
    },
    logger: { warn: message => warnings.push(message) },
  }
  function dispatcher(room = store) {
    const instance = createDispatcher(ctx, room)
    t.after(() => instance.dispose())
    return instance
  }
  function plan(id, fields) {
    const agent = attach(id)
    return { agent, batch: store.plan(store.bind(id), fields) }
  }
  t.after(() => assert.deepEqual(warnings, []))
  return { store, bus, log, append, attach, claim, dispatcher, observed, followups, resolutions, archived, hooks,
    plan, detach: id => agents.delete(id) }
}

test('copies the terminal Chat diagnostic and its rc.5 substitutions', () => {
  const message = '  上游超时。\r\n连接将在下一次请求时重建。  '
  assert.equal(visibleTurnFailure(failed(1, message, 'TIMEOUT', {
    cause: { response: 'private-body' }, stack: 'private-stack', requestId: 'private-id',
  })), message)
  for (const [code, expected] of [
    ['QUOTA', '当前请求的额度已用尽'],
    ['ACCOUNT_QUOTA', '当前请求的额度已用尽'],
    ['AUTH', 'API 密钥无效'],
    ['ACCOUNT_SIGN_IN_REQUIRED', '请先登录 DeepSeek，并确认请求地址支持账号认证。'],
  ]) assert.equal(visibleTurnFailure(failed(1, 'provider-debug-secret', code)), expected)
  for (const kind of ['completed', 'aborted', 'interrupted', 'blocked', 'forked', 'max-tokens']) {
    assert.equal(visibleTurnFailure(ended(1, kind)), null)
  }
  assert.equal(visibleTurnFailure(failed(1, 'cancelled during request', 'ABORTED')), null)
  assert.match(visibleTurnFailure(failed(1, { raw: 'never stringify' })), /此轮最终失败/)
  assert.match(visibleTurnFailure(failed(1, 'First line\n' + 'x'.repeat(32769))), /^First line\n［报错原文较长/)
  assert.doesNotMatch(visibleTurnFailure(failed(1, 'x'.repeat(32769))), /x/)
})

test('masks credentials in headers, URLs, nested values, and multiline diagnostics', () => {
  const message = [
    'Upstream timed out.',
    'endpoint https://login-au:p(a)%40ss@[2001:db8::1]/path?%2561pi_key=query-one&mode=live&X-Amz-Signature=query-two',
    'redirect https://example.test/?next=https%3A%2F%2Fu%3Apw%40inner.test&keep=yes',
    'credentials: {"pass":"nested-one", "array":[{"token":"nested-two"}]}',
    'options: ' + JSON.stringify({ api_token: 'encoded-one', status: 504, ref: 'valid' }),
    'escaped: ' + JSON.stringify(JSON.stringify({ accessToken: 'encoded-two', status: 503 })),
    'Key value: apiKey=plain-one token=plain-two; state=ok',
    'Authorization: Bearer header-one',
    'Cookie: one=header-two; two=header-three',
    'Got Bearer standalone-one',
    'password=plain-three]plain-four',
    'client_secret=[plain-five]plain-six',
    'api_key: |-',
    '  multi-one',
    '  multi-two',
    'password: "multi-three',
    'multi-four"',
    '-----BEGIN PRIVATE KEY-----',
    'pem-one',
    '-----END PRIVATE KEY-----',
    'retry after 30 s',
  ].join('\n')
  const safe = visibleTurnFailure(failed(1, message))
  assert.match(safe, /^Upstream timed out\.\n/)
  assert.match(safe, /@\[2001:db8::1\]\/path\?%2561pi_key=\[已遮盖\]&mode=live&X-Amz-Signature=\[已遮盖\]/)
  assert.match(safe, /&keep=yes/)
  assert.match(safe, /"status":504,"ref":"valid"/)
  assert.match(safe, /state=ok/)
  assert.match(safe, /\nretry after 30 s$/)
  assert.doesNotMatch(safe, /login-au|p\(a\)%40ss|query-(one|two)|inner\.test|nested-(one|two)|encoded-(one|two)|plain-|header-(one|two|three)|standalone-one|multi-(one|two|three|four)|pem-one/)
})

test('masks provider echoes of unprefixed credentials and preserves surrounding prose', () => {
  const value = 'fixture.5fa78c2b+9d8f=='
  for (const [message, expected] of [
    [`401. Your API key is ${value}. Check your settings.`,
      '401. Your API key is [已遮盖]. Check your settings.'],
    [`The API key you supplied was '${value}'; HTTP 403.`,
      "The API key you supplied was '[已遮盖]'; HTTP 403."],
    [`The "API key" is "${value}". Please retry.`,
      'The "API key" is "[已遮盖]". Please retry.'],
    [`Token "${value}" was rejected. Retry later.`,
      'Token "[已遮盖]" was rejected. Retry later.'],
    [`Incorrect API key provided: ${value}. You can find your API key in Settings.`,
      'Incorrect API key provided: [已遮盖]. You can find your API key in Settings.'],
    [`Incorrect API key provided ${value}; status 401.`,
      'Incorrect API key provided [已遮盖]; status 401.'],
    ['OPENAI_API_KEY is fixture?a=alpha&b=beta. Status 401.',
      'OPENAI_API_KEY is [已遮盖]. Status 401.'],
    [`{"message":"Incorrect API key provided: ${value}","status":401}`,
      '{"message":"Incorrect API key provided: [已遮盖]","status":401}'],
    [`拒绝访问，提供的 API 密钥为${value}，请检查配置。`,
      '拒绝访问，提供的 API 密钥为[已遮盖]，请检查配置。'],
    [`API key 是：『${value}』。详情见控制台。`,
      'API key 是：『[已遮盖]』。详情见控制台。'],
    [`API 密钥“${value}”无效，状态码 401。`,
      'API 密钥“[已遮盖]”无效，状态码 401。'],
    ['The access token was ```\nfixture value on two\nlines```. Retry later.',
      'The access token was ```[已遮盖]```. Retry later.'],
    ['Your API key is unknown value pieces; retry in 30 s.\nStatus remains 401.',
      'Your API key is [已遮盖]; retry in 30 s.\nStatus remains 401.'],
    ['password=fixture phrase, fixture continuation', 'password=[已遮盖]'],
    ['The API key was not provided. API 密钥是无效的。', 'The API key was not provided. API 密钥是无效的。'],
    ['Incorrect API key provided. Check the configured API key.', 'Incorrect API key provided. Check the configured API key.'],
  ]) assert.equal(visibleTurnFailure(failed(1, message)), expected, message)
})

test('limits private dumps and clipped fields to safe diagnostic text', () => {
  assert.equal(visibleTurnFailure(failed(1, '上游失败。原始响应为：{"echo":"fixture-private"}。状态 502。')),
    '上游失败。原始响应为：[已遮盖]。状态 502。')
  assert.equal(visibleTurnFailure(failed(1, 'Gateway failed. Raw provider response was fixture-private\nfixture-tail')),
    'Gateway failed. Raw provider response was [已遮盖]')
  assert.equal(visibleTurnFailure(failed(1, 'Gateway failed. Raw response from upstream: {"echo":"fixture-private"}. Retry later.')),
    'Gateway failed. Raw response from upstream: [已遮盖]. Retry later.')
  assert.equal(visibleTurnFailure(failed(1, '认证失败。私聊输入是『fixture-private』。请重新认证。')),
    '认证失败。私聊输入是『[已遮盖]』。请重新认证。')

  const hint = '［报错原文较长，完整内容请在成员会话中查看。］'
  const long = 'x'.repeat(33_000)
  for (const [fragment, expected] of [
    [`API key was “fixture-secret\nfixture-continuation\n${long}”`, 'API key was [已遮盖]'],
    [`raw response: {\n"providerEcho":"fixture-private",\n"unknown":"${long}"\n}`, 'raw response: [已遮盖]'],
    [`Diagnostic details: {\n"opaque":"fixture-private",\n"more":"${long}"\n}`, 'Diagnostic details: [已遮盖]'],
    [`Details: |-\n  fixture-private\n  ${long}`, 'Details: |-\n[已遮盖]'],
  ]) assert.equal(visibleTurnFailure(failed(1, 'Gateway failed.\n' + fragment)), 'Gateway failed.\n' + expected + '\n' + hint)
})

test('removes embedded input, reasoning, stack traces, and HTTP response payloads', () => {
  const safe = visibleTurnFailure(failed(1, [
    'Gateway failed: {"input":{"text":"private-one"},"reasoning_content":"private-two","status":504}',
    '    at fn (C:/private/stack.js:12:3)',
    'private-three',
  ].join('\n')))
  assert.match(safe, /^Gateway failed:/)
  assert.match(safe, /"status":504/)
  assert.doesNotMatch(safe, /private|stack\.js/)
  assert.equal(visibleTurnFailure(failed(1, 'HTTP/1.1 502 Bad Gateway {"opaque":"private-body"}')), 'HTTP/1.1 502 Bad Gateway [已遮盖]')
  assert.equal(visibleTurnFailure(failed(1, 'Backend error\nraw response: private-body\nprivate-tail')), 'Backend error\nraw response: [已遮盖]')
})

test('notifies once for the exact live session and turn after a durable claim', async t => {
  const h = hostFixture(t)
  const { agent, batch } = h.plan('group')
  h.attach('other')
  const d = h.dispatcher()
  await d.start()
  const [message] = agent.inbox.nextTurn
  h.bus.emit('agent/inbox/claimed', { agent: { ...agent }, message, turn: 12 })
  h.claim(agent, 12, { extras: [{ id: 'ctx', role: 'user', source: { kind: 'runtime-context' } }] })
  await d.kick()
  assert.deepEqual(h.store.checkpoints, ['flush', 'queued', 'flush', 'tracked', 'claimed'])
  h.append(agent.id, { type: 'llm/retry', data: { turn: 12, failure: { message: 'intermediate error' } } })
  h.bus.emit('agent/error', { agent, turn: 12, error: new Error('raw throw') })
  h.append('other', started(12))
  h.append('other', failed(12, 'another session'))
  h.bus.emit('session/event', { id: agent.id }, failed(12, 'forged session'))
  await d.kick()
  assert.equal(h.store.settled.length, 0)
  const final = failed(12, 'Provider timed out. API key: sample-secret', 'TIMEOUT', { stack: 'internal' })
  h.append(agent.id, final)
  h.bus.emit('session/event', agent.session, final)
  await d.kick()
  await d.kick()
  assert.deepEqual(h.store.settled, [{ batchId: batch.id, sessionId: agent.id, turn: 12, text: 'Provider timed out. API key: [已遮盖]' }])
  assert.ok(h.observed.every(id => id === agent.id))
})

test('settles successful retries, cancellation, interruption, and private co-claims without publishing', async t => {
  const h = hostFixture(t)
  const successful = h.plan('retry').agent
  const cancelled = h.plan('cancelled').agent
  const interrupted = h.plan('interrupted').agent
  const mixedBeforeStep = h.plan('mixed-before-step').agent
  const mixedSteered = h.plan('mixed-steered').agent
  const privateOnly = h.attach('private-only')
  h.store.bind(privateOnly.id)
  const d = h.dispatcher()
  await d.start()
  for (const agent of [successful, cancelled, interrupted, mixedSteered]) h.claim(agent, 1)
  h.claim(mixedBeforeStep, 1, { extras: [privateInput('unadmitted')], admit: false })
  const steer = privateInput('steer')
  h.append(mixedSteered.id, splice([steer], 0, 'next-step'))
  h.append(mixedSteered.id, splice([], 1, 'next-step'))
  h.bus.emit('agent/inbox/claimed', { agent: mixedSteered, message: steer, turn: 1 })
  h.append(successful.id, { type: 'llm/retry', data: { turn: 1, failure: { message: 'transient' } } })
  h.append(successful.id, ended(1, 'completed'))
  h.append(cancelled.id, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  h.append(interrupted.id, ended(1, 'interrupted'))
  h.append(mixedBeforeStep.id, failed(1, 'must withhold pre-step failure'))
  h.append(mixedSteered.id, failed(1, 'must withhold steering failure'))
  h.append(privateOnly.id, started(1))
  h.append(privateOnly.id, { type: 'user/message', data: privateInput('direct') })
  h.append(privateOnly.id, failed(1, 'must withhold private failure'))
  await d.kick()
  assert.deepEqual(h.store.settled.map(row => row.text), [null, null, null, null, null])
  assert.deepEqual(h.store.pendingTurns(), [])
  assert.ok(!h.observed.includes(privateOnly.id))
})

test('reload records a claim before first reconciliation and later recovers a finished cold turn', async t => {
  const h = hostFixture(t)
  const { agent, batch } = h.plan('reloaded', { triggers: ['trigger-id'] })
  const first = h.dispatcher()
  await first.start()
  await first.dispose()
  const second = h.dispatcher()
  const startedAgain = second.start()
  h.claim(agent, 3, { admit: false })
  await startedAgain
  assert.equal(h.store.pendingTurns()[0].turn, 3)
  await second.dispose()
  h.detach(agent.id)
  h.append(agent.id, failed(3, 'Final after plugin unload'))
  h.append(agent.id, started(4))
  h.append(agent.id, { type: 'user/message', data: privateInput('later') })
  h.append(agent.id, failed(4, 'A later private error'))
  await h.dispatcher().start()
  assert.deepEqual(h.store.settled, [{ batchId: batch.id, sessionId: agent.id, turn: 3, text: 'Final after plugin unload' }])
})

test('SQLite reopen settles a stored claim once without spending a wake or resolving a wait', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'meeting-turn-failure-'))
  const path = join(dir, 'room.sqlite')
  let room = openStore(path)
  let dispatcher
  try {
    const h = hostFixture(t, room)
    const agent = h.attach('fixture')
    const member = room.bind({ sessionId: agent.id, nick: '甲' })
    const trigger = room.send(room.humanId, {
      requestId: 'mention', text: '请核对', mentions: [member.id], wait: { targetId: member.id, minutes: 5 },
    })
    dispatcher = h.dispatcher()
    await dispatcher.start()
    h.claim(agent, 1)
    await dispatcher.kick()
    const [pending] = room.pendingTurns()
    assert.equal(pending.turn, 1)
    const before = room.snapshot(room.humanId)
    await dispatcher.dispose()
    room.close()
    h.detach(agent.id)
    h.append(agent.id, failed(1, 'Quota fallback must stay private', 'QUOTA'))

    room = openStore(path)
    dispatcher = h.dispatcher(room)
    await dispatcher.start()
    const after = room.snapshot(room.humanId)
    assert.equal(after.latestSeq, trigger.seq + 1)
    assert.equal(after.budget, before.budget)
    assert.deepEqual(after.reminders, before.reminders)
    assert.deepEqual(room.candidates(), [])
    assert.deepEqual(room.pendingTurns(), [])
    const notice = after.messages.at(-1)
    assert.equal(notice.kind, 'system')
    assert.equal(notice.text, '当前请求的额度已用尽')
    assert.deepEqual(notice.system, {
      batchId: pending.batchId, turn: 1, memberId: member.id, memberNick: member.nick, triggerIds: [trigger.id],
    })
    await dispatcher.dispose()
    room.close()

    room = openStore(path)
    dispatcher = h.dispatcher(room)
    await dispatcher.start()
    assert.deepEqual(room.snapshot(room.humanId).messages.filter(message => message.kind === 'system'), [notice])
  } finally {
    await dispatcher?.dispose()
    room.close()
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { unlinkSync(path + suffix) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    rmdirSync(dir)
  }
})

test('SQLite reopen retries a failed observation passively and respects confirmation during the read', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const dir = mkdtempSync(join(tmpdir(), 'meeting-observation-retry-'))
  const path = join(dir, 'room.sqlite')
  let room = openStore(path)
  let dispatcher
  try {
    const h = hostFixture(t, room)
    const recovered = h.attach('recovered')
    const confirmed = h.attach('confirmed')
    const members = [recovered, confirmed].map(agent => room.bind({ sessionId: agent.id, nick: agent.id }))
    const trigger = room.send(room.humanId, {
      requestId: 'transient-observation', text: '测试', mentions: members.map(member => member.id),
      wait: { targetId: members[0].id, minutes: 5 },
    })
    dispatcher = h.dispatcher()
    await dispatcher.start()
    await dispatcher.dispose()
    const before = room.snapshot(room.humanId)
    assert.deepEqual(h.followups, ['recovered', 'confirmed'])
    room.close()
    for (const agent of [recovered, confirmed]) {
      h.claim(agent, 1, { admit: false })
      h.detach(agent.id)
      h.append(agent.id, failed(1, 'Synthetic final error for ' + agent.id))
    }

    room = openStore(path)
    const attempts = new Map()
    h.hooks.beforeObserve = id => {
      const count = (attempts.get(id) ?? 0) + 1
      attempts.set(id, count)
      if (count === 1) throw new Error('synthetic temporary observation failure')
      if (id === 'confirmed') room.admin({ action: 'confirm', memberId: members[1].id, decision: 'drop' })
    }
    dispatcher = h.dispatcher(room)
    await dispatcher.start()
    assert.deepEqual(room.inflight().map(batch => batch.status), ['uncertain', 'uncertain'])
    assert.deepEqual(room.pendingTurns(), [])
    assert.equal(room.snapshot(room.humanId).latestSeq, trigger.seq)
    t.mock.timers.tick(999)
    await dispatcher.kick()
    assert.deepEqual(h.observed, ['recovered', 'confirmed'])
    t.mock.timers.tick(1)
    await dispatcher.kick()
    await dispatcher.kick()

    const after = room.snapshot(room.humanId)
    assert.equal(after.budget, before.budget)
    assert.deepEqual(after.reminders, before.reminders)
    assert.deepEqual(room.inflight(), [])
    assert.deepEqual(room.pendingTurns(), [])
    assert.deepEqual(room.candidates(), [])
    assert.deepEqual(h.observed, ['recovered', 'confirmed', 'recovered', 'confirmed'])
    assert.deepEqual(h.followups, ['recovered', 'confirmed'])
    assert.deepEqual(h.resolutions, [])
    assert.deepEqual(after.messages.filter(message => message.kind === 'system').map(({ text, system }) => ({
      text, memberId: system.memberId, triggerIds: system.triggerIds,
    })), [{ text: 'Synthetic final error for recovered', memberId: members[0].id, triggerIds: [trigger.id] }])
  } finally {
    await dispatcher?.dispose()
    room.close()
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { unlinkSync(path + suffix) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    rmdirSync(dir)
  }
})

test('backs off and bounds unavailable recovery reads and stops at a rebind, archive, or stable cut', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const firstReadAt = Date.now()
  const h = hostFixture(t)
  const ids = ['exhausted', 'rebound', 'archived', 'no-proof']
  for (const id of ids) {
    const member = h.store.bind(id)
    h.store.plan(member)
    const batch = h.store.prepare(member.id)
    h.store.markBatch(batch.id, 'uncertain')
  }
  const reads = []
  h.hooks.beforeObserve = id => {
    reads.push([id, Date.now() - firstReadAt])
    if (id !== 'no-proof') throw new Error('synthetic unavailable cut')
  }
  const dispatcher = h.dispatcher()
  await dispatcher.start()
  h.store.bind('rebound', 2)
  h.archived.push('archived')
  for (const ms of [999, 1, 1_999, 1, 3_999, 1, 10_000]) {
    t.mock.timers.tick(ms)
    await dispatcher.kick()
  }
  assert.deepEqual(reads, [
    ...ids.map(id => [id, 0]), ['exhausted', 1000], ['exhausted', 3000], ['exhausted', 7000],
  ])
  assert.deepEqual(h.store.inflight().map(batch => batch.status), ids.map(() => 'uncertain'))
  assert.deepEqual(h.store.settled, [])
  assert.deepEqual(h.followups, [])
  assert.deepEqual(h.resolutions, [])
})

test('rebuilds missing claim receipts from owned log splices and rejects stale bindings and inherited turns', async t => {
  const h = hostFixture(t)
  const cold = h.plan('cold')
  const inherited = h.plan('inherited')
  const stale = h.plan('stale')
  const first = h.dispatcher()
  await first.start()
  h.claim(stale.agent, 2)
  await first.kick()
  await first.dispose()
  for (const { agent } of [cold, inherited, stale]) h.detach(agent.id)
  for (const { agent } of [cold, inherited]) {
    h.append(agent.id, started(2))
    h.append(agent.id, splice([], 1))
    h.append(agent.id, failed(2, 'Recovered terminal diagnostic'))
  }
  h.log(inherited.agent.id).inheritedEventCount = h.log(inherited.agent.id).events.length
  h.store.bind(stale.agent.id, 2)
  h.append(stale.agent.id, failed(2, 'Old member diagnostic'))
  await h.dispatcher().start()
  assert.deepEqual(h.store.settled.toSorted((a, b) => a.sessionId.localeCompare(b.sessionId)), [
    { batchId: cold.batch.id, sessionId: cold.agent.id, turn: 2, text: 'Recovered terminal diagnostic' },
    { batchId: stale.batch.id, sessionId: stale.agent.id, turn: 2, text: null },
  ])
  assert.equal(inherited.batch.status, 'uncertain')
})

test('notice exposes only attachment metadata and reply targets for directly named triggers', async t => {
  const h = hostFixture(t)
  const recipient = 'member-notice'
  const img = { id: 'image', name: 'diagram.png', mime: 'image/png', size: 64, kind: 'image',
    src: '/private/src.png', source: { path: '/private/source.png' }, bytes: 'private bytes', data: 'private data' }
  const direct = { id: 'a', seq: 2, authorId: 'original-author', nick: '作者', text: '点名', mentions: [recipient], all: false, attachments: [img] }
  const broad = { id: 'b', seq: 3, authorId: 'other', nick: '全体', mentions: [recipient], all: true }
  const normal = { id: 'c', seq: 4, authorId: 'other', nick: '普通', mentions: [], all: false }
  const prior = { ...direct, id: 'prior', seq: 1 }
  const { agent } = h.plan('notice', { messages: [prior, normal, broad], triggers: [direct, broad, normal] })
  await h.dispatcher().start()
  const [{ text }] = agent.inbox.nextTurn[0].content
  const data = JSON.parse(text.split('\n\n').at(-1))
  assert.deepEqual(data.triggeredBy, ['a', 'b', 'c'])
  assert.deepEqual(data.replyTargets, [{ messageId: 'a', authorId: 'original-author', nick: '作者' }, { messageId: 'b', authorId: 'other', nick: '全体' }])
  assert.deepEqual(data.messages.map(message => message.id), ['prior', 'a', 'b', 'c'])
  assert.deepEqual(data.messages[1].attachments, [{ id: 'image', name: 'diagram.png', mime: 'image/png', size: 64, kind: 'image' }])
  assert.doesNotMatch(text, /\/private\/|private bytes|private data/)
  assert.match(text, /meeting_send\(\{replyTo,text\}\).*mentions:\[\].*mentions:\[他人\].*普通引用.*meeting_attachment\(\{id\}\)/)
})

const desktop = Boolean(process.versions.electron && process.env.DSH_INSTALL_DIR)
test('bundled Desktop Agent and SessionQuery deliver the real claim and final error shapes', { skip: !desktop }, async t => {
  const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = installed('@deepseek-ai/cordis')
  const { LlmAdapter, LlmError, createUserMessage } = installed('@deepseek-ai/dsh-llm')
  const { SessionQueryEngine } = installed('@deepseek-ai/dsh-session-query')
  const ctx = new Context()
  const room = openStore(':memory:')
  const id = 'meeting-turn-qa-fixture'
  const member = room.bind({ sessionId: id, nick: '测试成员' })
  const trigger = room.send(room.humanId, { requestId: 'test-wake', text: '测试通知', mentions: [member.id] })
  let handle
  let dispatcher
  t.after(async () => {
    await dispatcher?.dispose()
    await handle?.dispose()
    await ctx.fiber.dispose()
    room.close()
  })
  const modern = (() => {
    try { installed.resolve('@deepseek-ai/dsh-tool-registry-native'); return true }
    catch (error) { if (error.code === 'MODULE_NOT_FOUND') return false; throw error }
  })()
  for (const name of ['dsh-llm', ...(modern ? ['dsh-session-store', 'dsh-session-data-persisted'] : ['dsh-session']), 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native', 'dsh-agent-loop']) {
    const plugin = installed('@deepseek-ai/' + name)
    await ctx.plugin(plugin.default ?? plugin, {})
  }
  await ctx.plugin(SessionQueryEngine, {})
  class TimeoutModel extends LlmAdapter {
    async *stream() {
      throw new LlmError('Fixture timeout. x-api-key=synthetic-private-key', 'TIMEOUT', { cause: new Error('provider response body') })
    }
  }
  ctx.llm.registerAdapter(['meeting-failure-qa'], new TimeoutModel())
  handle = await ctx.agents.create({ sessionId: id, agentOptions: { provider: 'meeting-failure-qa', model: 'fixture' } })
  dispatcher = createDispatcher({
    agents: ctx.agents, sessions: ctx.sessions, sessionQuery: ctx.sessionQuery,
    workspaceRegistry: { archivedSessionIds: [] }, on: (name, listener) => ctx.on(name, listener),
    sessionController: { list: async () => ({ items: [{ sessionId: id }] }) },
  }, room)
  await dispatcher.start()
  await handle.agent.whenIdle()
  await dispatcher.kick()
  const notices = () => room.snapshot(room.humanId).messages.filter(message => message.kind === 'system')
  const [notice] = notices()
  assert.equal(notice.text, 'Fixture timeout. x-api-key=[已遮盖]')
  assert.deepEqual(notice.system.triggerIds, [trigger.id])
  assert.equal(notice.system.turn, 1)
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'isolated direct input' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  await dispatcher.kick()
  assert.deepEqual(notices(), [notice])
})
