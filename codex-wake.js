import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const attachmentHelper = fileURLToPath(new URL('./codex-attachment.mjs', import.meta.url))
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const activate = Buffer.from("$ErrorActionPreference='Stop'; Start-Process -FilePath ('codex://threads/wake/' + $env:DSH_MEETING_CODEX_THREAD)", 'utf16le').toString('base64')

export function codexWakePrompt(message, memberId, nodeExe = 'node') {
  if (!uuid.test(message.id) || !uuid.test(memberId) || !Number.isSafeInteger(message.seq) ||
    message.seq < 1 || message.seq >= Number.MAX_SAFE_INTEGER) throw new TypeError('Invalid meeting wake data.')
  const { id, seq, executionId } = message
  const requestId = executionId ? `codex-approved-${executionId}` : `codex-wake-${id}`
  const notify = message.delegated && uuid.test(message.authorId) ? message.authorId : null
  const replyMentions = JSON.stringify(notify ? [notify] : [])
  const task = message.resultOf && !message.delegated
    ? `这是合作者对你此前分工 ${message.resultOf} 的反馈。继续工作前，用 meeting_execution({messageId:"${message.resumeTaskId}"}) 核查原任务授权。`
    : `本轮任务仅来自 #${seq} 这条房主任务或正式分工。在做有副作用的操作前调用 meeting_execution({messageId:"${id}"})。authorized 或 approved 时按任务范围执行，遵守 Codex 原生审批。收到分工时，读取 rootSeq 的房主原任务，并遵照已批准的 summary（若有）。approval-required 时用同一工具附 summary 把申请发到原消息下并结束本轮，房主同意后会再次唤醒。其他状态下不要执行。`
  return `【DSH 会议桌】用 meeting_read（参数 ${JSON.stringify({ after: seq - 1, before: seq + 1, limit: 4 })}）读取 #${seq}，核对消息 id 为 ${id}，且 me.id 为 ${memberId}。${task} 如果房主安排你和其他成员合作，可用 meeting_delegate({messageId,targetId,text,requestId}) 给绑定的 DSH 成员或已启用任务收件的外部成员分工。messageId 传收到的任务 ID。群内讨论可直接回话。完成结果请用 meeting_send 引用当前消息（replyTo=${id}，mentions=${replyMentions}，requestId=${requestId}），只共享适合公开的信息。发本地图片或文件时，执行命令 ${JSON.stringify(nodeExe)}，脚本为 ${JSON.stringify(attachmentHelper)}，参数为 send、文件路径、${id}、${requestId}、公开说明${notify ? `、${notify}` : ''}。该命令已含发帖步骤。收到图片则用 meeting_attachment。`
}

export function readCodexWakeBinding(path) {
  if (process.platform !== 'win32') return null
  let content
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const p = JSON.parse(content)
  if (p?.enabled !== true) return null
  if (!uuid.test(p.memberId) || !uuid.test(p.threadId) || !Number.isSafeInteger(p.after) || p.after < 0 ||
    typeof p.codexExe !== 'string' || !isAbsolute(p.codexExe) || !/[\\/]codex\.exe$/i.test(p.codexExe)) {
    throw new TypeError('Invalid Codex wake binding.')
  }
  if (p.nodeExe !== undefined && (typeof p.nodeExe !== 'string' || !isAbsolute(p.nodeExe) || !/[\\/]node\.exe$/i.test(p.nodeExe))) {
    throw new TypeError('Invalid Node.js attachment runtime.')
  }
  return { memberId: p.memberId, threadId: p.threadId, codexExe: p.codexExe, nodeExe: p.nodeExe, after: p.after }
}

export async function sendToCodexDesktop(binding, prompt) {
  const names = /^(systemroot|systemdrive|windir|path|userprofile|appdata|localappdata|temp|tmp|username|programfiles(?:\(x86\))?)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => names.test(key)))
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    await exec(binding.codexExe, ['queue', '--thread', binding.threadId, '--message', prompt], {
      windowsHide: true, timeout: 15_000, env, maxBuffer: 16_384,
    })
  } catch (error) {
    return error.code === 'ENOENT' ? 'unavailable' : 'uncertain'
  }
  env.DSH_MEETING_CODEX_THREAD = binding.threadId
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', activate], {
        windowsHide: true, timeout: 8_000, env, maxBuffer: 8192,
      })
      return 'queued'
    } catch {
      if (attempt === 0) await delay(1000)
    }
  }
  return 'queued-wake-unavailable'
}

export function createCodexWake(store, getBinding, warn, send = sendToCodexDesktop) {
  let running
  let timer
  let stopped = false
  let warning
  function report(code) {
    if (warning !== code) warn(code)
    warning = code
  }
  function kick() {
    if (stopped || running) return running
    running = Promise.resolve().then(async () => {
      const binding = getBinding()
      if (!binding) return
      const message = store.reserveCodexWake(binding)
      if (!message) return
      const result = await send(binding, codexWakePrompt(message, binding.memberId, binding.nodeExe))
      store.finishCodexWake(binding.memberId, message.id, result)
      if (result !== 'queued') report(result)
      else warning = undefined
    }).catch(() => report('dispatch-error')).finally(() => { running = undefined })
    return running
  }
  return {
    kick,
    start() {
      if (timer || stopped) return
      timer = setInterval(kick, 4000).unref()
      void kick()
    },
    async dispose() {
      stopped = true
      clearInterval(timer)
      await running
    },
  }
}
