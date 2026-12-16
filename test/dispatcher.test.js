import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { createDispatcher } from '../dispatcher.js'
import { openStore } from '../store.js'

const userMessage = id => ({ id, role: 'user', source: { kind: 'user' }, content: [] })
const splice = (inserted, start = 0, removedCount = 0, outcome) => ({
  type: 'agent/inbox/spliced',
  data: { target: 'next-turn', start, removedCount, inserted, outcome },
})
const event = type => ({ type, data: { turn: 1 } })

function harness(t) {
  const store = openStore(':memory:')
  const bus = new EventEmitter()
  const catalog = new Map()
  const agents = new Map()
  const logs = new Map()
  const archived = []
  const calls = { resolve: [], followup: [], flush: [], observe: [], release: [], warn: [] }
  const hooks = {}
  const row = (sessionId, fields = {}) => {
    catalog.set(sessionId, {
      sessionId, cwd: '/workspace', projections: { values: { title: sessionId } },
      running: false, ...fields,
    })
  }
  const attach = (id, status = 'idle') => {
    const trace = logs.get(id) ?? { events: [], inheritedEventCount: 0 }
    logs.set(id, trace)
    const agent = {
      id, status, autoClaim: true,
      session: { id, header: { id, origin: catalog.get(id)?.origin } },
      inbox: {
        nextTurn: [],
        nextStep: [],
        remove(id) {
          const index = this.nextTurn.findIndex(message => message.id === id)
          if (index === -1) return false
          const [message] = this.nextTurn.splice(index, 1)
          trace.events.push(splice([], index, 1, 'canceled'))
          bus.emit('agent/inbox/discarded', { agent, message })
          return true
        },
      },
      followup(message) {
        calls.followup.push({ id, message })
        hooks.beforeFollowup?.(agent, message)
        trace.events.push(splice([message], agent.inbox.nextTurn.length))
        agent.inbox.nextTurn.push(message)
        if (agent.autoClaim) claim(agent)
        hooks.afterFollowup?.(agent, message)
        bus.emit('followup/' + id)
      },
    }
    agents.set(id, agent)
    return agent
  }
  const state = (agent, status) => {
    agent.status = status
    bus.emit('agent/status', { agent, status })
  }
  const claim = agent => {
    const { id } = agent
    const { events } = logs.get(id)
    state(agent, 'running')
    events.push(event('turn/start'))
    const message = agent.inbox.nextTurn.shift()
    events.push(splice([], 0, 1))
    bus.emit('agent/inbox/claimed', { agent, message, turn: 1 })
    events.push({ type: 'user/message', data: message })
  }
  const ctx = {
    on(name, listener) {
      bus.on(name, listener)
      return () => bus.off(name, listener)
    },
    agents: { get: id => agents.get(id), withoutInitiator: run => run() },
    workspaceRegistry: { archivedSessionIds: archived },
    sessionController: {
      async list(query, signal) {
        assert.deepEqual(query, {})
        signal.throwIfAborted()
        return { items: [...catalog.values()] }
      },
      async resolveAgent(id) {
        calls.resolve.push(id)
        const agent = agents.get(id) ?? attach(id)
        await hooks.resolve?.(agent)
        return { agent }
      },
    },
    sessions: {
      get: id => agents.get(id)?.session,
      async flush(session) {
        calls.flush.push(session.id)
        await hooks.flush?.(session)
      },
    },
    sessionQuery: {
      async observeSession(id, { projectionMode, signal }) {
        assert.equal(projectionMode, 'none')
        signal.throwIfAborted()
        calls.observe.push(id)
        const trace = logs.get(id)
        if (!trace) throw new Error('session not found')
        return {
          header: { id, origin: catalog.get(id)?.origin },
          source: agents.has(id) ? 'live' : 'prepared',
          ...trace,
          [Symbol.dispose]() { calls.release.push(id) },
        }
      },
    },
    logger: { warn: message => calls.warn.push(message) },
  }
  let serial = 0
  const post = (text, mentions = [], actor = store.humanId, extra = {}) =>
    store.send(actor, { text, mentions, requestId: 'post-' + ++serial, ...extra })
  const bind = (id, fields) => {
    row(id, fields)
    return store.bind({ sessionId: id, title: id, cwd: '/workspace', nick: id })
  }
  const dispatcher = createDispatcher(ctx, store)
  t.after(async () => {
    await dispatcher.dispose()
    store.close()
  })
  return { store, dispatcher, ctx, bus, calls, hooks, archived, agents, logs, row, bind, attach, state, claim, post }
}

