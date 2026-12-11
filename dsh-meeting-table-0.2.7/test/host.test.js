import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../store.js'
import { createOperations, roomRoute } from '../operations.js'
import { registerPhones } from '../tools.js'

// The two clients of the same public room: the registered page handler and
// each phone's real tool definition, backed by the same transactional store.
function setup(t) {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const sessions = [
    { sessionId: 'session-lan', title: 'KVMem', cwd: 'H:/试用/兰', running: false },
    { sessionId: 'session-ake', title: 'KVMem', cwd: 'H:/试用/阿柯', running: false },
  ]
  const dispatcher = {
    kick() {}, listSessions: async () => sessions,
    hydrateMembers: async rows => rows.map(row => ({ ...row, runtime: 'idle' })),
  }
  const ops = createOperations(store, dispatcher)
  const route = roomRoute(ops)
  const signal = new AbortController().signal
  const ui = async (op, p = {}) => {
    const body = { type: 'client-request', method: 'meeting-table/request', rpcId: `qa-${op}`, payload: { op, p } }
    const response = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    }))
    const { rpcId, result } = await response.json()
    assert.equal(rpcId, body.rpcId)
    if (!result.ok) throw Error(result.error.message)
    return result.value
  }
  const phones = new Map()
  registerPhones({ tools: { register: (def, options) => phones.set(def.name, { def, options }) } }, ops)
  const agent = id => ({ id, session: { meta: {} } })
  const tool = (name, sender, p) => phones.get(name).def.execute(p, { agent: sender, signal, callId: `run-${name}` })
  return { ui, route, signal, tool, agent, phones, store }
}

test('人类和成员使用同一份 KVMem 群记录，保留引用、表情、发送身份及已解决的等待', async t => {
  const { ui, tool, agent } = setup(t)
  const initial = await ui('snapshot')
  assert.equal(initial.members.length, 1)
  assert.equal(initial.members[0].nick, '大雀')
  assert.equal(initial.messages.length, 0)
  const candidates = await ui('sessions')
  assert.equal(candidates[0].title, candidates[1].title)
  assert.notEqual(candidates[0].cwd, candidates[1].cwd)
  await ui('bind', { sessionId: candidates[0].sessionId, nick: '兰' })
  await ui('bind', { sessionId: candidates[1].sessionId, nick: '阿柯' })
  const { members } = await ui('snapshot')
  const lan = members.find(m => m.nick === '兰')
  const ake = members.find(m => m.nick === '阿柯')
  const lanSession = agent(lan.sessionId)
  const akeSession = agent(ake.sessionId)
  await tool('meeting_phone', akeSession, { action: 'mode', mode: 'normal' })
  const post = { requestId: 'first', text: '换模型后，KVMem 还能带走哪些东西？', mentions: [lan.id], wait: { targetId: lan.id, minutes: 5 } }
  await ui('send', post)
  await ui('send', post)
  const first = (await ui('snapshot')).messages[0]
  assert.equal(first.nick, '大雀')
  const privateRead = await tool('meeting_read', lanSession, { after: 0, limit: 10 })
  assert.equal(privateRead.me.id, lan.id)
  const beforeReply = await ui('snapshot')
  assert.equal(beforeReply.reminders.filter(x => x.status === 'pending').length, 1)
  await tool('meeting_phone', lanSession, { action: 'eyes', messageId: first.id, active: true })
  assert.equal((await ui('snapshot')).reminders.filter(x => x.status === 'pending').length, 1)
  await tool('meeting_send', lanSession, { requestId: 'second', text: '你问的是聊天记录，还是模型缓存？', replyTo: first.id, authorId: ake.id })
  await tool('meeting_send', akeSession, { requestId: 'third', text: '我们用同一段对话试试。' })
  const room = await ui('snapshot')
  assert.deepEqual(room.messages.map(m => m.nick), ['大雀', '兰', '阿柯'])
  assert.deepEqual(room.messages.map(m => m.seq), [1, 2, 3])
  assert.equal(room.messages[0].eyes, 1)
  assert.equal(room.messages[1].quote.id, first.id)
  assert.equal(room.reminders.filter(x => x.status === 'pending').length, 0)
})

test('空等待字段仍成功发出群消息，回执说明提醒没有设置', async t => {
  const { ui, tool, agent, phones } = setup(t)
  const lan = await ui('bind', { sessionId: 'session-lan', nick: '兰' })
  const first = await ui('send', { requestId: 'question', text: '兰，回一下', mentions: [lan.id], wait: 'bad' })
  assert.equal(first.waitWarning, 'invalidWaitTarget')

  const definition = phones.get('meeting_send').def
  assert.ok(!definition.parameters.required.includes('wait'))
  const posted = await tool('meeting_send', agent(lan.sessionId), {
    requestId: 'reply', text: '收到', replyTo: first.id, wait: { targetId: '', minutes: 0 },
  })
  assert.equal(posted.waitWarning, 'invalidWaitTarget')
  assert.equal(posted.message.replyTo, first.id)
  assert.deepEqual(posted.message.mentions, [first.authorId])
  const room = await ui('snapshot')
  assert.deepEqual(room.messages.map(m => m.text), ['兰，回一下', '收到'])
  assert.deepEqual(room.reminders, [])
})

test('只有群主页面能修改自动唤醒次数限制', async t => {
  const { ui, tool, agent } = setup(t)
  const lan = await ui('bind', { sessionId: 'session-lan', nick: '兰' })
  const updated = await ui('admin', { action: 'budget', limit: 16 })
  assert.equal(updated.budgetLimit, 16)
  assert.equal(updated.budget, 16)
  await assert.rejects(ui('admin', { action: 'budget', limit: 1.5 }), /limit/)
  const unlimited = await ui('admin', { action: 'budget', enabled: false })
  assert.equal(unlimited.budgetEnabled, false)
  await assert.rejects(tool('meeting_phone', agent(lan.sessionId), { action: 'budget', enabled: true }))
  const room = await ui('snapshot')
  assert.equal(room.budgetEnabled, false)
  assert.equal(room.budgetLimit, 16)
})

test('操作权限跟随真实会话绑定，换绑前已准备好的工具也重新校验', async t => {
  const { ui, tool, agent, phones, route } = setup(t)
  const before = agent('session-lan')
  const after = agent('session-ake')
  const allowed = phones.get('meeting_send').options.when
  assert.equal(allowed({ agent: before }), false)
  const malformed = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
  assert.equal(malformed.status, 400)
  await assert.rejects(ui('bind', { sessionId: 'unknown', nick: '假成员' }))
  await ui('bind', { sessionId: before.id, nick: '兰', title: '伪造的窗口标题' })
  const member = (await ui('snapshot')).members[1]
  assert.equal(member.title, 'KVMem')
  assert.equal(allowed({ agent: before }), true)
  assert.equal(allowed({ agent: { ...before, session: { meta: { origin: 'subagent' } } } }), false)
  assert.equal(allowed({ agent: { ...before, session: { id: before.id, header: { origin: 'subagent' }, meta: {} } } }), false)
  assert.equal(allowed({ agent: { ...before, session: { id: after.id, header: {} } } }), false)
  await assert.rejects(tool('meeting_phone', before, { action: 'release' }))
  await ui('bind', { memberId: member.id, sessionId: after.id, nick: '兰' })
  assert.equal(allowed({ agent: before }), false)
  assert.equal(allowed({ agent: after }), true)
  await assert.rejects(tool('meeting_send', before, { text: '旧窗口', requestId: 'stale' }))
  assert.equal((await ui('snapshot')).messages.length, 0)
})
