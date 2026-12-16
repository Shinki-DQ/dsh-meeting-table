import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let bundle
const common = { exports: {} }
vm.runInNewContext(source, {
  module: common,
  window: { __ModuleLoader__: { load(row) { bundle = row } } },
  setTimeout, clearTimeout, AbortController, AbortSignal, URL,
}, { filename: 'client.js' })
const client = common.exports
const plain = value => JSON.parse(JSON.stringify(value))

const row = (seq, fields = {}) => ({ id: 'm' + seq, seq, ...fields })
const snapshot = (messages, fields = {}) => ({
  roomId: 'room', title: 'Test room', revision: 1, latestSeq: messages.at(-1)?.seq || 0, readSeq: 0,
  unread: 0, paused: false, budget: 4, messages, members: [], reminders: [], hasMore: false, ...fields,
})

test('the factory uses the native main and sidebar panel registration contracts', async () => {
  assert.equal(bundle.id, '@local/dsh-meeting-table')
  const imports = []
  const registered = []
  const effects = []
  const listeners = new Map()
  const navigated = []
  const seenCalls = []
  const plugin = bundle.factory(name => { imports.push(name); return {} })
  plugin.apply({
    connection: { rpc: { async call(channel, endpoint, { op, p }) {
      assert.equal(channel, '/api')
      assert.equal(endpoint, 'meeting-table/request')
      seenCalls.push([op, p])
      return { ok: true, value: snapshot([]) }
    } } },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    uiWorkspace: { openSession: id => navigated.push(id) },
    locale: {
      bind: () => key => ({ panel: '会议桌' })[key],
      register: (name, dict) => {
        assert.equal(name, 'local.meeting-table')
        assert.equal(dict.zh.panel, '会议桌')
        assert.equal(dict.en.panel, 'Meeting table')
        for (const copy of [dict.zh, dict.en]) {
          assert.match(copy.fileTooLarge, /12 MiB/)
          assert.match(copy.tooManyFiles, /8/)
          assert.match(copy.filesTooLarge, /24 MiB/)
        }
      },
    },
    slots: {
      inject(slot, apply) { assert.ok(slot); apply() },
      register(options, Component) { registered.push(options); assert.equal(typeof Component, 'function') },
    },
    effect(callback) { effects.push(callback()) },
    on(topic, callback) { listeners.set(topic, callback) },
  })
  try {
    assert.deepEqual(imports, ['react', '@deepseek-ai/dsh-client-ui-primitives'])
    assert.deepEqual(plain(plugin.inject), ['slots', 'layout', 'uiWorkspace', 'locale', 'connection'])
    assert.deepEqual(registered.map(({ name, key, id }) => [name, key ?? id]), [
      ['main', 'meeting-table'], ['sidebar.panellist', 'meeting-table'],
    ])
    assert.equal(registered[1].label(), '会议桌')
    assert.equal(registered[1].inject().store, registered[0].inject().meetingStore)
    assert.equal(registered[0].inject().isActive(), false)
    registered[0].inject().openSession('native-session')
    assert.deepEqual(navigated, ['native-session'])
    await registered[0].inject().meetingStore.sync()
    assert.deepEqual(plain(seenCalls), [['snapshot', { limit: 48 }]])
    assert.equal(typeof listeners.get('connection/reset'), 'function')
  } finally {
    for (const dispose of effects.reverse()) dispose?.()
  }
})

test('the client uses its registered owner route and propagates Host errors', async () => {
  const args = []
  const context = {
    get() { throw Error('unexpected service lookup') },
    connection: { rpc: { call(...params) {
      args.push(params)
      return { ok: true, value: 'connection' }
    } } },
  }
  const request = client.useGateway(context)
  assert.equal(await request('seen', { seq: 9 }), 'connection')
  assert.deepEqual(plain(args), [
    ['/api', 'meeting-table/request', { op: 'seen', p: { seq: 9 } }],
  ])
  context.connection.rpc.call = () => ({ ok: false, error: { code: 'meeting/test', message: 'Request failed' } })
  await assert.rejects(request('send'), { code: 'meeting/test', message: 'Request failed' })
})

