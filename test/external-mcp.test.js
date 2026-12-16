import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startExternalMcp } from '../external-mcp.js'
import { createOperations } from '../operations.js'
import { openStore } from '../store.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP43+ECAARVAcz19wCpAAAAAElFTkSuQmCC', 'base64')

async function setup(t, mediaOptions, getCodexBinding) {
  const store = openStore(':memory:', mediaOptions)
  let kicks = 0
  const dispatcher = { kick: () => { kicks++ }, hydrateMembers: async rows => rows }
  const server = startExternalMcp(store, dispatcher, { port: 0, getCodexBinding })
  t.after(async () => { await server.close(); store.close() })
  for (let i = 0; !server.url() && i < 25; i++) await delay(10)
  const url = server.url()
  assert.ok(url)
  const ops = createOperations(store, dispatcher, { externalUrl: server.url })
  let id = 0
  const post = (body, token, headers = {}) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token ?? ''}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const rpc = (method, params, token) => post({ jsonrpc: '2.0', id: ++id, method, params }, token)
  const call = async (name, args, token) => (await (await rpc('tools/call', { name, arguments: args }, token)).json()).result
  const media = (path, token, options = {}) => fetch(new URL(path, url), {
    ...options, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...options.headers },
  })
  const upload = (bytes, token, { name = 'fixture.bin', query = {}, headers = {} } = {}) => media(
    '/api/meeting-table/media-upload?' + new URLSearchParams({ room: 'main', purpose: 'attachment', name, ...query }),
    token, { method: 'POST', body: bytes, headers },
  )
  const downloadPath = id => '/api/meeting-table/media?' + new URLSearchParams({ room: 'main', id, download: '1' })
  return { store, ops, url, post, rpc, call, media, upload, downloadPath, kicks: () => kicks }
}

test('external tools expose room messages only and preserve the quoted, idempotent DSH wake', async t => {
  const { ops, store, url, rpc, call, kicks } = await setup(t)
  const memberA = store.bind({ sessionId: 'private-session', nick: '甲', title: 'private-title', cwd: '/private-directory' })
  const { token, member: peer, url: ownerUrl } = await ops.page('admin', { action: 'external-create', nick: '外部成员' })
  assert.equal(ownerUrl, url)
  const first = await ops.page('send', { requestId: 'first', text: '外部成员，测试引用', mentions: [peer.id] })
  const init = await (await rpc('initialize', { protocolVersion: '2025-03-26' }, token)).json()
  assert.equal(init.result.protocolVersion, '2025-03-26')
  const catalog = await (await rpc('tools/list', {}, token)).json()
  assert.deepEqual(catalog.result.tools.map(t => t.name), [
    'meeting_delegate', 'meeting_execution', 'meeting_read', 'meeting_send', 'meeting_attachment',
    'meeting_capabilities', 'meeting_inbox', 'meeting_delivery',
  ])
  const info = (await call('meeting_read', { after: 0 }, token)).structuredContent
  assert.equal(info.me.id, peer.id)
  assert.deepEqual(info.messages.map(m => m.id), [first.id])
  assert.deepEqual(info.messages[0].mentions, [peer.id])
  assert.equal((await call('meeting_execution', { messageId: first.id }, token)).structuredContent.status, 'authorized')
  assert.equal((await call('meeting_execution', { messageId: first.id, decision: 'approve' }, token)).isError, true)
  assert.equal(info.nextAfter, first.seq)
  assert.deepEqual(info.messages[0].attachments, [])
  assert.doesNotMatch(JSON.stringify(info), /private-(session|title|directory)|reminders|sessionId/)
  assert.equal((await call('meeting_send', { text: 'spoof', requestId: 'spoof', authorId: memberA.id }, token)).isError, true)
  assert.equal((await call('meeting_send', { text: 'invalid' }, token)).isError, true)
  assert.equal((await call('meeting_read', { limit: 51 }, token)).isError, true)
  assert.equal((await call('dsh_read_events', { sessionId: memberA.sessionId }, token)).isError, true)
  const reply = { requestId: 'peer-reply', replyTo: first.id, text: '甲，继续这个问题', mentions: [memberA.id] }
  const sent = (await call('meeting_send', reply, token)).structuredContent.message
  const retry = (await call('meeting_send', { ...reply, text: 'changed after timeout' }, token)).structuredContent.message
  assert.deepEqual(retry, sent)
  assert.equal(sent.authorId, peer.id)
  assert.equal(sent.quote.id, first.id)
  assert.equal(sent.seq, first.seq + 1)
  const batch = store.prepare(memberA.id, { requestId: 'qa-wake' })
  assert.deepEqual(batch.triggers.map(message => message.id), [sent.id])
  assert.ok(kicks() >= 2)
  const room = await ops.page('snapshot', {})
  assert.equal(room.messages.length, 2)
  assert.equal(JSON.stringify(room).includes(token), false)
})

