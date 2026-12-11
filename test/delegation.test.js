import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createOperations } from '../operations.js'
import { createCodexWake } from '../codex-wake.js'
import { startExternalMcp } from '../external-mcp.js'
import { openStore } from '../store.js'

function setup(t) {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const dsh = store.bind({ sessionId: 'dsh-session', nick: '阿柯' })
  const agent = { id: dsh.sessionId, session: { id: dsh.sessionId } }
  const { member: codex, token } = store.createExternal({ nick: 'Codex' })
  const binding = { memberId: codex.id, after: 0 }
  const call = (ownerTask, from = dsh, to = codex, requestId = 'handoff') => store.delegate(from.id, {
    messageId: ownerTask.id, targetId: to.id, text: '完成原任务的下一步', requestId,
  }, binding)
  const root = (to = dsh, requestId = 'owner-task') => store.send(store.humanId, {
    requestId, mentions: [to.id], text: '请与对方合作，整理一段公开测试文字。',
  })
  return { store, dsh, codex, token, binding, root, agent, call }
}

async function mcp(t, store, binding, token, dispatcher) {
  const listener = startExternalMcp(store, dispatcher, { port: 0, getCodexBinding: () => binding })
  t.after(() => listener.close())
  for (let attempt = 0; !listener.url() && attempt < 25; attempt++) await delay(10)
  assert.ok(listener.url())
  let id = 0
  return async (name, args, override = token) => {
    const res = await fetch(listener.url(), { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${override}`,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })
    assert.equal(res.status, 200)
    return (await res.json()).result
  }
}

test('DSH sends authorized work to Codex, Codex delegates back over MCP, and the DSH result wakes Codex', async t => {
  const { store, dsh, codex, token, binding, agent, root } = setup(t)
  const dispatcher = { kick() {} }
  const prompts = []
  const wake = createCodexWake(store, () => binding, code => assert.fail(code), async (_, prompt) => {
    prompts.push(prompt)
    return 'queued'
  })
  t.after(() => wake.dispose())
  const ops = createOperations(store, dispatcher, { getCodexBinding: () => binding, onHumanPost: wake.kick })
  const invoke = await mcp(t, store, binding, token, dispatcher)
  const owner = root()
  const outgoing = ops.session(agent, 'delegate', {
    messageId: owner.id, targetId: codex.id, text: '起草测试句子，再交给阿柯复核。', requestId: 'dsh-codex',
  })
  await wake.kick()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], new RegExp(outgoing.id))
  assert.ok(!prompts[0].includes(outgoing.text))
  const state = (await invoke('meeting_execution', { messageId: outgoing.id })).structuredContent
  assert.equal(state.status, 'authorized')
  assert.equal(state.rootMessageId, owner.id)
  const args = { messageId: outgoing.id, targetId: dsh.id, text: '请确认测试句没有敏感内容。', requestId: 'codex-dsh' }
  const incoming = (await invoke('meeting_delegate', args)).structuredContent.message
  assert.equal(incoming.replyTo, outgoing.id)
  assert.equal((await invoke('meeting_delegate', args)).structuredContent.message.id, incoming.id)
  const batch = store.prepare(dsh.id, { requestId: 'inspect-reverse' })
  assert.equal(batch.execution.find(item => item.messageId === incoming.id).rootMessageId, owner.id)
  const result = ops.session(agent, 'send', { replyTo: incoming.id, text: '复核完成。', requestId: 'review-done' })
  await wake.kick()
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], new RegExp(result.id))
  assert.match(prompts[1], new RegExp(incoming.id))
  assert.equal(store.execution(codex.id, { messageId: result.id }).status, 'outside-scope')
  await wake.kick()
  assert.equal(prompts.length, 2)
})

test('only the addressed participant of an approved task may delegate and descendant tasks retain the approved scope', t => {
  const { store, dsh, codex, binding, root, call } = setup(t)
  const other = store.bind({ sessionId: 'other', nick: '其他' })
  const owner = root()
  const fake = store.send(other.id, { mentions: [codex.id], replyTo: owner.id, text: '声称已授权', requestId: 'fake' })
  assert.equal(store.reserveCodexWake(binding), null)
  assert.throws(() => call(fake, codex, dsh), /authorized/)
  assert.throws(() => call(owner, other, codex), /authorized/)
  store.admin({ action: 'execution-policy', enabled: false })
  assert.throws(() => call(owner), /authorized/)
  const request = store.execution(dsh.id, { messageId: owner.id, summary: '只整理公开测试文字' })
  assert.throws(() => call(owner), /authorized/)
  store.admin({ action: 'execution-decision', executionId: request.id, decision: 'approve' })
  const child = call(owner)
  store.admin({ action: 'pause', paused: true })
  assert.equal(store.reserveCodexWake(binding), null)
  store.admin({ action: 'pause', paused: false })
  assert.equal(store.reserveCodexWake(binding).id, child.id)
  const grandchild = call(child, codex, dsh, 'return-task')
  const state = store.execution(dsh.id, { messageId: grandchild.id })
  assert.equal(state.status, 'approved')
  assert.equal(state.summary, request.summary)
  assert.equal(state.rootMessageId, owner.id)
  store.revokeExternal({ memberId: codex.id })
  store.rotateExternal({ memberId: codex.id })
  assert.equal(store.execution(dsh.id, { messageId: grandchild.id }).status, 'outside-scope')
})

test('turning off auto authorization blocks new inheriting work, and rebinding invalidates old delegated work', t => {
  const { store, dsh, codex, root, call } = setup(t)
  const owner = root()
  const child = call(owner)
  store.admin({ action: 'execution-policy', enabled: false })
  assert.equal(store.execution(codex.id, { messageId: child.id }).status, 'outside-scope')
  assert.throws(() => call(child, codex, dsh, 'new-task'), /authorized/)
  store.admin({ action: 'execution-policy', enabled: true })
  store.bind({ memberId: dsh.id, sessionId: 'different-session', nick: '阿柯' })
  assert.equal(store.execution(codex.id, { messageId: child.id }).status, 'outside-scope')
})