test('after pages drain using returned sequences, before pages preserve the tail, and room metadata can change alone', async () => {
  const calls = []
  const store = client.createRoomStore(async (op, p) => {
    assert.equal(op, 'snapshot')
    calls.push(plain(p))
    if (p.before === 10) return snapshot([row(2), row(9)], { revision: 4, latestSeq: 14, paused: true })
    if (p.after === 10) return snapshot([row(12), row(11), row(12, { eyes: 1 })], { revision: 2, latestSeq: 14, hasMore: true })
    if (p.after === 12) return snapshot([row(13), row(14)], { revision: 3 })
    if (p.after === 14) return snapshot([], { revision: 5, latestSeq: 14, paused: false, budget: 0,
      reminders: [{ id: 'r', kind: 'wait', status: 'answered' }] })
    return snapshot([row(10)], { hasMore: true })
  })
  try {
    await store.sync()
    await store.sync()
    assert.deepEqual(plain(store.getSnapshot().messages.map(m => m.seq)), [10, 11, 12, 13, 14])
    assert.equal(store.getSnapshot().messages.find(m => m.seq === 12).eyes, 1)
    assert.equal(store.getSnapshot().hasOlder, true)
    assert.equal(await store.more(), true)
    assert.equal(store.getSnapshot().room.paused, true)
    await store.sync()
    assert.deepEqual(plain(store.getSnapshot().messages.map(m => m.seq)), [2, 9, 10, 11, 12, 13, 14])
    assert.equal(store.getSnapshot().hasOlder, false)
    assert.equal(store.getSnapshot().room.budget, 0)
    assert.equal(store.getSnapshot().room.reminders[0].type, 'wait')
    assert.equal(store.getSnapshot().room.reminders[0].status, 'resolved')
    assert.deepEqual(calls, [{ limit: 48 }, { after: 10, limit: 48 }, { after: 12, limit: 48 },
      { before: 10, limit: 48 }, { after: 14, limit: 48 }])
  } finally {
    store.dispose()
  }
})

test('read acknowledgment covers only the sequences displayed and can retry a failed request', async () => {
  const calls = []
  let fail = true
  const store = client.createRoomStore(async (op, p) => {
    if (op === 'seen') {
      calls.push(p.seq)
      if (fail) { fail = false; throw new Error('interrupted') }
      return 1
    }
    return snapshot(p.after ? [] : [row(3), row(6)], { latestSeq: 8, readSeq: 1 })
  })
  try {
    await store.sync()
    assert.deepEqual(calls, [])
    await store.seen([1, 3, 3, 6, 9])
    await store.seen([3, 6])
    assert.deepEqual(calls, [3, 3, 6])
    await store.sync()
    assert.equal(store.getSnapshot().room.readSeq, 1)
    await store.seen([3, 6])
    assert.deepEqual(calls, [3, 3, 6])
  } finally {
    store.dispose()
  }
  assert.equal(client.isRowVisible({ top: 75, bottom: 125, height: 50 }, { top: 100, bottom: 200 }), true)
  assert.equal(client.isRowVisible({ top: 190, bottom: 240, height: 50 }, { top: 100, bottom: 200 }), false)
})

test('a newer room revision refreshes reactions in the visible history without discarding newer rows', async () => {
  let revision = 1
  const queries = []
  const store = client.createRoomStore(async (op, query) => {
    assert.equal(op, 'snapshot')
    queries.push(plain(query))
    const meta = { latestSeq: 100, readSeq: 100, revision }
    if (query.before === 70) return snapshot([row(8), row(9)], meta)
    if (query.before === 10) return snapshot([row(8, { eyes: 1 }), row(9)], meta)
    if (query.after === 100) return snapshot([], meta)
    return snapshot([row(70), row(100)], { ...meta, hasMore: true })
  })
  try {
    await store.sync()
    await store.more()
    store.setActive(true)
    await store.sync()
    await store.observeRows([8, 9])
    revision = 2
    await store.sync()
    assert.equal(store.getSnapshot().messages[0].eyes, 1)
    assert.deepEqual(plain(store.getSnapshot().messages.map(m => m.seq)), [8, 9, 70, 100])
    assert.deepEqual(queries.slice(-2), [{ after: 100, limit: 48 }, { before: 10, limit: 48 }])
  } finally {
    store.dispose()
  }
})