test('external capabilities and inbox operations use the current adapter binding', async t => {
  let binding
  const { store, call } = await setup(t, undefined, () => binding)
  const { token, member } = store.createExternal({ nick: 'Worker' })
  const getCapabilities = async () => (await call('meeting_capabilities', {}, token)).structuredContent
  for (const delivery of ['manual', 'poll', 'adapter']) {
    if (delivery === 'poll') store.setConnectorMode(member.id, 'poll')
    if (delivery === 'adapter') binding = { memberId: member.id, after: 0 }
    assert.deepEqual(await getCapabilities(), {
      version: '1.0', memberId: member.id, delivery,
      capabilities: { messages: true, attachments: true, delegation: delivery !== 'manual', inbox: delivery === 'poll' },
    })
  }
  assert.equal((await call('meeting_capabilities', { memberId: 'other' }, token)).isError, true)
  const inbox = await call('meeting_inbox', { leaseId: 'test-attempt' }, token)
  assert.equal(inbox.isError, true)
  assert.match(inbox.content[0].text, /polling is unavailable/i)
  const settled = await call('meeting_delivery', {
    id: 'test-delivery', leaseId: 'test-attempt', status: 'completed',
  }, token)
  assert.equal(settled.isError, true)
  assert.match(settled.content[0].text, /polling is unavailable/i)
})

test('external inbox claims and settles deliveries as the authenticated poll member', async t => {
  const { store, call } = await setup(t)
  const { token, member } = store.createExternal({ nick: 'Worker' })
  const { token: otherToken, member: other } = store.createExternal({ nick: 'Other' })
  store.setConnectorMode(member.id, 'poll')
  store.setConnectorMode(other.id, 'poll')
  const claim = async leaseId => (await call('meeting_inbox', { leaseId }, token)).structuredContent
  assert.deepEqual(await claim('empty'), { delivery: null })

  const task = store.send(store.humanId, { text: 'Review the draft', requestId: 'task', mentions: [member.id] })
  for (const args of [{}, { leaseId: 'invalid lease' }, { leaseId: 'lease:1', memberId: other.id }]) {
    assert.equal((await call('meeting_inbox', args, token)).isError, true)
  }
  const first = await claim('lease:1')
  assert.ok(typeof first.delivery.id === 'string' && first.delivery.id.length > 0)
  assert.ok(Number.isSafeInteger(first.delivery.leaseUntil))
  assert.deepEqual(first, { delivery: {
    id: first.delivery.id, messageId: task.id, seq: task.seq, kind: 'mention', leaseId: 'lease:1', leaseUntil: first.delivery.leaseUntil,
  } })
  assert.deepEqual(await claim('lease:1'), first)

  const id = first.delivery.id
  const retry = { id, leaseId: 'lease:1', status: 'retry' }
  for (const args of [{ id, leaseId: 'lease:1' }, { ...retry, status: 'leased' }, { ...retry, memberId: other.id }]) {
    assert.equal((await call('meeting_delivery', args, token)).isError, true)
  }
  assert.equal((await call('meeting_delivery', retry, otherToken)).isError, true)
  assert.deepEqual((await call('meeting_delivery', retry, token)).structuredContent, { id, status: 'retry' })
  assert.equal((await claim('lease:2')).delivery.id, id)

  const { message: reply } = (await call('meeting_send', { text: 'Reviewed', requestId: 'result', replyTo: task.id }, token)).structuredContent
  const completed = await call('meeting_delivery', { id, leaseId: 'lease:2', status: 'completed', resultMessageId: reply.id }, token)
  assert.deepEqual(completed.structuredContent, { id, status: 'completed' })
  assert.deepEqual(completed.content, [{ type: 'text', text: JSON.stringify(completed.structuredContent) }])
  assert.deepEqual(await claim('after-result'), { delivery: null })

  store.send(store.humanId, { text: 'Check the figures', requestId: 'second-task', mentions: [member.id] })
  const { delivery: failed } = await claim('lease:3')
  assert.deepEqual((await call('meeting_delivery', { id: failed.id, leaseId: 'lease:3', status: 'failed' }, token)).structuredContent,
    { id: failed.id, status: 'failed' })
  assert.deepEqual(await claim('after-failure'), { delivery: null })
})

