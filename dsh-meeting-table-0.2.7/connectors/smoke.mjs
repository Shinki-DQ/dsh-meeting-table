#!/usr/bin/env node
import { request } from 'node:http'

const endpoint = 'http://127.0.0.1:19831/mcp'
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const maxResponse = 256 * 1024
const token = process.env.MEETING_TABLE_TOKEN
let protocolVersion
let nextId = 0

// Report only local, fixed diagnostics. Never print credentials, headers or response bodies.
class DiagnosticError extends Error {}

function post(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return new Promise((resolve, reject) => {
    const req = request(endpoint, {
      method: 'POST',
      // Use a direct connection with no proxy and no redirect follow-up.
      agent: false,
      signal: AbortSignal.timeout(5000),
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(protocolVersion && { 'MCP-Protocol-Version': protocolVersion }),
      },
    }, resolve)
    req.on('error', reject)
    // Keep the bearer out of connection options, which Node's HTTP debug logging can print.
    req.setHeader('Authorization', 'Bearer ' + token)
    req.end(body)
  })
}

async function rpc(method, params = {}, notification = false) {
  const id = notification ? undefined : ++nextId
  const response = await post({ id, method, params })
  try {
    const status = response.statusCode
    if (status === 401) throw new DiagnosticError('HTTP 401，检查该成员的凭据是否正确、已轮换或已撤销。')
    if (status === 403) throw new DiagnosticError('HTTP 403，连接被拒绝，请核对本机会议桌监听。')
    if (status !== (notification ? 202 : 200)) {
      throw new DiagnosticError(`HTTP ${status ?? '未知'}，请核对当前端口上的会议桌服务。`)
    }
    if (notification) return

    // The meeting-table server returns JSON directly on POST.
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
      throw new DiagnosticError('会议桌返回了意外的响应类型。')
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response) {
      bytes += chunk.length
      if (bytes > maxResponse) throw new DiagnosticError('会议桌响应超出诊断大小上限。')
      chunks.push(chunk)
    }
    let data
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new DiagnosticError('会议桌响应不是有效 JSON。')
    }
    if (data?.jsonrpc !== '2.0' || data.id !== id || data.error || !data.result) {
      throw new DiagnosticError('会议桌返回了无效的 JSON-RPC 回执或拒绝了请求。')
    }
    return data.result
  } finally {
    response.destroy()
  }
}

async function smoke() {
  if (process.argv.length !== 2) throw new DiagnosticError('用法为 node smoke.mjs，凭据来自 MEETING_TABLE_TOKEN。')
  if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '') || token.length !== 43) {
    throw new DiagnosticError('请在当前进程的 MEETING_TABLE_TOKEN 中提供会议桌成员凭据。')
  }
  const init = await rpc('initialize', {
    protocolVersion: versions[0],
    capabilities: {},
    clientInfo: { name: 'meeting-table-smoke', version: '1.0.0' },
  })
  if (!versions.includes(init.protocolVersion) || !init.capabilities?.tools) {
    throw new DiagnosticError('MCP 握手没有返回受支持的协议版本和工具能力。')
  }
  protocolVersion = init.protocolVersion
  await rpc('notifications/initialized', undefined, true)

  const list = await rpc('tools/list')
  if (!Array.isArray(list.tools)) throw new DiagnosticError('MCP 返回了无效的工具清单。')
  const names = new Set(list.tools.map(tool => tool?.name))
  if (!names.has('meeting_capabilities')) {
    throw new DiagnosticError('MCP 握手和工具清单已通过，但当前服务未提供 meeting_capabilities。请核对服务版本。')
  }
  for (const name of ['meeting_read', 'meeting_send', 'meeting_attachment', 'meeting_inbox', 'meeting_delivery']) {
    if (!names.has(name)) throw new DiagnosticError(`工具清单缺少 ${name}。`)
  }

  const result = await rpc('tools/call', { name: 'meeting_capabilities', arguments: {} })
  const caps = result.structuredContent
  if (result.isError || caps?.version !== '1.0' || typeof caps.memberId !== 'string' || !caps.memberId ||
      !['manual', 'poll', 'adapter'].includes(caps.delivery) ||
      caps.capabilities?.messages !== true || caps.capabilities?.attachments !== true ||
      typeof caps.capabilities?.delegation !== 'boolean' ||
      caps.capabilities?.inbox !== (caps.delivery === 'poll')) {
    throw new DiagnosticError('meeting_capabilities 回执不符合连接 v1。')
  }
  const { delegation, inbox } = caps.capabilities
  console.log(`通过。MCP ${protocolVersion}，连接 v1.0，delivery=${caps.delivery}，delegation=${delegation}，inbox=${inbox}。`)
}

try {
  await smoke()
} catch (error) {
  let reason = '连接中断或诊断失败。'
  if (error instanceof DiagnosticError) reason = error.message
  else if (error.code === 'ECONNREFUSED') reason = '无法连接，请检查 DSH 会议桌是否在本机启动。'
  else if (error.code === 'ABORT_ERR') reason = '请求超时，请检查本机会议桌服务。'
  console.error(`诊断未通过。${reason}`)
  process.exitCode = 1
}