test('a failed send survives a reload and retries the same immutable request without erasing a newer draft', async () => {
  const saved = new Map()
  const storage = { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k) }
  let id = 0
  let fail = true
  const requests = []
  const send = async p => {
    requests.push(plain(p))
    if (fail) throw new Error('response lost')
  }
  const makeId = () => 'request-' + ++id
  const draft = client.createDraftStore(storage, send, makeId)
  draft.edit('room', d => ({ ...d, text: '第一条', mentions: ['agent-2'],
    quote: { id: 'm1', seq: 1 }, wait: { targetId: 'agent-2', minutes: 5 } }))
  draft.edit('separate-room', d => ({ ...d, text: '另一间' }))
  assert.equal(await draft.submit('room'), false)
  assert.equal(await draft.submit('room'), false)
  const reloaded = client.createDraftStore(storage, send, makeId)
  assert.equal(reloaded.get('room').draft.text, '第一条')
  assert.equal(reloaded.get('separate-room').draft.text, '另一间')
  reloaded.edit('room', d => ({ ...d, text: '之后编辑的内容' }))
  fail = false
  assert.equal(await reloaded.submit('room', true), true)
  assert.deepEqual(requests[0], {
    requestId: 'request-1', text: '第一条', mentions: ['agent-2'],
    replyTo: 'm1', wait: { targetId: 'agent-2', minutes: 5 },
  })
  assert.deepEqual(requests[1], requests[0])
  assert.equal(reloaded.get('room').draft.text, '之后编辑的内容')
  assert.equal(await reloaded.submit('room'), true)
  assert.equal(requests[2].requestId, 'request-2')
  assert.equal(reloaded.get('room').draft.text, '')
})

test('a skipped reminder leaves a successful send and clears feedback on the next send', async () => {
  const send = async p => p.wait ? { waitWarning: 'invalidWaitTarget' } : {}
  const drafts = client.createDraftStore(memoryStorage(), send, () => 'request')
  drafts.edit('room', d => ({ ...d, text: '收到', wait: { targetId: '', minutes: 0 } }))
  assert.equal(await drafts.submit('room'), true)
  assert.equal(drafts.get('room').waitWarning, 'invalidWaitTarget')
  assert.equal(drafts.get('room').draft.text, '')
  assert.equal(drafts.get('room').pending, null)
  drafts.edit('room', d => ({ ...d, text: '下一条' }))
  assert.equal(await drafts.submit('room'), true)
  assert.equal(drafts.get('room').waitWarning, null)
})

test('mention parsing, keyboard decisions, and rebind search handle Chinese and same-name sessions', () => {
  assert.equal(client.mentionAt('me@local', 8), null)
  assert.deepEqual(plain(client.mentionAt('请看，＠甲', 5)), { start: 3, end: 5, query: '甲' })
  assert.equal(client.composerKey({ key: 'Enter', isComposing: true }, false, true, true), null)
  assert.equal(client.composerKey({ key: 'Enter', keyCode: 229 }, false, false, false), null)
  assert.equal(client.composerKey({ key: 'Enter', shiftKey: true }, false, false, false), null)
  assert.equal(client.composerKey({ key: 'Enter', shiftKey: true }, false, true, false), null)
  assert.equal(client.composerKey({ key: 'Enter' }, true, true, false), null)
  assert.equal(client.composerKey({ key: 'Enter' }, false, true, false), 'hold')
  assert.equal(client.composerKey({ key: 'Enter' }, false, true, true), 'choose')
  assert.equal(client.composerKey({ key: 'Enter' }, false, false, false), 'send')
  assert.equal(client.composerKey({ key: 'Escape' }, false, true, false), 'dismiss')
  assert.equal(client.memberMatches({ nick: '甲', number: 2, title: 'Sample notes' }, '＃０２'), true)
  assert.equal(client.memberMatches({ nick: '甲', number: 2, title: 'Sample notes' }, 'sample'), true)
  const sessions = [
    { sessionId: 's1', title: 'DSH', cwd: 'C:/one' },
    { sessionId: 's2', title: 'DSH', cwd: 'D:/two' },
  ]
  const members = [{ sessionId: 's1', id: 'm1' }]
  assert.deepEqual(client.sessionOptions(sessions, members, undefined, 'dsh').map(session => session.sessionId), ['s2'])
  assert.deepEqual(client.sessionOptions(sessions, members, 'm1', 'C:/one').map(session => session.sessionId), ['s1'])
})

const dto = (id, extra = {}) => ({ id, name: id + '.png', mime: 'image/png', size: 3, kind: 'image', ...extra })
const file = (name, type = 'image/png') => new File([new Uint8Array([0, 32, 255])], name, { type })

function memoryStorage() {
  const values = new Map()
  return {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key), values,
  }
}

const members = new Map(['human', 'memberA', 'cat'].map(id => [id, { id }]))
const mention = { id: 'm1', authorId: 'memberA', mentions: ['human'], text: '请看' }
const broadcast = { id: 'm2', authorId: 'cat', mentions: ['human', 'memberA'], all: true }
const ordinary = { id: 'm3', authorId: 'memberA', mentions: ['cat'], text: '@human' }

