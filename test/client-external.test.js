import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const plain = value => JSON.parse(JSON.stringify(value))
const member = { id: 'peer', number: 6, nick: '外部成员', bindingType: 'external-mcp', externalConnected: true }
const receipt = { member, token: 'test-only-token', url: 'http://127.0.0.1:19841/mcp' }

function renderHarness({ clipboard } = {}) {
  const common = { exports: {} }
  vm.runInNewContext(source, { module: common, navigator: { clipboard }, URL, setTimeout, clearTimeout }, { filename: 'client.js' })
  const slots = []
  let cursor
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) {
      const index = cursor++
      return slots[index] ??= { current: initial }
    },
    useLayoutEffect() {},
    useEffect() {},
    useCallback(fn) { return fn },
    useId() { return 'test-control' },
  }
  const components = common.exports.components(React)
  return {
    createRoomStore: common.exports.createRoomStore,
    render(name, props) {
      cursor = 0
      return components[name]({ t: key => key, ...props })
    },
  }
}

function find(tree, predicate) {
  if (Array.isArray(tree)) {
    for (const branch of tree) {
      const match = find(branch, predicate)
      if (match) return match
    }
    return undefined
  }
  if (tree && typeof tree === 'object') {
    if (predicate(tree)) return tree
    return find(tree.children, predicate)
  }
  return undefined
}

function button(tree, label) {
  const match = find(tree, node => node.type?.name === 'Button' && node.children.includes(label))
  assert.ok(match, `missing button ${label}`)
  return match.props
}

function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join(' ')
  if (typeof tree === 'string') return tree
  return tree?.children ? text(tree.children) : ''
}

const element = (tree, type) => find(tree, node => node.type === type)

test('the member list has one Add member button, including while searching', () => {
  for (const query of ['', 'no match']) {
    const opened = []
    const tree = renderHarness().render('MemberList', {
      room: { roomId: 'main', latestSeq: 10, members: [{ id: 'human', number: 1, nick: 'Owner' }] },
      query, open: modal => opened.push(plain(modal)),
    })
    assert.doesNotMatch(text(tree), /addExternal|addSession/)
    button(tree, 'addMember').onClick()
    assert.deepEqual(opened, [{ type: 'add-member' }])
  }
})

test('Add member defaults to the session picker and supports keyboard tab navigation', () => {
  const { render } = renderHarness()
  const props = { members: [member] }
  let modal = render('AddMemberDialog', props)
  const session = button(modal, 'addSession')
  const external = button(modal, 'addExternal')
  assert.equal(session['aria-selected'], true)
  assert.equal(external.tabIndex, -1)
  const panel = tab => find(modal, node => node.props?.id === tab['aria-controls'])
  assert.equal(panel(session).props.hidden, false)
  assert.equal(panel(external).props.hidden, true)
  let focused = false
  let prevented = false
  session.onKeyDown({ key: 'ArrowRight', preventDefault() { prevented = true },
    currentTarget: { parentElement: { querySelectorAll: () => [null, { focus() { focused = true } }] } } })
  modal = render('AddMemberDialog', props)
  assert.equal(focused && prevented, true)
  assert.equal(button(modal, 'addExternal')['aria-selected'], true)
  assert.equal(panel(session).props.hidden, true)
  assert.equal(panel(external).props.hidden, false)
})