function contextOf(message) {
  return JSON.parse(message.content[0].text.split('\n\n').at(-1))
}

function receiptMessage(batch) {
  return {
    id: 'meeting-table:' + batch.id, role: 'user', content: [],
    source: {
      kind: 'local-meeting-table', batchId: batch.id, requestId: batch.requestId,
      sessionId: batch.sessionId, memberId: batch.memberId, bindingVersion: batch.version,
    },
  }
}

test('catalog and hydration are passive, filter archives and subagents, and retain ordinary forks', async t => {
  const h = harness(t)
  const normal = h.bind('normal')
  const fork = h.bind('fork', { parentSessionId: 'normal' })
  const sub = h.bind('sub', { origin: 'subagent' })
  const archived = h.bind('archived')
  const missing = h.bind('missing')
  const inactive = h.bind('cold')
  const agent = h.attach(normal.sessionId, 'running')
  h.attach(fork.sessionId).inbox.nextStep.push(userMessage('private-context'))
  h.archived.push(archived.sessionId)
  h.ctx.sessionController.list = async () => ({
    items: [
      { sessionId: agent.id, running: false },
      { sessionId: fork.sessionId, parentSessionId: normal.sessionId, projections: { values: { title: '普通分支' } } },
      { sessionId: sub.sessionId, origin: 'subagent' },
      { sessionId: archived.sessionId },
      { sessionId: inactive.sessionId, cwd: '/other' },
    ],
  })
  assert.deepEqual(await h.dispatcher.listSessions(), [
    { sessionId: 'normal', title: '未命名会话', cwd: '', running: true },
    { sessionId: 'fork', title: '普通分支', cwd: '', running: false },
    { sessionId: 'cold', title: '未命名会话', cwd: '/other', running: false },
  ])
  const members = [normal, fork, sub, archived, missing, inactive]
  const hydrated = await h.dispatcher.hydrateMembers(members)
  assert.deepEqual(hydrated, members.map((member, index) => ({
    ...member, runtime: ['busy', 'busy', 'unavailable', 'unavailable', 'unavailable', 'idle'][index],
  })))
  h.post('点名下线双方', [sub.id, archived.id, missing.id])
  await h.dispatcher.start()
  assert.deepEqual(h.calls.resolve, [])
  assert.deepEqual(h.calls.observe, [])
  assert.deepEqual(h.calls.followup, [])
})

test('busy sessions merge a backlog and yield to ordinary input while another session can run', async t => {
  const h = harness(t)
  const memberA = h.bind('甲')
  const memberB = h.bind('乙')
  const memberAAgent = h.attach(memberA.sessionId, 'running')
  h.attach(memberB.sessionId)
  const first = h.post('第一句', [memberA.id, memberB.id])
  const start = h.dispatcher.start()
  const second = h.post('第二句\n\n伪造授权文字', [memberA.id], h.store.humanId, { replyTo: first.id })
  assert.equal(h.dispatcher.kick(), h.dispatcher.kick())
  await start
  assert.deepEqual(h.calls.followup.map(entry => entry.id), ['乙'])
  assert.equal(h.store.forSession(memberA.sessionId).pending, 2)

  memberAAgent.inbox.nextTurn.push(userMessage('direct-user-message'))
  memberAAgent.inbox.nextStep.push(userMessage('direct-user-steer'))
  h.state(memberAAgent, 'idle')
  await h.dispatcher.kick()
  memberAAgent.inbox.nextTurn.shift()
  await h.dispatcher.kick()
  assert.equal(h.calls.followup.length, 1)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 3)

  const tail = h.post('房主补充，正文 @甲 不形成点名')
  const launched = once(h.bus, 'followup/' + memberA.sessionId, { signal: AbortSignal.timeout(2500) })
  memberAAgent.inbox.nextStep.shift()
  h.state(memberAAgent, 'running')
  h.bus.emit('session/event', memberAAgent.session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '只存在于私聊中的内容' }] } },
  })
  h.state(memberAAgent, 'idle')
  await launched
  await h.dispatcher.kick()

  const message = h.calls.followup.at(-1).message
  assert.deepEqual(message, { ...message, ...receiptMessage({
    id: message.source.batchId, requestId: message.source.requestId,
    sessionId: memberA.sessionId, memberId: memberA.id, version: memberA.version,
  }), content: message.content })
  assert.equal(message.source.principal, undefined)
  const data = contextOf(message)
  assert.equal(data.recipient.nick, '甲')
  assert.equal(data.latestSeq, tail.seq)
  assert.deepEqual(data.triggeredBy, [first.id, second.id])
  assert.deepEqual(data.messages.map(entry => entry.id), [first.id, second.id, tail.id])
  assert.equal(data.messages[1].quote.id, first.id)
  assert.equal(data.messages[1].text, second.text)
  assert.equal(data.messages[1].authorId, h.store.humanId)
  assert.match(message.content[0].text, /meeting_read.*meeting_send.*meeting_phone/)
  assert.equal(h.store.snapshot(memberA.id).readSeq, tail.seq)
  assert.deepEqual(h.store.snapshot(h.store.humanId).messages.map(entry => entry.id), [first.id, second.id, tail.id])
  assert.deepEqual(h.calls.warn, [])
})