test('a definite Host rollback unlocks the draft with all of its data and a fresh request ID', async () => {
  const storage = memoryStorage()
  const requests = []
  const gateway = client.useGateway({ connection: { rpc: { async call(_channel, _method, { p }) {
    requests.push(plain(p))
    return requests.length === 1
      ? { ok: false, error: { code: 'meeting/request-failed', message: 'Fix the draft' } }
      : { ok: true, value: null }
  } } } })
  let id = 0
  const store = client.createDraftStore(storage, p => gateway('send', p), () => 'send-' + ++id)
  store.edit('main', d => client.withQuote({
    ...d, text: '原草稿', attachments: [dto('old')], wait: { targetId: 'memberA', minutes: 4 },
  }, mention, 'memberA'))
  const { draft } = store.get('main')
  assert.equal(await store.submit('main'), false)
  assert.equal(store.get('main').pending, null)
  assert.equal(store.get('main').sending, false)
  assert.equal(store.get('main').error.message, 'Fix the draft')
  assert.equal(store.get('main').draft, draft)
  assert.equal(JSON.parse([...storage.values.values()][0]).pending, null)
  store.edit('main', d => ({ ...d, text: '修好的草稿' }))
  assert.equal(await store.submit('main'), true)
  assert.deepEqual(requests, [
    { requestId: 'send-1', text: '原草稿', mentions: ['memberA'], replyTo: 'm1',
      wait: { targetId: 'memberA', minutes: 4 }, attachmentIds: ['old'] },
    { requestId: 'send-2', text: '修好的草稿', mentions: ['memberA'], replyTo: 'm1',
      wait: { targetId: 'memberA', minutes: 4 }, attachmentIds: ['old'] },
  ])
})

test('a failed transport still retries an old saved request verbatim before a rollback releases the newer draft', async () => {
  const storage = memoryStorage()
  const key = '@local/dsh-meeting-table:draft:v1:main'
  const pending = { requestId: 'legacy', text: '旧草稿', replyTo: 'm1', attachmentIds: ['old'] }
  storage.setItem(key, JSON.stringify({
    draft: { text: pending.text, quote: { id: 'm1' }, attachments: [dto('old')] }, pending,
  }))
  const requests = []
  const rollback = Promise.withResolvers()
  const transportError = Object.assign(new Error('Connection lost'), { code: 'meeting/request-failed' })
  const gateway = client.useGateway({ connection: { rpc: { async call(_channel, _method, { p }) {
    requests.push(plain(p))
    if (requests.length === 1) throw transportError
    if (requests.length === 2) return rollback.promise
    return { ok: true, value: null }
  } } } })
  const store = client.createDraftStore(storage, p => gateway('send', p), () => 'new-id')
  assert.equal(await store.submit('main', true), false)
  assert.deepEqual(plain(store.get('main').pending), pending)
  assert.equal(await store.submit('main'), false)
  const retrying = store.submit('main', true)
  store.edit('main', d => ({ ...d, text: '新草稿', quote: null, attachments: [dto('new')] }))
  rollback.resolve({ ok: false, error: { code: 'meeting/request-failed', message: 'Old attachment expired' } })
  assert.equal(await retrying, false)
  const reloaded = client.createDraftStore(storage, p => gateway('send', p), () => 'new-id')
  assert.equal(reloaded.get('main').pending, null)
  assert.equal(await reloaded.submit('main'), true)
  assert.deepEqual(requests, [pending, pending, { requestId: 'new-id', text: '新草稿', attachmentIds: ['new'] }])
})

test('only replies to messages that structurally addressed the owner default to @author', () => {
  assert.equal(client.replyTarget(mention, 'human', members), 'memberA')
  assert.equal(client.replyTarget(broadcast, 'human', members), 'cat')
  assert.equal(client.replyTarget({ ...broadcast, mentions: ['memberA'] }, 'human', members), null)
  assert.equal(client.replyTarget(ordinary, 'human', members), null)
  assert.equal(client.replyTarget({ ...broadcast, authorId: 'human' }, 'human', members), null)
  assert.equal(client.replyTarget({ ...broadcast, authorId: 'gone' }, 'human', members), null)
  assert.equal(client.replyTarget({ ...mention, kind: 'system' }, 'human', members), null)
  const store = client.createDraftStore(null, () => {})
  const wire = () => plain(client.encodeDraft(store.get('main').draft))
  const quote = row => store.edit('main', d => client.withQuote(d, row, row && client.replyTarget(row, 'human', members)))
  quote(mention)
  assert.deepEqual(wire(), { text: '', mentions: ['memberA'], replyTo: 'm1' })
  quote(mention)
  assert.deepEqual(wire().mentions, ['memberA'])
  quote(broadcast)
  assert.deepEqual(wire(), { text: '', mentions: ['cat'], replyTo: 'm2' })
  quote(ordinary)
  assert.deepEqual(wire(), { text: '', mentions: [], replyTo: 'm3' })
  quote(null)
  assert.deepEqual(wire(), { text: '' })
})

