import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const common = { exports: {} }
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
  module: common, URL, setTimeout, clearTimeout,
}, { filename: 'client.js' })

const { components, createRoomStore } = common.exports
const plain = value => JSON.parse(JSON.stringify(value))

function harness() {
  const state = []
  let index
  const views = components({
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const i = index++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useRef(initial) {
      const i = index++
      return state[i] ??= { current: initial }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect() {},
    useLayoutEffect() {},
    useId: () => 'control-id',
  })
  return (view, props) => {
    index = 0
    return views[view]({ t: key => key, ...props })
  }
}

function* nodes(tree) {
  if (Array.isArray(tree)) {
    for (const child of tree) yield* nodes(child)
  } else if (tree && typeof tree === 'object') {
    yield tree
    yield* nodes(tree.children)
  }
}

const find = (tree, predicate) => Array.from(nodes(tree)).find(predicate)
const component = (tree, name) => find(tree, node => node.type?.name === name)
const button = (tree, key) => find(tree, node => node.type?.name === 'Button' && node.children.includes(key))
const body = tree => find(tree, node => node.props.className === 'mt-body')
const text = tree => Array.isArray(tree) ? tree.map(text).join('') : typeof tree === 'string' ? tree : tree?.children ? text(tree.children) : ''

const message = { id: 'message-42', seq: 42, number: 1, authorId: 'owner', nick: 'Owner', kind: 'message' }
const request = { id: 'approval-1', memberId: 'member', memberNick: 'Member', messageId: message.id, seq: 42,
  summary: '<b>Plain text</b>\nSecond line', status: 'pending', createdAt: 1000 }
const older = { ...request, id: 'approval-2', messageId: 'message-9', seq: 9 }
const complete = { ...request, id: 'approval-3', status: 'approved', decidedAt: 2000 }
const denied = { ...request, id: 'approval-4', status: 'denied', decidedAt: 3000 }
const metadata = { roomId: 'main', members: [{ id: 'owner', number: 1, nick: 'Owner' }], reminders: [],
  revision: 1, latestSeq: 42, readSeq: 0 }

test('the room puts all decisions beside their source and lists pending requests outside the loaded page', async () => {
  const render = harness()
  const calls = []
  const props = { root: { current: null }, snapshot: { messages: [message],
    room: { ...metadata, executionAuto: false, executionRequests: [request, older, complete, denied, { ...request, status: 'unknown' }] } },
  store: { async mutate(op, payload) { calls.push([op, plain(payload)]) } } }
  let room = render('RoomView', props)
  const header = button(room, 'approvals')
  assert.equal(header.props.label, 'approvalsDue')
  const messageProps = component(room, 'MessageRow').props
  const inline = component(harness()('MessageRow', messageProps), 'ApprovalCards')
  assert.deepEqual(plain(inline.props.rows.map(row => row.id)), [request.id, complete.id, denied.id])
  const cards = harness()('ApprovalCards', inline.props)
  assert.equal(text(body(cards)), request.summary)
  assert.deepEqual(Array.from(nodes(cards)).filter(node => node.type === 'article')
    .map(node => [node.props['data-status'], !!button(node, 'executionApprove'), !!button(node, 'executionDeny')]), [
    ['pending', true, true], ['approved', false, false], ['denied', false, false],
  ])
  await button(cards, 'executionApprove').props.onClick()
  header.props.onClick()
  room = render('RoomView', props)
  const dialogProps = component(room, 'ApprovalsDialog').props
  assert.deepEqual(plain(dialogProps.pending.map(row => row.id)), [request.id, older.id])
  const dialog = harness()('ApprovalsDialog', dialogProps)
  const policy = find(dialog, node => node.type === 'input')
  assert.equal(policy.props.checked, false)
  await policy.props.onChange({ currentTarget: { checked: true } })
  const panelCards = harness()('ApprovalCards', { ...component(dialog, 'ApprovalCards').props, rows: [older] })
  await button(panelCards, 'executionDeny').props.onClick()
  assert.deepEqual(calls, [
    ['admin', { action: 'execution-decision', executionId: request.id, decision: 'approve' }],
    ['admin', { action: 'execution-policy', enabled: true }],
    ['admin', { action: 'execution-decision', executionId: older.id, decision: 'deny' }],
  ])
  const jumps = []
  const jumpCard = harness()('ApprovalCards', { rows: [older], jump: target => jumps.push(plain(target)), disabled: true })
  assert.equal(button(jumpCard, 'executionDeny').props.disabled, true)
  button(jumpCard, 'executionSource').props.onClick()
  assert.deepEqual(jumps, [{ id: older.messageId, seq: older.seq }])
})

test('the policy is optional and execution admin operations wait for refreshed snapshot metadata', async () => {
  let live = { ...metadata, messages: [message], hasMore: false }
  const store = createRoomStore(async (op, payload) => {
    if (op === 'snapshot') return { ...live, messages: payload.after ? [] : live.messages }
    assert.equal(op, 'admin')
    live = payload.action === 'execution-policy'
      ? { ...live, executionAuto: payload.enabled, executionRequests: [request], revision: 2 }
      : { ...live, executionRequests: [{ ...request, status: 'denied' }], revision: 3 }
    return null
  })
  try {
    await store.sync()
    const render = harness()
    assert.equal(button(render('RoomView', { snapshot: store.getSnapshot(), store }), 'approvals'), undefined)
    const withoutPolicy = harness()('ApprovalsDialog', { pending: [request] })
    assert.equal(find(withoutPolicy, node => node.type === 'input'), undefined)
    assert.ok(component(withoutPolicy, 'ApprovalCards'))
    await store.mutate('admin', { action: 'execution-policy', enabled: false })
    assert.equal(store.getSnapshot().room.executionAuto, false)
    assert.equal(store.getSnapshot().room.executionRequests[0].status, 'pending')
    await store.mutate('admin', { action: 'execution-decision', executionId: request.id, decision: 'deny' })
    assert.equal(store.getSnapshot().room.executionRequests[0].status, 'denied')
    assert.equal(store.getSnapshot().messages[0].id, message.id)
  } finally {
    store.dispose()
  }
})

test('regular and system bodies retain literal text and only render safe HTTP(S) anchors', () => {
  const sample = '<b>Message</b>\n(https://example.test/a) HTTP://example.test/ ' +
    'file:///C:/work.txt javascript:alert(1) https://user:secret@example.test/'
  const row = { ...message, text: sample }
  const render = harness()
  for (const view of ['MessageRow', 'SystemRow']) {
    const tree = body(render(view, { row, byId: new Map(), names: new Map(), actions: {}, reminders: [] }))
    assert.equal(text(tree), sample)
    assert.deepEqual(Array.from(nodes(tree)).filter(node => node.type === 'a')
      .map(({ props }) => [props.href, props.target, props.rel]), [
      ['https://example.test/a', '_blank', 'noopener noreferrer'],
      ['http://example.test/', '_blank', 'noopener noreferrer'],
    ])
  }
})