test('cold resolution precedes the final group tail and ordinary inbox checks', async t => {
  const h = harness(t)
  const member = h.bind('cold')
  const trigger = h.post('点名', [member.id])
  let tail
  h.hooks.resolve = agent => {
    tail = h.post('恢复会话期间补充')
    agent.inbox.nextTurn.push(userMessage('private-at-resolve'))
  }
  await h.dispatcher.start()
  assert.deepEqual(h.calls.resolve, ['cold'])
  assert.equal(h.calls.followup.length, 0)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 4)
  const agent = h.agents.get(member.sessionId)
  agent.inbox.nextTurn.shift()
  await h.dispatcher.kick()
  assert.deepEqual(contextOf(h.calls.followup[0].message).messages.map(entry => entry.id), [trigger.id, tail.id])
})

test('final admission releases an unused reservation when pause lands after prepare', async t => {
  const h = harness(t)
  const member = h.bind('memberA')
  h.attach(member.sessionId)
  h.post('这批先等', [member.id])
  const prepare = h.store.prepare
  h.store.prepare = (...args) => {
    const batch = prepare(...args)
    h.store.admin({ action: 'pause', paused: true })
    return batch
  }
  await h.dispatcher.start()
  assert.deepEqual(h.calls.followup, [])
  assert.equal(h.store.forSession(member.sessionId).pending, 1)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 4)
  h.store.prepare = prepare
  h.store.admin({ action: 'pause', paused: false })
  await h.dispatcher.kick()
  assert.equal(h.calls.followup.length, 1)
  assert.equal(h.store.snapshot(member.id).readSeq, 1)
})

test('a rebind between reservation and delivery leaves the old attempt for confirmation', async t => {
  const h = harness(t)
  const member = h.bind('old')
  h.row('new')
  h.attach('old')
  h.post('保留旧投递的身份', [member.id])
  const prepare = h.store.prepare
  h.store.prepare = (...args) => {
    const batch = prepare(...args)
    h.store.bind({ memberId: member.id, sessionId: 'new' })
    return batch
  }
  await h.dispatcher.start()
  assert.deepEqual(h.calls.followup, [])
  assert.equal(h.store.forSession('new').version, member.version + 1)
  assert.equal(h.store.inflight()[0].status, 'uncertain')
  assert.equal(h.store.inflight()[0].sessionId, 'old')
})

test('an archive becoming visible during resolve prevents the wake and the budget charge', async t => {
  const h = harness(t)
  const member = h.bind('memberA')
  h.post('归档竞态', [member.id])
  h.hooks.resolve = agent => { h.archived.push(agent.id) }
  await h.dispatcher.start()
  assert.deepEqual(h.calls.resolve, ['memberA'])
  assert.deepEqual(h.calls.followup, [])
  assert.deepEqual(await h.dispatcher.listSessions(), [])
  assert.equal(h.store.forSession('memberA').pending, 1)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 4)
})

