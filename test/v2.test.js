import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openStore } from '../store.js'
import { createOperations } from '../operations.js'
import { registerPhones } from '../tools.js'

const tasks = new WeakMap()
function cleanup(t, fn) {
  if (!tasks.has(t)) {
    const stack = []
    tasks.set(t, stack)
    t.after(() => { for (const release of stack.reverse()) release() })
  }
  tasks.get(t).push(fn)
}
function setup(t, path = ':memory:', mediaOptions) {
  const store = openStore(path, mediaOptions)
  cleanup(t, () => store.close())
  const ops = createOperations(store, { kick() {}, hydrateMembers: async members => members })
  const bind = name => store.bind({ sessionId: name, nick: name })
  return { store, ops, bind, human: store.humanId }
}
const post = (s, actor, text, extra = {}) => s.send(actor, { text, requestId: text, ...extra })
const agent = member => ({ id: member.sessionId, session: { id: member.sessionId, header: {} } })

async function upload(store, purpose, name, bytes) {
  const [route] = store.media.routes()
  const query = new URLSearchParams({ room: 'main', purpose, name })
  const response = await route.fetch(new Request(`http://meeting.test${route.path}?${query}`, {
    method: 'POST', body: bytes, headers: { 'content-type': 'application/octet-stream' },
  }))
  const json = await response.json()
  assert.equal(response.status, 200, JSON.stringify(json))
  return json
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-v2-test-'))
  function removeCreatedDirectory(current) {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, item.name)
      if (item.isDirectory()) removeCreatedDirectory(path)
      else unlinkSync(path)
    }
    rmdirSync(current)
  }
  cleanup(t, () => removeCreatedDirectory(dir))
  return dir
}

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64')

test('the actual quoted message determines who is addressed and which phones wake', t => {
  const { store: s, ops, bind, human } = setup(t)
  const memberB = bind('乙'), memberC = bind('丙'), memberD = bind('丁')
  const first = post(s, memberB.id, '请丙看一下', { mentions: [memberC.id], wait: { targetId: memberC.id } })
  const reply = (text, extra = {}) => ops.session(agent(memberC), 'send', { text, requestId: text, replyTo: first.id, ...extra })
  const direct = reply('先回乙'), quiet = reply('仅引用', { mentions: [] }), redirected = reply('补给丁', { mentions: [memberD.id] })
  for (const message of [direct, quiet, redirected]) assert.equal(message.quote.id, first.id)
  assert.deepEqual([direct.mentions, quiet.mentions, redirected.mentions], [[memberB.id], [], [memberD.id]])
  assert.deepEqual(s.prepare(memberB.id, { requestId: 'memberB' }).triggers.map(row => row.id), [direct.id])
  assert.deepEqual(s.prepare(memberD.id, { requestId: 'memberD' }).triggers.map(row => row.id), [redirected.id])
  assert.equal(s.snapshot(memberB.id).reminders[0].status, 'answered')
  const all = post(s, human, '全体', { all: true })
  const later = bind('后来入群')
  assert.deepEqual(post(s, later.id, '补读旧广播', { replyTo: all.id }).mentions, [])
  assert.deepEqual(post(s, memberD.id, '回广播', { replyTo: all.id }).mentions, [human])
  assert.deepEqual(post(s, later.id, '旁听者引用', { replyTo: first.id }).mentions, [])
})