test('removing or replacing the default keeps the quote and preserves deliberate selections across reload', async () => {
  const storage = memoryStorage()
  const sent = []
  const store = client.createDraftStore(storage, () => {})
  store.edit('main', d => client.withQuote({ ...d, text: '回复' }, mention, 'memberA'))
  store.edit('main', d => client.selectMention(d, 'cat'))
  store.edit('main', d => client.selectMention(d, 'cat'))
  assert.deepEqual(plain(client.encodeDraft(store.get('main').draft)), { text: '回复', mentions: ['cat'], replyTo: 'm1' })
  store.edit('main', d => client.removeMention(d, 'cat'))
  store.edit('main', d => client.withQuote(d, mention, 'memberA'))
  const reload = client.createDraftStore(storage, p => sent.push(plain(p)), () => 'send-1')
  await reload.submit('main')
  assert.deepEqual(sent, [{ requestId: 'send-1', text: '回复', mentions: [], replyTo: 'm1' }])
  store.edit('main', d => client.selectMention(d, null))
  assert.deepEqual(plain(client.encodeDraft(store.get('main').draft)), { text: '回复', mentions: [], all: true, replyTo: 'm1' })
  store.edit('main', d => client.withQuote(client.removeMention(d, null), null))
  assert.deepEqual(plain(client.encodeDraft(store.get('main').draft)), { text: '回复', mentions: [] })
})

