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

test('Desktop · 大雀点名、兰引用、阿柯忙后接话、带入临时补充', { skip: !desktop, timeout: 14000 }, async () => {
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
  const ids = ['qa-lan', 'qa-ake']
  const gate = Promise.withResolvers()
  let busyWork, dispatcher, external
  let hyMember
  try {
    const modern = installed('@deepseek-ai/dsh-tools/package.json').version.startsWith('0.3.')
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
          const fromHy = hyMember && notice.replyTargets?.some(message => message.authorId === hyMember.id)
          if ((fromHy && !published.has('hy-round')) || !published.has(id)) {
            published.add(id)
            if (fromHy) published.add('hy-round')
            const args = fromHy
              ? { text: '兰收到 Hy 的引用。', replyTo: notice.triggeredBy[0] }
              : id === 'qa-lan'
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
    const lan = await ops.page('bind', { sessionId: ids[0], nick: '兰' })
    if (modern) {
      assert.equal(ctx.tools.get('meeting_read', handles[0].agent)?.name, 'meeting_read')
      assert.equal(ctx.tools.get('meeting_read', handles[1].agent), undefined)
    }
    const ake = await ops.page('bind', { sessionId: ids[1], nick: '阿柯' })
    await ops.page('admin', { action: 'member', memberId: ake.id, mode: 'normal' })
    busyWork = handles[1].agent.runMaintenance(() => gate.promise)
    await dispatcher.start()
    const first = await ops.page('send', { text: 'KVMem 换模型还可带走什么？', requestId: 'question', mentions: [lan.id], wait: { targetId: lan.id, minutes: 5 } })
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
    assert.deepEqual(snapshot.messages.map(m => m.nick), ['大雀', '兰', '大雀', '阿柯'])
    assert.equal(snapshot.messages[1].quote.id, first.id)
    assert.equal(snapshot.reminders[0].status, 'answered')
    assert.deepEqual(received.get(ids[1]).triggeredBy, [snapshot.messages[1].id, late.id])
    assert.equal(room.inflight().length, 0)
    assert.ok(snapshot.messages.every(m => !m.text.includes('仅在本会话收尾')))

    const hy = await ops.page('admin', { action: 'external-create', nick: 'Hy' })
    hyMember = hy.member
    const ping = await ops.page('send', { text: 'Hy，和兰对一下', requestId: 'hy-test', mentions: [hy.member.id] })
    let callId = 0
    const call = async (name, args) => {
      const response = await fetch(hy.url, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${hy.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++callId, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(response.status, 200)
      const { result } = await response.json()
      assert.ok(result.structuredContent)
      return result.structuredContent
    }
    const inbox = await call('meeting_read', { after: 4 })
    assert.ok(inbox.messages.some(message => message.id === ping.id && message.mentions.includes(hy.member.id)))
    const request = { text: '兰，Hy 已经读到原消息。', requestId: 'hy-answer', replyTo: ping.id, mentions: [lan.id] }
    const hyReply = (await call('meeting_send', request)).message
    assert.equal((await call('meeting_send', request)).message.id, hyReply.id)
    await until(() => room.snapshot(room.humanId).messages.some(message => message.replyTo === hyReply.id))
    await Promise.all(handles.map(({ agent }) => agent.whenIdle()))
    assert.deepEqual(received.get(ids[0]).triggeredBy, [hyReply.id])
    const completed = await call('meeting_read', { after: hyReply.seq })
    assert.deepEqual(completed.messages.map(row => [row.nick, row.quote.id]), [['兰', hyReply.id]])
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
