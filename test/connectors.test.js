import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../store.js'

const now = 1_000_000

function setup(t, path = ':memory:') {
  let store = openStore(path)
  t.after(() => store.close())
  const { member: workbuddy } = store.createExternal({ nick: 'WorkBuddy' })
  const { member: codex } = store.createExternal({ nick: 'Codex' })
  const dsh = store.bind({ sessionId: 'review-session', nick: '阿柯' })
  const adapter = { memberId: codex.id, after: 0 }
  const send = (to, requestId, input = {}) => store.send(store.humanId, { text: '验收任务', requestId, mentions: [to.id], ...input })
  return { get store() { return store }, workbuddy, codex, dsh, adapter, send, reopen() { store.close(); store = openStore(path) } }
}

test('a poll member leases fresh work once, recovers after restart and acknowledges its own reply', t => {
  const dir = mkdtempSync(join(tmpdir(), 'meeting-connector-'))
  const h = setup(t, join(dir, 'meeting.sqlite'))
  t.after(() => rmSync(dir, { recursive: true }))
  const who = h.workbuddy.id
  h.send(h.workbuddy, 'old')
  assert.equal(h.store.connectorCapabilities(who).delivery, 'manual')
  assert.throws(() => h.store.claimInbox(who, { leaseId: 'manual-1' }), /unavailable/)
  h.store.setConnectorMode(who, 'poll')
  assert.equal(h.store.connectorCapabilities(who).capabilities.inbox, true)
  assert.deepEqual(h.store.claimInbox(who, { leaseId: 'try1' }, null, now), { delivery: null })
  const root = h.send(h.workbuddy, 'new')
  const first = h.store.claimInbox(who, { leaseId: 'try1' }, null, now).delivery
  assert.equal(first.kind, 'mention')
  assert.equal(first.messageId, root.id)
  assert.equal(first.leaseUntil, now + 300000)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 3)
  assert.deepEqual(h.store.claimInbox(who, { leaseId: 'try1' }, null, now+1).delivery, first)
  assert.equal(h.store.claimInbox(who, { leaseId: 'try2' }, null, now+1).delivery, null)
  h.reopen()
  assert.deepEqual(h.store.claimInbox(who, { leaseId: 'try1' }, null, now+2).delivery, first)
  const next = h.store.claimInbox(who, { leaseId: 'try2' }, null, first.leaseUntil).delivery
  assert.equal(next.id, first.id)
  assert.equal(h.store.snapshot(h.store.humanId).budget, 3)
  assert.throws(() => h.store.finishInbox(who, { id: next.id, leaseId: 'try1', status: 'completed' }, null, first.leaseUntil), /lease/)
  assert.throws(() => h.store.finishInbox(who, { id: next.id, leaseId: 'try2', status: 'completed', resultMessageId: root.id }, null, first.leaseUntil), /your reply/)
  const reply = h.store.send(who, { replyTo: root.id, text: '已完成', requestId: next.id })
  const finish = { id: next.id, leaseId: 'try2', status: 'completed', resultMessageId: reply.id }
  assert.deepEqual(h.store.finishInbox(who, finish, null, first.leaseUntil), { id: next.id, status: 'completed' })
  assert.deepEqual(h.store.finishInbox(who, finish, null, next.leaseUntil+1), { id: next.id, status: 'completed' })
  assert.equal(h.store.claimInbox(who, { leaseId: 'try3' }, null, next.leaseUntil+2).delivery, null)
})

test('generic workers inherit approved delegation and both delivery modes use the room budget and pause', t => {
  const { store, workbuddy, codex, dsh, adapter, send } = setup(t)
  assert.equal(store.connectorCapabilities(codex.id, adapter).delivery, 'adapter')
  assert.throws(() => store.setConnectorMode(codex.id, 'poll', adapter), /already uses/)
  store.setConnectorMode(workbuddy.id, 'poll', adapter)
  const root = send(dsh, 'owner-scope')
  const post = store.delegate(dsh.id, { messageId: root.id, targetId: workbuddy.id, requestId: 'split', text: '复核' }, adapter)
  store.admin({ action: 'pause', paused: true })
  assert.equal(store.claimInbox(workbuddy.id, { leaseId: 'try' }, adapter, now).delivery, null)
  assert.equal(store.reserveCodexWake(adapter), null)
  store.admin({ action: 'pause', paused: false })
  const work = store.claimInbox(workbuddy.id, { leaseId: 'try' }, adapter, now).delivery
  assert.equal(work.kind, 'delegation')
  assert.equal(work.messageId, post.id)
  assert.equal(store.execution(workbuddy.id, { messageId: post.id }).rootMessageId, root.id)
  const next = store.delegate(workbuddy.id, { messageId: post.id, targetId: codex.id, requestId: 'split2', text: '检查' }, adapter)
  assert.equal(store.reserveCodexWake(adapter).id, next.id)
  assert.equal(store.snapshot(store.humanId).budget, 2)
  store.setConnectorMode(workbuddy.id, 'manual', adapter)
  assert.equal(store.execution(codex.id, { messageId: next.id }).status, 'outside-scope')
})

test('poll delivery resumes approved work separately and disables active leases on revoke', t => {
  const { store, workbuddy, adapter, send } = setup(t)
  const who = workbuddy.id
  store.setConnectorMode(who, 'poll')
  store.admin({ action: 'execution-policy', enabled: false })
  const root = send(workbuddy, 'initial')
  const first = store.claimInbox(who, { leaseId: 'prior' }, adapter, now).delivery
  const approval = store.execution(who, { messageId: root.id, summary: '检查标题' })
  assert.equal(approval.status, 'pending')
  store.finishInbox(who, { id: first.id, leaseId: 'prior', status: 'completed' }, adapter, now+1)
  store.admin({ action: 'execution-decision', executionId: approval.id, decision: 'approve' })
  const next = store.claimInbox(who, { leaseId: 'after-approval' }, adapter, now+2).delivery
  assert.equal(next.messageId, root.id)
  assert.equal(next.kind, 'approval')
  assert.notEqual(next.id, first.id)
  store.revokeExternal({ memberId: who })
  store.rotateExternal({ memberId: who })
  assert.equal(store.connectorCapabilities(who).delivery, 'manual')
  assert.throws(() => store.finishInbox(who, { id: next.id, leaseId: 'after-approval', status: 'completed' }, adapter, now+3), /unavailable/)
})
