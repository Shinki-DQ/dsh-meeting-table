import { open, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'

const origin = 'http://127.0.0.1:19831'
const token = process.env.CODEX_MEETING_TABLE_TOKEN
const maxBytes = 12 * 1024 * 1024
const attachmentId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const deadline = () => AbortSignal.timeout(15_000)

async function request(url, options) {
  const response = await fetch(url, {
    ...options, redirect: 'error', signal: deadline(),
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
  })
  if (!response.ok) throw new Error(`Meeting Table returned HTTP ${response.status}.`)
  return response
}

async function send(file, replyTo, requestId, text = '', notify) {
  if (!file || !attachmentId.test(replyTo) || !requestId || requestId.length > 128 || (notify && !attachmentId.test(notify))) {
    throw new Error('Usage: send <local-file> <reply-message-id> <request-id> [public-text] [notify-member-id]')
  }
  const handle = await open(file, 'r')
  let data
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Select a regular file up to 12 MiB.')
    const buffer = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error('The file changed during upload.')
    data = buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
  const upload = new URL('/api/meeting-table/media-upload', origin)
  upload.search = new URLSearchParams({ room: 'main', purpose: 'attachment', name: basename(file) })
  const attachment = await (await request(upload, { method: 'POST', body: data })).json()
  if (!attachmentId.test(attachment.id)) throw new Error('The attachment receipt was invalid.')
  const response = await request(new URL('/mcp', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'meeting_send', arguments: { text, replyTo, requestId, mentions: notify ? [notify] : [], attachmentIds: [attachment.id] },
    } }),
  })
  const receipt = await response.json()
  if (receipt.error || receipt.result?.isError || !receipt.result?.structuredContent?.message) {
    throw new Error('Meeting Table could not publish the attachment. Reuse the same request ID if retrying this post.')
  }
  const post = receipt.result.structuredContent.message
  console.log(JSON.stringify({ id: post.id, seq: post.seq, attachments: post.attachments }))
}

async function download(id, file) {
  if (!attachmentId.test(id) || !file) throw new Error('Usage: download <attachment-id> <new-local-file>')
  const url = new URL('/api/meeting-table/media', origin)
  url.search = new URLSearchParams({ room: 'main', id, download: '1' })
  const response = await request(url, { method: 'GET' })
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length > maxBytes) throw new Error('Attachment exceeds 12 MiB.')
  await writeFile(file, data, { flag: 'wx' })
  console.log(JSON.stringify({ size: data.length, file }))
}

try {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw new Error('The Codex process does not have its Meeting Table credential.')
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'send') await send(...args)
  else if (mode === 'download') await download(...args)
  else throw new Error('Use send or download.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