test('uploads retain quote and mention state, only persist DTOs, and can be cancelled or retried', async () => {
  const storage = memoryStorage()
  const started = []
  const upload = (room, purpose, file, signal) => {
    const wait = Promise.withResolvers()
    started.push({ room, purpose, file, signal, ...wait })
    return wait.promise
  }
  const store = client.createDraftStore(storage, () => {}, () => 'send-1', upload)
  const image = file('待上传.png')
  const other = file('移除.png')
  store.edit('main', d => client.withQuote({ ...d, text: '一起看' }, mention, 'memberA'))
  store.addFiles('main', [image, other])
  const [first, second] = store.get('main').uploads
  assert.deepEqual(started.map(x => [x.room, x.purpose, x.file.name]), [['main', 'attachment', image.name]])
  assert.equal(await store.submit('main'), false)
  assert.doesNotMatch([...storage.values.values()][0], /待上传|移除|controller|file|bytes/)
  started[0].reject(new Error('HTTP 500'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.get('main').uploads[0].error.message, 'HTTP 500')
  assert.equal(await store.submit('main'), false)
  assert.deepEqual(started.map(x => x.file.name), [image.name, other.name])
  store.removeUpload('main', second.id)
  assert.equal(started[1].signal.aborted, true)
  started[1].resolve(dto('cancelled'))
  await new Promise(resolve => setImmediate(resolve))
  const retry = store.retryUpload('main', first.id)
  started[2].resolve(dto('shared', { bytes: [0, 32, 255] }))
  await retry
  const { draft, uploads } = store.get('main')
  assert.equal(uploads.length, 0)
  assert.deepEqual(plain(draft.attachments), [dto('shared')])
  assert.deepEqual(plain(draft.mentions), ['memberA'])
  assert.equal(draft.quote.id, 'm1')
  const saved = JSON.parse([...storage.values.values()][0])
  assert.deepEqual(saved.draft.attachments, [dto('shared')])
  assert.equal(Object.hasOwn(saved, 'uploads'), false)
})

test('file selection checks the whole batch before upload and counts staged and queued files', async t => {
  const MiB = 1024 * 1024
  const started = []
  const upload = Promise.withResolvers()
  const store = client.createDraftStore(null, () => {}, undefined, (_room, _purpose, file) => {
    started.push(file.name)
    return upload.promise
  })
  t.after(() => store.dispose())
  const staged = dto('staged', { size: 12 * MiB - 6 })
  const full = { name: 'full.bin', size: 12 * MiB }
  const small = { name: 'small.bin', size: 1 }
  store.edit('main', d => ({ ...d, text: '草稿', attachments: [staged] }))

  store.addFiles('main', [small, { name: 'too-big.bin', size: full.size + 1 }])
  assert.equal(store.get('main').fileError, 'fileTooLarge')
  store.addFiles('main', [full, { name: 'over-total.bin', size: 7 }])
  assert.equal(store.get('main').fileError, 'filesTooLarge')
  assert.equal(store.get('main').uploads.length, 0)
  assert.deepEqual(started, [])

  store.addFiles('main', [full, ...Array(6).fill(small)])
  assert.deepEqual(started, [full.name])
  assert.equal(store.get('main').fileError, null)
  assert.equal(store.get('main').uploads.length, 7)
  store.addFiles('main', [small])
  assert.equal(store.get('main').fileError, 'tooManyFiles')
  assert.equal(store.get('main').uploads.length, 7)

  store.removeUpload('main', store.get('main').uploads.at(-1).id)
  assert.equal(store.get('main').fileError, null)
  store.addFiles('main', [{ name: 'one-byte-over.bin', size: 2 }])
  assert.equal(store.get('main').fileError, 'filesTooLarge')
  assert.equal(store.get('main').draft.text, '草稿')
  assert.deepEqual(plain(store.get('main').draft.attachments), [staged])
  upload.reject(new Error('Upload unavailable'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.get('main').uploads[0].error.message, 'Upload unavailable')
  store.addFiles('main', [{ name: 'still-one-byte-over.bin', size: 2 }])
  assert.equal(store.get('main').fileError, 'filesTooLarge')
})

test('attachment-only sends retry the exact payload and keep newer attachments in the draft', async () => {
  const storage = memoryStorage()
  const requests = []
  const endpoint = async p => {
    requests.push(plain(p))
    if (requests.length === 1) throw Error('Lost response')
  }
  const store = client.createDraftStore(storage, endpoint, () => 'send-1')
  store.edit('main', d => ({ ...d, attachments: [dto('first')], mentionsExplicit: true }))
  assert.equal(await store.submit('main'), false)
  const reloaded = client.createDraftStore(storage, endpoint, () => 'send-2')
  reloaded.edit('main', d => ({ ...d, text: '下一条', attachments: [...d.attachments, dto('next')] }))
  assert.equal(await reloaded.submit('main', true), true)
  assert.deepEqual(requests, [0, 1].map(() => ({ requestId: 'send-1', text: '', mentions: [], attachmentIds: ['first'] })))
  assert.deepEqual(plain(reloaded.get('main').draft.attachments), [dto('next')])
  assert.equal(await reloaded.submit('main'), true)
  assert.equal(requests[2].requestId, 'send-2')
  assert.equal(requests[2].text, '下一条')
  assert.deepEqual(requests[2].attachmentIds, ['next'])
})

test('retrying a pre-upgrade pending quote preserves the omitted mentions and clears its unchanged draft', async () => {
  const storage = memoryStorage()
  const pending = { requestId: 'legacy', text: '旧草稿', replyTo: 'm1' }
  storage.setItem('@local/dsh-meeting-table:draft:v1:main', JSON.stringify({
    draft: { text: pending.text, quote: { id: 'm1' }, mentions: [], all: false }, pending,
  }))
  const store = client.createDraftStore(storage, p => assert.deepEqual(plain(p), pending))
  assert.equal(await store.submit('main', true), true)
  assert.equal(store.get('main').draft.text, '')
  assert.equal(storage.values.size, 0)
})

test('media sends raw POST bytes over the native route and downloads original bytes through the desktop bridge', async () => {
  const calls = []
  const nativeSaves = []
  const urls = new Map()
  const image = file('会议 & #.png')
  const env = {
    AbortController, AbortSignal,
    __DSH_TRANSPORT__: { ownsHost: true, streamBaseUrl: 'ws://unused.invalid' },
    async fetch(path, init) {
      calls.push([path, init])
      return init.method === 'POST' ? Response.json(dto('id /?#')) : new Response(image)
    },
    URL: {
      createObjectURL(blob) { urls.set('blob:fixture', blob); return 'blob:fixture' },
      revokeObjectURL(url) { urls.delete(url) },
    },
    dshDesktop: { fileActions: { async save(p) {
      nativeSaves.push({ ...p, bytes: [...new Uint8Array(await urls.get(p.url).arrayBuffer())] })
    } } },
  }
  const media = client.createMediaClient(env)
  assert.equal(media.imagePath('main', 'id /?#'), '/api/meeting-table/media?room=main&id=id%20%2F%3F%23')
  const ready = await media.upload('main', 'attachment', image)
  assert.equal(ready.id, 'id /?#')
  const [[path, init]] = calls
  assert.equal(path, '/api/meeting-table/media-upload?room=main&purpose=attachment&name=' + encodeURIComponent(image.name))
  assert.equal(init.body, image)
  assert.equal(init.headers['content-type'], 'application/octet-stream')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.redirect, 'error')
  await media.download('main', ready)
  assert.equal(calls[1][0], '/api/meeting-table/media?room=main&id=id%20%2F%3F%23&download=1')
  assert.deepEqual(nativeSaves, [{ url: 'blob:fixture', name: ready.name, mode: 'download', mediaType: ready.mime, bytes: [0, 32, 255] }])
  assert.equal(urls.size, 0)
  media.dispose()
})

test('a tunneled carrier handles raw upload and binary reads without document URLs', async () => {
  const calls = []
  const env = {
    AbortController, AbortSignal, URL,
    fetch: () => { throw Error('unexpected page fetch') },
    __DSH_FILE_UPLOAD__: { async fetch(path, init) {
      calls.push(['upload', path, init])
      return Response.json(dto('avatar'))
    } },
    __DSH_TRANSPORT__: { async fetch(path, init) {
      calls.push(['read', path, init])
      return new Response(file('avatar.png'))
    } },
  }
  const media = client.createMediaClient(env)
  assert.equal(media.imagePath, null)
  const controller = new AbortController()
  const result = await media.upload('main', 'avatar', file('avatar.png'), controller.signal)
  assert.equal(result.id, 'avatar')
  controller.abort()
  assert.equal(calls[0][2].signal.aborted, true)
  assert.match(calls[0][1], /purpose=avatar/)
  const src = await media.image('main', result)
  assert.equal(calls[1][1], '/api/meeting-table/media?room=main&id=avatar')
  assert.match(src, /^blob:/)
  media.releaseImage(src)
  env.__DSH_TRANSPORT__.fetch = () => new Response('<script>fixture</script>', { headers: { 'Content-Type': 'text/html' } })
  await assert.rejects(() => media.image('main', result), /meeting\/invalid-image/)
  media.dispose()
})

function mountAvatar(media) {
  const hooks = []
  const effects = []
  let next = 0
  function scheduleEffect(effect, deps) {
    const index = next++
    const previous = hooks[index]
    if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return
    effects.push(() => {
      previous?.cleanup?.()
      hooks[index] = { deps, cleanup: effect() }
    })
  }
  const { Avatar } = client.components({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = next++
      hooks[index] ||= { value: initial }
      return [hooks[index].value, value => { hooks[index].value = value }]
    },
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  })
  return {
    render(id) {
      next = 0
      const node = Avatar({ nick: '甲', avatar: dto(id), roomId: 'main', media, retryLabel: 'Retry avatar' })
      for (const run of effects.splice(0)) run()
      return node
    },
    unmount() { for (const hook of hooks) hook?.cleanup?.() },
  }
}