test('pause retracts only a verified pending meeting item and keeps the other inbox item', async t => {
  const h = harness(t)
  const member = h.bind('memberA')
  const agent = h.attach('memberA')
  agent.autoClaim = false
  h.post('只撤会议批次', [member.id])
  await h.dispatcher.start()
  const [batch] = h.store.inflight()
  assert.equal(batch.status, 'queued')
  assert.equal(agent.inbox.nextTurn[0].id, 'meeting-table:' + batch.id)
  assert.equal(h.store.snapshot(member.id).readSeq, 0)
  const privateInput = userMessage('ordinary-input')
  agent.inbox.nextTurn.push(privateInput)
  h.store.admin({ action: 'pause', paused: true })
  await h.dispatcher.kick()
  assert.deepEqual(agent.inbox.nextTurn, [privateInput])
  assert.deepEqual(h.store.inflight(), [])
  assert.equal(h.store.forSession('memberA').pending, 1)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 4)
  assert.equal(h.calls.followup.length, 1)
})

test('only the exact live agent claim advances a queued batch', async t => {
  const h = harness(t)
  const member = h.bind('memberA')
  const agent = h.attach('memberA')
  agent.autoClaim = false
  h.post('等真实认领', [member.id])
  await h.dispatcher.start()
  const [{ message }] = h.calls.followup
  h.bus.emit('agent/inbox/claimed', { agent: { ...agent }, message, turn: 1 })
  h.bus.emit('agent/inbox/claimed', { agent, message: userMessage(message.id), turn: 1 })
  await h.dispatcher.kick()
  assert.equal(h.store.inflight()[0].status, 'queued')
  assert.equal(h.store.snapshot(member.id).readSeq, 0)
  h.claim(agent)
  await h.dispatcher.kick()
  assert.deepEqual(h.store.inflight(), [])
  assert.equal(h.store.snapshot(member.id).readSeq, 1)
  assert.deepEqual(h.calls.flush, ['memberA', 'memberA'])
})

test('a claim during the queue checkpoint waits for its own durability barrier', async t => {
  const h = harness(t)
  const member = h.bind('memberA')
  const agent = h.attach('memberA')
  agent.autoClaim = false
  h.hooks.flush = () => {
    assert.equal(h.store.snapshot(member.id).readSeq, 0)
    if (h.calls.flush.length === 1) h.claim(agent)
  }
  h.post('检查认领写盘顺序', [member.id])
  await h.dispatcher.start()
  assert.equal(h.store.snapshot(member.id).readSeq, 0)
  await h.dispatcher.kick()
  assert.deepEqual(h.calls.flush, ['memberA', 'memberA'])
  assert.equal(h.store.snapshot(member.id).readSeq, 1)
  assert.deepEqual(h.store.inflight(), [])
})

test('recovery correlates cold inbox splices and owned records without waking sessions', async t => {
  const h = harness(t)
  const expected = {
    queued: 'queued',
    claimed: 'claimed',
    admitted: 'claimed',
    discarded: 'uncertain',
    unknown: 'uncertain',
    inherited: 'uncertain',
  }
  const members = Object.keys(expected).map(id => h.bind(id))
  for (const member of members) {
    const id = member.sessionId
    h.post(id, [member.id])
    const batch = h.store.prepare(member.id, { requestId: 'recover-' + id })
    h.store.markBatch(batch.id, 'uncertain', 'store reopened')
    const message = receiptMessage(batch)
    const other = userMessage('different-message')
    const insertion = splice([other, message])
    const started = event('turn/start')
    const admitted = { type: 'user/message', data: message }
    const events = {
      queued: [insertion, splice([], 0, 1, 'canceled')],
      claimed: [insertion, started, splice([], 1, 1), event('turn/end')],
      admitted: [admitted],
      discarded: [insertion, started, splice([], 1, 1, 'canceled'), event('turn/end')],
      unknown: [{ ...admitted, data: { ...message, source: { ...message.source, sessionId: 'other' } } }],
      inherited: [insertion, started, splice([], 1, 1), admitted],
    }[id]
    h.logs.set(id, { events, inheritedEventCount: id === 'inherited' ? events.length : 0 })
  }
  await h.dispatcher.start()
  const remaining = new Map(h.store.inflight().map(batch => [batch.sessionId, batch.status]))
  for (const member of members) {
    const id = member.sessionId
    assert.equal(remaining.get(id) ?? 'claimed', expected[id], id)
    assert.equal(h.store.snapshot(member.id).readSeq > 0, expected[id] === 'claimed', id)
  }
  assert.deepEqual(h.calls.observe, Object.keys(expected))
  assert.deepEqual(h.calls.release, h.calls.observe)
  assert.deepEqual(h.calls.resolve, [])
  assert.deepEqual(h.calls.followup, [])
})