test('a final system notice persists once across a restart, with paging, without recipient work or timer effects', t => {
  const path = join(scratch(t), 'room.sqlite')
  const { store: a, bind, human } = setup(t, path)
  const who = bind('收件人'), observer = bind('全收者')
  const q = post(a, human, '触发消息', { mentions: [who.id], wait: { targetId: who.id } })
  a.phone(observer.id, { action: 'mode', mode: 'all' })
  const batch = a.prepare(who.id, { requestId: 'claim-one' })
  assert.equal(a.trackTurn(batch.id, observer.sessionId, 3), false)
  assert.equal(a.trackTurn(batch.id, who.sessionId, 3), true)
  a.markBatch(batch.id, 'claimed')
  a.close()
  const { store: s } = setup(t, path)
  assert.equal(s.pendingTurns()[0].turn, 3)
  const initialBudget = s.snapshot(human).budget
  const text = '504 Gateway Timeout\nAuthorization: [已遮盖]'
  const notice = s.finishTurn(who.sessionId, 3, text)
  assert.equal(notice.kind, 'system')
  assert.equal(notice.text, text)
  assert.equal(notice.authorId, null)
  assert.deepEqual(notice.system, { batchId: batch.id, turn: 3, memberId: who.id, memberNick: who.nick, triggerIds: [q.id] })
  assert.equal(s.finishTurn(who.sessionId, 3, 'duplicate'), null)
  assert.equal(s.snapshot(human).budget, initialBudget)
  assert.deepEqual(s.candidates(), [])
  assert.equal(s.snapshot(human).reminders[0].status, 'pending')
  assert.deepEqual(s.read(who.id, { after: q.seq }).messages.map(row => row.id), [notice.id])
  const last = post(s, human, '下一条')
  assert.deepEqual(s.snapshot(human, { before: last.seq, limit: 1 }).messages.map(m => m.id), [notice.id])
  assert.deepEqual(s.snapshot(human, { after: 0, limit: 2 }).messages.map(m => m.id), [q.id, notice.id])
  assert.equal(s.snapshot(human, { after: 0, limit: 2 }).hasMore, true)
  assert.throws(() => post(s, who.id, '系统行不能被假装成点名', { replyTo: notice.id }))
})

test('an unrelated final notice preserves an already prepared delivery', t => {
  const { store: s, bind, human } = setup(t)
  const one = bind('甲'), two = bind('乙')
  post(s, human, '同时通知两位', { mentions: [one.id, two.id] })
  const a = s.prepare(one.id, { requestId: 'claim-a' })
  const b = s.prepare(two.id, { requestId: 'deliver-b' })
  s.trackTurn(a.id, one.sessionId, 1)
  s.markBatch(a.id, 'claimed')
  assert.equal(s.canDispatch(b.id), true)
  s.finishTurn(one.sessionId, 1, '测试失败')
  assert.equal(s.canDispatch(b.id), true)
  post(s, one.id, '新的群发言')
  assert.equal(s.canDispatch(b.id), false)
})

test('a completed batch or a rebind cannot leak another session turn to the room', t => {
  const { store: s, human, bind } = setup(t)
  const who = bind('会话1')
  post(s, human, '叫成员', { mentions: [who.id] })
  const batch = s.prepare(who.id, { requestId: 'batch' })
  s.trackTurn(batch.id, who.sessionId, 1)
  s.markBatch(batch.id, 'claimed')
  s.bind({ memberId: who.id, sessionId: '会话2' })
  assert.equal(s.finishTurn(who.sessionId, 1, '旧轮次'), null)
  assert.equal(s.trackTurn(batch.id, who.sessionId, 2), false)
  assert.equal(s.finishTurn('会话2', 1, '其他轮次'), null)
  assert.deepEqual(s.pendingTurns(), [])
  assert.equal(s.snapshot(human).latestSeq, 1)
})

