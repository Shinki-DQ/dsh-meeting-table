// The authenticated page and each session's phone share these operations. Identity
// is always an out-of-band argument supplied by the relevant DSH entry point.
const pageOps = new Set(['snapshot', 'sessions', 'bind', 'admin', 'seen', 'send', 'phone', 'react'])
const phoneActions = new Set(['mode', 'wait', 'alarm', 'cancel', 'reminders'])

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('会议桌请求格式有误。')
  return value
}

function fields(input, allowed) {
  const result = {}
  for (const key of allowed) if (Object.hasOwn(input, key)) result[key] = input[key]
  return result
}

function checkRoom(p) {
  if (Object.hasOwn(p, 'roomId') && p.roomId !== 'main') throw new Error('找不到这个会议桌房间。')
}

export function createOperations(store, dispatcher, { externalUrl, onHumanPost, getCodexBinding } = {}) {
  function memberFor(agent) {
    if (!agent?.id || !agent.session || (agent.session.header ?? agent.session.meta)?.origin === 'subagent') return null
    if (agent.session.id && agent.session.id !== agent.id) return null
    return store.forSession(agent.id) || null
  }

  function shared(actorId, op, p) {
    switch (op) {
      case 'send': {
        const input = fields(p, ['requestId', 'text', 'mentions', 'all', 'replyTo', 'attachmentIds', 'wait'])
        const sent = store.send(actorId, input)
        dispatcher.kick()
        if (actorId === store.humanId || sent.replyTo) onHumanPost?.()
        return sent
      }
      case 'phone': {
        if (!phoneActions.has(p.action)) throw new Error('未知的手机操作。')
        const result = store.phone(actorId, fields(p, ['action', 'mode', 'targetId', 'minutes', 'note', 'reminderId', 'messageId']))
        if (p.action !== 'reminders') dispatcher.kick()
        return result
      }
      case 'react':
        return store.react(actorId, fields(p, ['messageId', 'active']))
      default:
        throw new Error('未知的会议桌操作。')
    }
  }

  async function page(op, input, signal) {
    signal?.throwIfAborted()
    if (!pageOps.has(op)) throw new Error('未知的会议桌操作。')
    const p = object(input)
    checkRoom(p)
    const actorId = store.humanId
    switch (op) {
      case 'snapshot': {
        const room = store.snapshot(actorId, fields(p, ['before', 'after', 'limit']))
        const binding = getCodexBinding?.()
        const members = await dispatcher.hydrateMembers(room.members)
        return { ...room, members: members.map(member => member.bindingType === 'external-mcp'
          ? { ...member, connectorMode: store.connectorCapabilities(member.id, binding).delivery }
          : member) }
      }
      case 'sessions':
        return dispatcher.listSessions()
      case 'bind': {
        const sessions = await dispatcher.listSessions()
        signal?.throwIfAborted()
        const match = sessions.find(row => row.sessionId === p.sessionId)
        if (!match) throw new Error('这个会话已不可用。请重新选择现有会话。')
        const member = store.bind({ ...fields(p, ['memberId', 'nick']), sessionId: match.sessionId, title: match.title, cwd: match.cwd })
        dispatcher.kick()
        return member
      }
      case 'admin': {
        if (p.action === 'connector-mode') return store.setConnectorMode(p.memberId, p.mode, getCodexBinding?.())
        if (p.action === 'external-revoke') return store.revokeExternal(fields(p, ['memberId']))
        if (p.action === 'external-create' || p.action === 'external-rotate') {
          const url = externalUrl?.()
          if (!url) throw new Error('外部连接服务未就绪。请稍后重试。')
          const access = p.action === 'external-create'
            ? store.createExternal(fields(p, ['nick']))
            : store.rotateExternal(fields(p, ['memberId']))
          return { ...access, url }
        }
        const result = store.admin(fields(p, ['action', 'paused', 'memberId', 'mode', 'nick', 'decision', 'attachmentId', 'enabled', 'limit', 'executionId']))
        dispatcher.kick()
        if (p.action === 'execution-decision') onHumanPost?.()
        return result
      }
      case 'seen':
        return store.seen(actorId, p.seq)
      default:
        return shared(actorId, op, p)
    }
  }

  // Tool execution rechecks current binding even if the model's tool list was
  // assembled before a rebind. Private session events are never projected here.
  function session(agent, op, input) {
    const member = memberFor(agent)
    if (!member) throw new Error('这个会话没有绑定会议桌成员。')
    const p = object(input)
    checkRoom(p)
    if (op === 'read') {
      const result = store.read(member.id, fields(p, ['before', 'after', 'limit']))
      return { ...result, me: { id: member.id, nick: member.nick, number: member.number } }
    }
    if (op === 'delegate') {
      const sent = store.delegate(member.id, fields(p, ['messageId', 'targetId', 'text', 'requestId', 'attachmentIds']), getCodexBinding?.())
      dispatcher.kick()
      onHumanPost?.()
      return sent
    }
    if (op === 'execution') return store.execution(member.id, fields(p, ['messageId', 'summary']))
    if (op === 'attachment') {
      const asset = store.media.readForMember(member.id, requiredMediaId(p.id))
      return { ...asset, verifyBinding() {
        const current = memberFor(agent)
        if (current?.id !== member.id || current.version !== member.version) throw new Error('会议桌绑定已更改。请重新读取附件。')
      } }
    }
    return shared(member.id, op, p)
  }

  function requiredMediaId(id) {
    if (typeof id !== 'string' || !id) throw new Error('请选择群消息中已共享的附件。')
    return id
  }

  return { page, session, isMember: agent => Boolean(memberFor(agent)) }
}

// Connection admits only authenticated owner Peers to exact Fetch routes and
// applies its buffered request size limit before dispatch, including on Desktop.
export function roomRoute(operations) {
  const method = 'meeting-table/request'
  return {
    path: `/api/${method}`, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        return new Response('expected application/json', { status: 415 })
      }
      let call
      try { call = await request.json() } catch { return new Response('invalid JSON', { status: 400 }) }
      if (call?.type !== 'client-request' || call.method !== method || typeof call.rpcId !== 'string' || !call.rpcId) {
        return new Response('invalid request envelope', { status: 400 })
      }
      let result
      try {
        const { op, p = {} } = object(call.payload)
        const value = await operations.page(op, p, request.signal)
        result = { ok: true, value: value ?? null }
      } catch (error) {
        result = { ok: false, error: { code: 'meeting/request-failed', message: error?.message || '会议桌请求失败。', details: {} } }
      }
      return Response.json({ type: 'server-response', rpcId: call.rpcId, result })
    },
  }
}