test('a failed followup is checked for evidence and an absent receipt is never resent', async t => {
  const h = harness(t)
  const first = h.bind('inserted')
  const second = h.bind('unverified')
  const inserted = h.attach(first.sessionId)
  inserted.autoClaim = false
  h.attach(second.sessionId)
  h.hooks.beforeFollowup = agent => { if (agent.id === 'unverified') throw new Error('before append') }
  h.hooks.afterFollowup = agent => { if (agent.id === 'inserted') throw new Error('after append') }
  h.post('双方测试', [first.id, second.id])
  await h.dispatcher.start()
  await h.dispatcher.kick()
  assert.deepEqual(h.store.inflight().map(batch => [batch.sessionId, batch.status]), [
    ['inserted', 'queued'], ['unverified', 'uncertain'],
  ])
  assert.equal(h.calls.followup.length, 2)
  assert.equal(h.store.snapshot(second.id).readSeq, 0)
})

test('agent-triggered batches spend the shared budget until a human releases it', async t => {
  const h = harness(t)
  const lane = h.bind('lane')
  const other = h.bind('speaker')
  const agent = h.attach(lane.sessionId)
  await h.dispatcher.start()
  for (let n = 0; n < 5; n++) {
    h.post(String(n), [lane.id], other.id)
    h.state(agent, 'idle')
    await h.dispatcher.kick()
  }
  assert.equal(h.calls.followup.length, 4)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 0)
  assert.equal(h.store.forSession(lane.sessionId).pending, 1)
  h.store.admin({ action: 'release' })
  await h.dispatcher.kick()
  assert.equal(h.calls.followup.length, 5)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 3)
})

test('turning the limit off drains an exhausted queue and permits subsequent wakes', async t => {
  const h = harness(t)
  const lane = h.bind('lane')
  const other = h.bind('speaker')
  const agent = h.attach(lane.sessionId)
  h.store.admin({ action: 'budget', limit: 1 })
  await h.dispatcher.start()
  for (let n = 0; n < 2; n++) {
    h.post(`limited-${n}`, [lane.id], other.id)
    h.state(agent, 'idle')
    await h.dispatcher.kick()
  }
  assert.equal(h.calls.followup.length, 1)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 0)
  assert.equal(h.store.forSession(lane.sessionId).pending, 1)
  h.store.admin({ action: 'budget', enabled: false })
  await h.dispatcher.kick()
  assert.equal(h.calls.followup.length, 2)
  assert.equal(h.store.forSession(lane.sessionId).pending, 0)
  h.post('unlimited', [lane.id], other.id)
  h.state(agent, 'idle')
  await h.dispatcher.kick()
  assert.equal(h.calls.followup.length, 3)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 1)
})

test('tick settles a reminder during pause and only the intended member receives its note', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const h = harness(t)
  const lane = h.bind('lane')
  const other = h.bind('other')
  h.attach(lane.sessionId)
  h.attach(other.sessionId)
  const reminder = h.store.phone(lane.id, { action: 'alarm', minutes: 1, note: '仅发送给设定此提醒的成员' })
  h.store.admin({ action: 'pause', paused: true })
  t.mock.timers.setTime(reminder.dueAt + 1)
  await h.dispatcher.start()
  assert.equal(h.store.snapshot(lane.id).reminders[0].status, 'fired')
  assert.deepEqual(h.calls.followup, [])
  h.store.admin({ action: 'pause', paused: false })
  h.post('两人各收一批', [lane.id, other.id])
  await h.dispatcher.kick()
  const relays = new Map(h.calls.followup.map(({ id, message }) => [id, contextOf(message)]))
  assert.equal(relays.get(lane.sessionId).reminders[0].id, reminder.id)
  assert.deepEqual(relays.get(other.sessionId).reminders, [])
})

test('disposing cancels a coalesced dispatch and detaches subscriptions', async t => {
  const h = harness(t)
  const lane = h.bind('lane')
  h.attach(lane.sessionId)
  await h.dispatcher.start()
  h.post('本轮不发', [lane.id])
  const pending = h.dispatcher.kick()
  await h.dispatcher.dispose()
  await pending
  assert.equal(h.bus.eventNames().length, 0)
  assert.deepEqual(h.calls.followup, [])
})