test('external transport rejects unauthenticated, revoked, oversized and browser-origin requests', async t => {
  const { ops, url, post, rpc } = await setup(t)
  const created = await ops.page('admin', { action: 'external-create', nick: '外部成员' })
  const rotated = await ops.page('admin', { action: 'external-rotate', memberId: created.member.id })
  assert.equal(rotated.member.id, created.member.id)
  assert.equal((await rpc('tools/list', {}, created.token)).status, 401)
  assert.equal((await rpc('tools/list', {}, rotated.token)).status, 200)
  assert.equal((await rpc('tools/list', {})).status, 401)
  assert.equal((await post('{}', rotated.token, { origin: 'https://example.com' })).status, 403)
  assert.equal((await post('invalid', rotated.token)).status, 400)
  assert.equal((await post('x'.repeat(33000), rotated.token)).status, 413)
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${rotated.token}` } })).status, 405)

  // Start streaming a request with a valid credential and revoke it before
  // it can execute. The complete request must not inherit earlier admission.
  const stream = request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.token}` } })
  const response = once(stream, 'response')
  stream.write('{"jsonrpc":"2.0",')
  await ops.page('admin', { action: 'external-revoke', memberId: created.member.id })
  stream.end('"id":1,"method":"tools/list"}')
  const [receipt] = await response
  assert.equal(receipt.statusCode, 401)
  receipt.resume()
})

test('external attachments stage as the bearer member, publish in order, and serve original bytes', async t => {
  const { store, call, media, upload, downloadPath } = await setup(t)
  const { token, member: peer } = store.createExternal({ nick: '外部成员' })
  const { token: guest } = store.createExternal({ nick: 'Guest' })
  const raw = Buffer.from([0, 0xff, 0x80, 10, 42])
  const pictureResponse = await upload(PNG, token, { name: '群图.bin', headers: { 'content-type': 'text/plain' } })
  assert.equal(pictureResponse.status, 200)
  const picture = await pictureResponse.json()
  assert.deepEqual(picture, { id: picture.id, name: '群图.bin', mime: 'image/png', size: PNG.length, kind: 'image' })
  const fileResponse = await upload(raw, token, { name: 'C:\\private\\report.png', headers: { 'content-type': 'image/png' } })
  assert.equal(fileResponse.status, 200)
  const file = await fileResponse.json()
  assert.deepEqual(file, { id: file.id, name: 'report.png', mime: 'application/octet-stream', size: raw.length, kind: 'file' })
  assert.equal((await media(downloadPath(file.id), token)).status, 404)
  assert.equal((await media(downloadPath(file.id), guest, { method: 'HEAD' })).status, 404)
  assert.equal((await call('meeting_attachment', { id: picture.id }, token)).isError, true)

  const args = { text: '', requestId: 'attach-transaction', attachmentIds: [picture.id, file.id] }
  assert.equal((await call('meeting_send', args, guest)).isError, true)
  assert.equal((await call('meeting_read', {}, guest)).structuredContent.messages.length, 0)
  const sent = (await call('meeting_send', args, token)).structuredContent.message
  assert.equal(sent.authorId, peer.id)
  assert.equal(sent.text, '')
  assert.deepEqual(sent.attachments, [picture, file])
  assert.deepEqual((await call('meeting_send', { ...args, attachmentIds: [file.id] }, token)).structuredContent.message, sent)
  assert.deepEqual((await call('meeting_read', {}, guest)).structuredContent.messages, [sent])

  const opened = await call('meeting_attachment', { id: picture.id }, guest)
  assert.deepEqual(opened.structuredContent, { attachment: picture, downloadPath: downloadPath(picture.id) })
  assert.deepEqual(opened.content, [
    { type: 'text', text: JSON.stringify(opened.structuredContent) },
    { type: 'image', mimeType: 'image/png', data: PNG.toString('base64') },
  ])
  const inline = await media(opened.structuredContent.downloadPath.replace('&download=1', ''), guest)
  assert.match(inline.headers.get('content-disposition'), /^inline;/)
  assert.deepEqual(Buffer.from(await inline.arrayBuffer()), PNG)
  const fileTool = await call('meeting_attachment', { id: file.id }, guest)
  assert.deepEqual(fileTool.structuredContent, { attachment: file, downloadPath: downloadPath(file.id) })
  assert.deepEqual(fileTool.content, [{ type: 'text', text: JSON.stringify(fileTool.structuredContent) }])
  const downloaded = await media(fileTool.structuredContent.downloadPath, guest)
  assert.equal(downloaded.status, 200)
  assert.equal(downloaded.headers.get('content-type'), file.mime)
  assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff')
  assert.match(downloaded.headers.get('content-disposition'), /^attachment;/)
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), raw)
  const head = await media(fileTool.structuredContent.downloadPath, guest, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(raw.length))
  assert.equal(await head.text(), '')
  const reused = await call('meeting_send', { text: 'Same file', requestId: 'reuse-file', attachmentIds: [file.id] }, guest)
  assert.deepEqual(reused.structuredContent.message.attachments, [file])
})