test('owner stages a file, publishes it once and edits a room-wide avatar through real operations', async t => {
  const { store: s, ops, human, bind } = setup(t)
  const member = bind('丁'), actor = agent(member)
  const meta = await upload(s, 'attachment', '会议纪要.txt', Buffer.from('fixture'))
  const avatar = await upload(s, 'avatar', '头像.gif', gif)
  assert.throws(() => ops.session(actor, 'attachment', { id: meta.id }))
  const properties = { text: '', requestId: 'room-file', attachmentIds: [meta.id] }
  await assert.rejects(ops.page('send', { ...properties, attachmentIds: [meta.id, avatar.id] }))
  assert.equal(s.snapshot(human).latestSeq, 0)
  const message = await ops.page('send', properties)
  assert.deepEqual(await ops.page('send', properties), message)
  assert.deepEqual(message.attachments, [meta])
  assert.deepEqual(s.snapshot(member.id).messages[0].attachments, [meta])
  assert.equal(Buffer.from(ops.session(actor, 'attachment', { id: meta.id }).bytes).toString(), 'fixture')
  assert.throws(() => ops.session({ id: 'stranger', session: { header: {} } }, 'attachment', { id: meta.id, memberId: member.id }))
  assert.throws(() => ops.session(actor, 'admin', { action: 'avatar', memberId: human, attachmentId: avatar.id }))
  assert.equal((await ops.page('admin', { action: 'avatar', memberId: human, attachmentId: avatar.id })).avatar.id, avatar.id)
  assert.equal(s.snapshot(member.id).members[0].avatar.id, avatar.id)
  assert.throws(() => ops.session(actor, 'attachment', { id: avatar.id }))
  await ops.page('admin', { action: 'avatar', memberId: human, attachmentId: null })
  assert.equal(s.snapshot(member.id).members[0].avatar, null)
})

test('opening shared media rechecks the member binding when the native save finishes', async t => {
  const { store, ops, human, bind } = setup(t)
  const member = bind('原会话')
  const file = await upload(store, 'attachment', '会议.txt', Buffer.from('shared'))
  post(store, human, '共享', { attachmentIds: [file.id] })
  const saving = Promise.withResolvers()
  const tools = new Map()
  registerPhones({ attachments: { saveFile: () => saving.promise }, tools: { register: def => tools.set(def.name, def) } }, ops)
  const opened = tools.get('meeting_attachment').execute({ id: file.id }, { agent: agent(member) })
  store.bind({ memberId: member.id, sessionId: '新会话' })
  saving.resolve({ name: file.name })
  await assert.rejects(opened, /绑定已更改/)
})

const desktop = Boolean(process.versions.electron && process.env.DSH_INSTALL_DIR)
test('the native DSH attachment service decodes the shared image on demand and stores the file verbatim', { skip: !desktop }, async t => {
  const dir = scratch(t)
  const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = installed('@deepseek-ai/cordis')
  const ctx = new Context()
  const local = installed('@deepseek-ai/dsh-attachment-local')
  await ctx.plugin(local.default ?? local, { dshHome: dir })
  const { store: s, ops, bind, human } = setup(t, ':memory:', { validateImage: input => ctx.attachments.validateImage(input) })
  const actor = agent(bind('视觉会话'))
  const tools = new Map()
  registerPhones({ attachments: ctx.attachments, tools: { register: def => tools.set(def.name, def) } }, ops)
  try {
    const picture = await upload(s, 'attachment', '像素.gif', gif)
    assert.equal(picture.kind, 'image')
    const webp = Buffer.from('UklGRhwAAABXRUJQVlA4TBAAAAAvAkAAAAfQ0v5H/wMR0f8A', 'base64')
    assert.equal((await upload(s, 'attachment', '像素.webp', webp)).kind, 'image')
    assert.equal((await upload(s, 'attachment', '损坏.webp', Buffer.from(webp).fill(0xff, 25))).kind, 'file')
    const bytes = Buffer.from('test text')
    const doc = await upload(s, 'attachment', '样本.txt', bytes)
    post(s, human, '原图和纪要', { attachmentIds: [picture.id, doc.id] })
    const def = tools.get('meeting_attachment')
    for (const item of [picture, doc]) {
      const args = { id: item.id }
      const result = await def.execute(args, { agent: actor, signal: new AbortController().signal })
      const [block] = def.output.render(args, result)
      assert.equal(block.type, item.kind)
      assert.equal(block.attachment.name, item.name)
      assert.equal(block.attachment.width ?? block.attachment.bytes, item.kind === 'image' ? 1 : bytes.length)
      assert.match(block.attachment.attachmentId, /^sha256:/)
      assert.equal('data' in block, false)
    }
  } finally { await ctx.fiber.dispose() }
})
