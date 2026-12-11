import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../store.js'
import { createCodexWake } from '../codex-wake.js'

function fixture(t) {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const { member } = store.createExternal({ nick: 'Codex' })
  const binding = { memberId: member.id, after: 0 }
  const post = (requestId, options = {}, authorId = store.humanId) => store.send(authorId, {
    requestId, text: 'Please read this message.', ...options,
  })
  return { store, binding, member, post }
}

test('Codex wakes only for eligible new owner mentions and does not enqueue duplicates', async t => {
  const { store, binding, member, post } = fixture(t)
  binding.after = post('old', { mentions: [member.id] }).seq
  post('broadcast', { all: true })
  const other = store.createExternal({ nick: 'Other' }).member
  post('external', { mentions: [member.id] }, other.id)
  const already = post('already', { mentions: [member.id] })
  post('manual', { replyTo: already.id, mentions: [] }, member.id)
  const candidate = post('new', { mentions: [member.id] })
  const delivered = []
  const wake = createCodexWake(store, () => binding, () => assert.fail('unexpected dispatch warning'), async (_, prompt) => {
    delivered.push(prompt)
    return 'queued'
  })
  t.after(() => wake.dispose())
  await Promise.all([wake.kick(), wake.kick()])
  await wake.kick()
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].includes(candidate.id))
  assert.ok(!delivered[0].includes(candidate.text))
  assert.equal(store.snapshot(store.humanId).budget, 3)
})

test('pause and revocation prevent dispatch and a missing binary refunds the budget', t => {
  const { store, binding, member, post } = fixture(t)
  const candidate = post('new', { mentions: [member.id] })
  store.admin({ action: 'pause', paused: true })
  assert.equal(store.reserveCodexWake(binding), null)
  store.admin({ action: 'pause', paused: false })
  assert.equal(store.reserveCodexWake(binding).id, candidate.id)
  store.finishCodexWake(member.id, candidate.id, 'unavailable')
  assert.equal(store.snapshot(store.humanId).budget, 4)
  assert.equal(store.reserveCodexWake(binding), null)
  post('second', { mentions: [member.id] })
  store.revokeExternal({ memberId: member.id })
  assert.equal(store.reserveCodexWake(binding), null)
})