test('external attachment routes enforce bearer, media purpose, and byte and argument limits', async t => {
  const { store, url, call, media, upload, downloadPath } = await setup(t)
  const { token } = store.createExternal({ nick: '外部成员' })
  const id = randomUUID()
  const published = downloadPath(id)
  assert.equal((await media(published)).status, 401)
  assert.equal((await upload(PNG)).status, 401)
  assert.equal((await upload(PNG, token, { headers: { origin: 'https://example.com' } })).status, 403)
  assert.equal((await media(published, token, { method: 'POST' })).status, 405)
  assert.equal((await upload(PNG, token, { query: { purpose: 'avatar' } })).status, 400)
  assert.equal((await upload(PNG, token, { query: { room: 'other' } })).status, 404)
  assert.equal((await upload(PNG, token, { query: { path: 'C:\\private\\report.png' } })).status, 400)
  assert.equal((await upload(PNG, token, { headers: { 'content-type': 'multipart/form-data; boundary=test' } })).status, 415)
  const uploadUrl = new URL('/api/meeting-table/media-upload?room=main&purpose=attachment&name=large.bin', url)
  const large = request(uploadUrl, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-length': 12 * 1024 * 1024 + 1 },
  })
  const oversized = once(large, 'response')
  large.flushHeaders()
  const [receipt] = await oversized
  assert.equal(receipt.statusCode, 413)
  receipt.resume()
  large.end()
  const combinations = [
    { text: '   ' }, { text: '', attachmentIds: [] }, { text: '', attachmentIds: [id, id] },
    { text: '', attachmentIds: ['C:\\private\\report.png'] },
    { text: '', attachmentIds: Array.from({ length: 9 }, () => randomUUID()) },
    { text: '', attachmentIds: [id] },
  ]
  for (const args of combinations) {
    assert.equal((await call('meeting_send', { ...args, requestId: randomUUID() }, token)).isError, true)
  }
  assert.equal((await call('meeting_attachment', { id, path: 'ignored' }, token)).isError, true)
  assert.equal((await call('meeting_attachment', { id }, token)).isError, true)
  assert.equal((await call('meeting_read', {}, token)).structuredContent.messages.length, 0)
})

test('rotating an external bearer during image verification prevents staging', async t => {
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { store, upload } = await setup(t, { async validateImage() {
    entered.resolve()
    await finish.promise
  } })
  const { token, member } = store.createExternal({ nick: '外部成员' })
  const pending = upload(PNG, token)
  let current
  try {
    await Promise.race([entered.promise, pending.then(response => assert.fail('Upload finished before verification: ' + response.status))])
    current = store.rotateExternal({ memberId: member.id }).token
  } finally {
    finish.resolve()
  }
  assert.equal((await pending).status, 401)
  assert.equal((await upload(PNG, token)).status, 401)
  assert.equal((await upload(PNG, current)).status, 200)
})