test('failed avatars get one fresh attempt per recovery or explicit retry, without polling healthy or broken images', async t => {
  const reads = []
  const attempts = []
  let online = true
  let readable = false
  const media = client.createMediaClient({
    AbortController, AbortSignal, URL,
    async fetch(path, { cache }) {
      reads.push([path, cache])
      return readable ? new Response(file('avatar.png')) : new Response(null, { status: 503 })
    },
  })
  const loadImage = media.image
  media.image = (...args) => {
    const attempt = loadImage(...args)
    attempts.push(attempt)
    return attempt
  }
  const room = client.createRoomStore(async () => {
    if (!online) throw new Error('Disconnected')
    return snapshot([])
  }, media.retryAvatars)
  const failed = mountAvatar(media)
  const healthy = mountAvatar(media)
  t.after(() => { failed.unmount(); healthy.unmount(); room.dispose(); media.dispose() })
  const renderedImage = node => node.children[0]
  const render = () => failed.render('same-id')
  const healthySrc = renderedImage(healthy.render('healthy-id')).props.src
  const path = '/api/meeting-table/media?room=main&id=same-id'

  await room.sync()
  assert.equal(renderedImage(render()).props.src, path)
  renderedImage(render()).props.onError()
  assert.equal(render().type, 'button')
  await room.sync()
  assert.equal(renderedImage(render()), '甲')
  online = false
  await room.sync()
  render()
  assert.deepEqual(reads, [])

  online = true
  await room.sync()
  render()
  assert.equal(attempts.length, 1)
  await assert.rejects(attempts[0], /HTTP 503/)
  assert.equal(render().type, 'button')
  for (let i = 0; i < 3; i++) {
    await room.sync()
    assert.equal(render().type, 'button')
  }
  assert.equal(renderedImage(healthy.render('healthy-id')).props.src, healthySrc)
  assert.deepEqual(reads, [[path, 'no-store']])

  readable = true
  const retry = render()
  retry.props.onClick()
  retry.props.onClick()
  render()
  assert.equal(attempts.length, 2)
  const manualSrc = await attempts[1]
  assert.equal(renderedImage(render()).props.src, manualSrc)
  assert.deepEqual(reads, [[path, 'no-store'], [path, 'no-store']])

  renderedImage(render()).props.onError()
  assert.equal(render().type, 'button')
  await room.reconnect()
  render()
  assert.equal(attempts.length, 3)
  const recoveredSrc = await attempts[2]
  assert.equal(renderedImage(render()).props.src, recoveredSrc)
  assert.equal(reads.length, 3)
  await room.reconnect()
  assert.match(renderedImage(render()).props.src, /^blob:/)
  assert.equal(reads.length, 3)

  const changed = failed.render('new-id')
  assert.equal(renderedImage(changed).props.src, '/api/meeting-table/media?room=main&id=new-id')
  assert.equal(reads.length, 3)
})