test('the owner can open Rename from the #01 member menu', () => {
  const { render } = renderHarness()
  const owner = { id: 'human', number: 1, nick: '房主', bindingType: 'local-user' }
  const anchor = { id: 'owner-actions', focus() {} }
  const toggled = []
  const opened = []
  const card = render('MemberCard', { member: owner, toggle: target => toggled.push(target) })
  assert.match(text(card), /房主.*#01.*you/)
  const trigger = find(card, node => node.props?.['aria-haspopup'] === 'menu')
  assert.equal(trigger.props.label, 'manageMember')
  trigger.props.onClick({ currentTarget: anchor })
  assert.deepEqual(toggled, [anchor])

  const menu = render('MemberMenu', { member: owner, anchor, close() {}, open: modal => opened.push(plain(modal)) })
  assert.equal(menu.props['aria-labelledby'], anchor.id)
  assert.equal((text(menu).match(/\brename\b/g) || []).length, 1)
  assert.doesNotMatch(text(menu), /openSession|rebind|pauseMember|externalConnection/)
  button(menu, 'rename').onClick()
  assert.deepEqual(opened, [{ type: 'rename', memberId: owner.id }])
})

test('external member cards show access and delivery mode with their own management action', () => {
  const { render } = renderHarness()
  const active = render('MemberCard', { member: { ...member, runtime: 'idle' } })
  assert.match(text(active), /externalAccessEnabled.*externalManualRead/)
  assert.doesNotMatch(text(active), /statusIdle|statusUnavailable|statusBusy|mention/)
  const avatar = find(active, node => node.type?.name === 'Avatar')
  assert.equal(avatar.props.runtime, null)
  for (const [connectorMode, status] of [['poll', 'externalInboxEnabled'], ['adapter', 'externalAdapter']]) {
    const card = render('MemberCard', { member: { ...member, connectorMode } })
    assert.ok(text(card).includes(status))
    assert.doesNotMatch(text(card), /externalManualRead/)
  }
  const revoked = render('MemberCard', { member: { ...member, externalConnected: false } })
  assert.match(text(revoked), /externalAccessDisabled/)

  const opened = []
  const menu = renderHarness().render('MemberMenu', { member, anchor: { focus() {} }, close() {},
    open: modal => opened.push(plain(modal)) })
  assert.doesNotMatch(text(menu), /openSession|rebind|pauseMember|mention/)
  button(menu, 'externalConnection').onClick()
  assert.deepEqual(opened, [{ type: 'external-access', memberId: 'peer' }])
})

test('create shows the WorkBuddy configuration only after a successful submission and copies the exact JSON', async () => {
  const calls = []
  const copied = []
  const { render } = renderHarness({ clipboard: { writeText: async value => copied.push(value) } })
  const props = { store: { async mutate(op, args) { calls.push([op, plain(args)]); return receipt } } }
  let modal = render('AddMemberDialog', props)
  button(modal, 'addExternal').onClick()
  modal = render('AddMemberDialog', props)
  assert.equal(button(modal, 'externalCreate').disabled, true)
  element(modal, 'input').props.onChange({ currentTarget: { value: '  外部成员  ' } })
  modal = render('AddMemberDialog', props)
  button(modal, 'addSession').onClick()
  modal = render('AddMemberDialog', props)
  button(modal, 'addExternal').onClick()
  modal = render('AddMemberDialog', props)
  assert.equal(element(modal, 'input').props.value, '  外部成员  ')
  const pending = element(modal, 'form').props.onSubmit({ preventDefault() {} })
  modal = render('AddMemberDialog', props)
  assert.equal(button(modal, 'addSession').disabled, true)
  await pending
  assert.deepEqual(calls, [['admin', { action: 'external-create', nick: '外部成员' }]])
  modal = render('AddMemberDialog', props)
  assert.equal(element(modal, 'form'), undefined)
  const receiptView = find(modal, node => node.type?.name === 'ExternalConfig')
  const renderConfig = renderHarness({ clipboard: { writeText: async value => copied.push(value) } }).render
  const configView = renderConfig('ExternalConfig', receiptView.props)
  const config = element(configView, 'textarea').props
  assert.equal(config.readOnly, true)
  assert.deepEqual(JSON.parse(config.value), {
    mcpServers: { meeting_table: { type: 'http', url: receipt.url, headers: { Authorization: 'Bearer test-only-token' } } },
  })
  assert.deepEqual(copied, [])
  await button(configView, 'externalCopy').onClick()
  assert.deepEqual(copied, [config.value])
  assert.match(text(renderConfig('ExternalConfig', receiptView.props)), /externalCopied/)
  assert.equal(find(renderHarness().render('AddMemberDialog', props), node => node.type?.name === 'ExternalConfig'), undefined)
})

test('rotate and revoke each require their own confirmation and only rotation shows configuration', async () => {
  for (const [kind, label, help] of [
    ['external-rotate', 'externalRotate', 'externalRotateHelp'],
    ['external-revoke', 'externalRevoke', 'externalRevokeHelp'],
  ]) {
    const { render } = renderHarness()
    const calls = []
    let closes = 0
    const props = { member, close() { closes++ }, store: { async mutate(op, args) {
      calls.push([op, plain(args)])
      return kind === 'external-rotate' ? receipt : { member: { ...member, externalConnected: false } }
    } } }
    let modal = render('ExternalMemberDialog', props)
    button(modal, label).onClick()
    assert.deepEqual(calls, [])
    modal = render('ExternalMemberDialog', props)
    assert.ok(text(modal).includes(help))
    await button(modal, label).onClick()
    assert.deepEqual(calls, [['admin', { action: kind, memberId: 'peer' }]])
    modal = render('ExternalMemberDialog', props)
    assert.equal(!!find(modal, node => node.type?.name === 'ExternalConfig'), kind === 'external-rotate')
    assert.equal(closes, kind === 'external-revoke' ? 1 : 0)
  }
})

test('the task inbox switch sends both mode changes and waits for the member snapshot', async () => {
  const { render, createRoomStore } = renderHarness()
  const calls = []
  let connectorMode = 'manual'
  let revision = 1
  let refresh
  const store = createRoomStore(async (op, args) => {
    if (op === 'admin') {
      calls.push([op, plain(args)])
      connectorMode = args.mode
      revision++
      return { ...member, connectorMode }
    }
    assert.equal(op, 'snapshot')
    if (refresh) {
      refresh.started.resolve()
      await refresh.load.promise
    }
    return { roomId: 'main', revision, latestSeq: 0, readSeq: 0, messages: [], reminders: [],
      members: [{ ...member, connectorMode }] }
  })
  const view = () => render('ExternalMemberDialog', { store, member: store.getSnapshot().room.members[0] })
  try {
    await store.sync()
    for (const mode of ['poll', 'manual']) {
      refresh = { started: Promise.withResolvers(), load: Promise.withResolvers() }
      const modal = view()
      const toggle = button(modal, 'externalInbox')
      const before = mode === 'manual'
      assert.equal(toggle.role, 'switch')
      assert.equal(toggle['aria-checked'], before)
      const help = find(modal, node => node.props.id === toggle['aria-describedby'])
      assert.match(text(help), /externalInboxHelp/)
      assert.equal(toggle.disabled, false)
      let pending
      if (before) {
        toggle.onClick()
        assert.match(text(view()), /externalInboxOffHelp/)
        pending = button(view(), 'externalInboxOff').onClick()
      } else pending = toggle.onClick()
      assert.deepEqual(calls.at(-1), ['admin', { action: 'connector-mode', memberId: 'peer', mode }])
      await refresh.started.promise
      const saving = view()
      const busyToggle = button(saving, before ? 'externalInboxOff' : 'externalInbox')
      assert.equal(busyToggle.disabled, true)
      if (!before) assert.equal(busyToggle['aria-checked'], before)
      refresh.load.resolve()
      await pending
      const updated = view()
      assert.equal(button(updated, 'externalInbox')['aria-checked'], !before)
      assert.equal(button(updated, 'externalInbox').disabled, false)
      assert.equal(find(updated, node => node.type?.name === 'ExternalConfig'), undefined)
    }
    assert.equal(calls.length, 2)
  } finally {
    refresh?.load.resolve()
    store.dispose()
  }
})

test('adapter delivery has no switch and unavailable access cannot change inbox mode', () => {
  let writes = 0
  const render = props => renderHarness().render('ExternalMemberDialog', {
    store: { mutate() { writes++ } }, ...props,
  })
  const adapter = render({ member: { ...member, connectorMode: 'adapter' } })
  assert.match(text(adapter), /externalAdapter/)
  assert.equal(find(adapter, node => node.props.role === 'switch'), undefined)
  for (const externalConnected of [false, undefined]) {
    const disconnected = render({ member: { ...member, externalConnected, connectorMode: 'manual' } })
    const toggle = button(disconnected, 'externalInbox')
    assert.equal(toggle.disabled, true)
    toggle.onClick()
  }
  const stale = render({ member, syncError: new Error('snapshot unavailable') })
  const toggle = button(stale, 'externalInbox')
  assert.equal(toggle.disabled, true)
  toggle.onClick()
  assert.match(text(stale), /connectionFailed/)
  assert.equal(writes, 0)
})

test('a rejected inbox update retains the current setting and shows a generic error', async () => {
  const { render } = renderHarness()
  const props = { member, store: { async mutate() { throw new Error('private error details') } } }
  let modal = render('ExternalMemberDialog', props)
  assert.equal(button(modal, 'externalInbox')['aria-checked'], false)
  await button(modal, 'externalInbox').onClick()
  modal = render('ExternalMemberDialog', props)
  assert.equal(button(modal, 'externalInbox')['aria-checked'], false)
  assert.equal(button(modal, 'externalInbox').disabled, false)
  assert.match(text(modal), /externalActionFailed/)
  assert.doesNotMatch(text(modal), /private error details/)
})

test('revoked access can be reissued and a failed operation keeps credential details out of the error UI', async () => {
  const { render } = renderHarness()
  const props = { member: { ...member, externalConnected: false }, store: { async mutate() { throw new Error('RPC failure with test-only-token') } } }
  let modal = render('ExternalMemberDialog', props)
  assert.doesNotMatch(text(modal), /externalRevoke/)
  button(modal, 'externalIssue').onClick()
  modal = render('ExternalMemberDialog', props)
  assert.match(text(modal), /externalIssueHelp/)
  await button(modal, 'externalIssue').onClick()
  modal = render('ExternalMemberDialog', props)
  assert.match(text(modal), /externalActionFailed/)
  assert.doesNotMatch(text(modal), /test-only-token/)
  assert.equal(element(modal, 'textarea'), undefined)
})
