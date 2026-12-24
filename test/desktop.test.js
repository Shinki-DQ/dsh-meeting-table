// Run with Desktop's Electron in Node mode to use its installed DSH packages.
// Only session discovery and model output are fixtures. The Cordis services,
// two Agent loops, tool executor, inbox, room dispatcher and store are real.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openStore } from '../store.js'
import { createDispatcher } from '../dispatcher.js'
import { createOperations } from '../operations.js'
import { registerPhones } from '../tools.js'
import { startExternalMcp } from '../external-mcp.js'

const desktop = Boolean(process.versions.electron && process.env.DSH_INSTALL_DIR)

test('Desktop · 房主点名、甲引用、乙忙后接话、带入临时补充', { skip: !desktop, timeout: 14000 }, async () => {
  const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = installed('@deepseek-ai/cordis')
  const { LlmAdapter } = installed('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  const room = openStore(':memory:')
  const handles = []
  const entered = new Map()
  const published = new Set()
  const received = new Map()
  const errors = []
  const ids = ['qa-memberA', 'qa-memberB']
  const gate = Promise.withResolvers()
  let busyWork, dispatcher, external
  let peerMember
  try {
    const modern = (() => {
      try { installed.resolve('@deepseek-ai/dsh-tool-registry-native'); return true }
      catch (error) { if (error.code === 'MODULE_NOT_FOUND') return false; throw error }
    })()
    for (const name of ['dsh-llm', ...(modern ? ['dsh-session-store', 'dsh-session-data-persisted'] : ['dsh-session']), 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native', 'dsh-agent-loop']) {
      const module = installed(`@deepseek-ai/${name}`)
      await ctx.plugin(module.default ?? module, {})
    }
    const bridge = {
      agents: ctx.agents, sessions: ctx.sessions, workspaceRegistry: { archivedSessionIds: [] },
      on: (name, listener) => ctx.on(name, listener),
      sessionController: { list: async () => ({ items: ids.map(sessionId => ({ sessionId, cwd: process.cwd(), projections: { values: { title: '试聊' } } })) }) },
    }
    dispatcher = createDispatcher(bridge, room)
    external = startExternalMcp(room, dispatcher, { port: 0 })
    for (let i = 0; !external.url() && i < 50; i++) await delay(10)
    const ops = createOperations(room, dispatcher, { externalUrl: external.url })
    registerPhones(ctx, ops)
    class TestModel extends LlmAdapter {
      async *stream(options) {
        const id = options.sessionId
        entered.set(id, (entered.get(id) || 0) + 1)
        try {
          const post = options.messages.findLast(message => message.role === 'user')
          const notice = JSON.parse(post.content.at(-1).text.split('\n\n').at(-1))
          received.set(id, notice)
          const send = options.tools.find(tool => tool.name === 'meeting_send')
          assert.ok(send, '绑定会话可见 meeting_send')
          assert.deepEqual(send.parameters.required, ['text'])
          assert.match(send.parameters.properties.wait.description, /Invalid settings are ignored/)
          const fromPeer = peerMember && notice.replyTargets?.some(message => message.authorId === peerMember.id)
          if ((fromPeer && !published.has('peer-round')) || !published.has(id)) {
            published.add(id)
            if (fromPeer) published.add('peer-round')
            const args = fromPeer
              ? { text: '甲收到了外部成员的引用。', replyTo: notice.triggeredBy[0] }
              : id === 'qa-memberA'
              ? { text: '你问的是对话记录还是模型缓存？', replyTo: notice.triggeredBy[0], mentions: [], wait: {} }
              : { text: '我收到补充了，可以一起对照。', wait: { targetId: '', minutes: 0 } }
            const block = { type: 'tool-call', id: `public-${id}-${entered.get(id)}`, name: 'meeting_send', arguments: JSON.stringify(args) }
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
            yield { type: 'block-end', index: 0, block }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
        } catch (error) { errors.push(error) }
        const text = '仅在本会话收尾'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['meeting-qa'], new TestModel())
    for (const id of ids) handles.push(await ctx.agents.create({ sessionId: id, agentOptions: { provider: 'meeting-qa', model: 'local-fixture' } }))
    if (modern) {
      assert.equal(ctx.tools.get('meeting_read'), undefined)
      assert.equal(ctx.tools.get('meeting_read', handles[0].agent), undefined)
    }
    const memberA = await ops.page('bind', { sessionId: ids[0], nick: '甲' })
    if (modern) {
      assert.equal(ctx.tools.get('meeting_read', handles[0].agent)?.name, 'meeting_read')
      assert.equal(ctx.tools.get('meeting_read', handles[1].agent), undefined)
    }
    const memberB = await ops.page('bind', { sessionId: ids[1], nick: '乙' })
    await ops.page('admin', { action: 'member', memberId: memberB.id, mode: 'normal' })
    busyWork = handles[1].agent.runMaintenance(() => gate.promise)
    await dispatcher.start()
    const first = await ops.page('send', { text: '换模型后，还能保留哪些会话内容？', requestId: 'question', mentions: [memberA.id], wait: { targetId: memberA.id, minutes: 5 } })
    const until = async predicate => {
      const deadline = Date.now() + 4000
      while (!predicate() && Date.now() < deadline && !errors.length) await delay(20)
      if (errors.length) throw errors[0]
      assert.ok(predicate(), `未收到预期进度，已启动步骤 ${JSON.stringify([...entered])}`)
    }
    await until(() => room.snapshot(room.humanId).latestSeq === 2)
    assert.equal(entered.has(ids[1]), false)
    const late = await ops.page('send', { text: '补充一下，我问的是同一段聊天记录。', requestId: 'late' })
    gate.resolve()
    await busyWork
    await until(() => room.snapshot(room.humanId).latestSeq === 4)
    await Promise.all(handles.map(({ agent }) => agent.whenIdle()))
    await dispatcher.kick()
    assert.deepEqual(errors, [])
    const snapshot = await ops.page('snapshot', {})
    assert.deepEqual(snapshot.messages.map(m => m.nick), ['房主', '甲', '房主', '乙'])
    assert.equal(snapshot.messages[1].quote.id, first.id)
    assert.equal(snapshot.reminders[0].status, 'answered')
    assert.deepEqual(received.get(ids[1]).triggeredBy, [snapshot.messages[1].id, late.id])
    assert.equal(room.inflight().length, 0)
    assert.ok(snapshot.messages.every(m => !m.text.includes('仅在本会话收尾')))

    const peer = await ops.page('admin', { action: 'external-create', nick: '外部成员' })
    peerMember = peer.member
    const ping = await ops.page('send', { text: '外部成员，和甲对一下', requestId: 'peer-test', mentions: [peer.member.id] })
    let callId = 0
    const call = async (name, args) => {
      const response = await fetch(peer.url, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${peer.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++callId, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(response.status, 200)
      const { result } = await response.json()
      assert.ok(result.structuredContent)
      return result.structuredContent
    }
    const inbox = await call('meeting_read', { after: 4 })
    assert.ok(inbox.messages.some(message => message.id === ping.id && message.mentions.includes(peer.member.id)))
    const request = { text: '甲，外部成员已经读到原消息。', requestId: 'peer-answer', replyTo: ping.id, mentions: [memberA.id] }
    const peerReply = (await call('meeting_send', request)).message
    assert.equal((await call('meeting_send', request)).message.id, peerReply.id)
    await until(() => room.snapshot(room.humanId).messages.some(message => message.replyTo === peerReply.id))
    await Promise.all(handles.map(({ agent }) => agent.whenIdle()))
    assert.deepEqual(received.get(ids[0]).triggeredBy, [peerReply.id])
    const completed = await call('meeting_read', { after: peerReply.seq })
    assert.deepEqual(completed.messages.map(row => [row.nick, row.quote.id]), [['甲', peerReply.id]])
  } finally {
    gate.resolve()
    await busyWork
    if (external) await external.close()
    if (dispatcher) await dispatcher.dispose()
    for (const handle of handles.reverse()) await handle.dispose()
    await ctx.fiber.dispose()
    room.close()
  }
})