test('Web downloads trigger a file save using a temporary URL and release it on disposal', async () => {
  const events = []
  const link = { click() { events.push(['click', this.href, this.download]) }, remove() { events.push(['remove']) } }
  const media = client.createMediaClient({
    AbortController, AbortSignal, setTimeout, clearTimeout,
    async fetch(path) {
      assert.equal(path, '/api/meeting-table/media?room=main&id=doc&download=1')
      return new Response('file contents', { headers: { 'content-type': 'application/octet-stream' } })
    },
    URL: {
      createObjectURL(blob) { events.push(['blob', blob.size]); return 'blob:fixture' },
      revokeObjectURL(url) { events.push(['revoke', url]) },
    },
    document: { createElement: () => link, body: { append() {} } },
  })
  try {
    await media.download('main', dto('doc', { kind: 'file', name: '文档.txt' }))
  } finally { media.dispose() }
  assert.deepEqual(events, [['blob', 13], ['click', 'blob:fixture', '文档.txt'], ['remove'], ['revoke', 'blob:fixture']])
})

test('URL tokenization preserves literal text and only builds credential-free HTTP(S) links', () => {
  const text = '<b>字</b>\n(https://a.test/a(b))，HTTP://b.test/；javascript:alert(1) file:///C:/a ' +
    'javascript:https://bad.test data:https://bad.test https://u:p@private.test/ https://c.test/x?a=1&b=ok。'
  const parts = plain(client.textWithLinks(text))
  assert.equal(parts.map(part => part.text ?? part).join(''), text)
  assert.deepEqual(parts.filter(part => part.href).map(part => part.href),
    ['https://a.test/a(b)', 'http://b.test/', 'https://c.test/x?a=1&b=ok'])
})

test('anchored menu flips and clamps inside the panel or drawer, and clipboard file items are supported', () => {
  const bounds = { left: 390, right: 650, top: 40, bottom: 600 }
  assert.deepEqual(plain(client.menuPlacement({ right: 644, top: 75, bottom: 105 }, bounds, 240, 150)),
    { left: 404, top: 111, maxHeight: 483 })
  assert.deepEqual(plain(client.menuPlacement({ right: 430, top: 540, bottom: 570 }, bounds, 240, 150)),
    { left: 396, top: 384, maxHeight: 488 })
  const image = file('paste.png')
  assert.equal(client.filesFromTransfer({ items: [{ kind: 'file', getAsFile: () => image }] })[0], image)
  assert.equal(client.filesFromTransfer({ files: [image] })[0], image)
})

test('the member menu uses the clipped portion of its anchor until no area is visible', () => {
  const bounds = { left: 390, right: 650, top: 40, bottom: 600 }
  const clip = { left: 400, right: 642, top: 510, bottom: 575 }
  const anchor = { left: 620, right: 646, top: 496, bottom: 524 }
  const visible = client.visibleMenuAnchor(anchor, clip, bounds)
  assert.deepEqual(plain(visible), { left: 620, right: 642, top: 510, bottom: 524 })
  assert.deepEqual(plain(client.menuPlacement(visible, bounds, 240, 150)), { left: 402, top: 354, maxHeight: 458 })
  assert.deepEqual(plain(client.visibleMenuAnchor({ ...anchor, top: 563, bottom: 591 }, clip, bounds)),
    { left: 620, right: 642, top: 563, bottom: 575 })
  assert.equal(client.visibleMenuAnchor({ ...anchor, bottom: 510 }, clip, bounds), null)
  assert.equal(client.visibleMenuAnchor({ ...anchor, left: 642 }, clip, bounds), null)
  assert.equal(client.visibleMenuAnchor(anchor, clip, { ...bounds, bottom: 510 }), null)
})
