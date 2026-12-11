import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './store.js'
import { createDispatcher } from './dispatcher.js'
import { createOperations, roomRoute } from './operations.js'
import { registerPhones } from './tools.js'
import { startExternalMcp } from './external-mcp.js'
import { createCodexWake, readCodexWakeBinding } from './codex-wake.js'

export const inject = ['connection', 'tools', 'sessionController', 'sessionQuery', 'sessions', 'agents', 'workspaceRegistry', 'attachments']

export function apply(ctx) {
  const profile = process.env.DSH_PROFILE_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop')
  const dir = join(profile, 'meeting-table')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const store = openStore(join(dir, 'room.sqlite'), { validateImage: input => ctx.attachments.validateImage(input) })
  const dispatcher = createDispatcher(ctx, store)
  const getCodexBinding = () => readCodexWakeBinding(join(dir, 'codex-wake.json'))
  const external = startExternalMcp(store, dispatcher, {
    getCodexBinding,
    onError: error => ctx.logger('meeting-table').warn('外部成员连接服务启动失败 (%s)', error.code ?? 'unknown'),
  })
  const codex = createCodexWake(store, getCodexBinding, code => {
    ctx.logger('meeting-table').warn('Codex 唤醒派送状态 (%s)', code)
  })
  ctx.effect(() => async () => {
    try {
      await Promise.all([external.close(), dispatcher.dispose(), codex.dispose()])
    } finally { store.close() }
  })
  const operations = createOperations(store, dispatcher, { externalUrl: external.url, onHumanPost: codex.kick, getCodexBinding })
  for (const route of [roomRoute(operations), ...store.media.routes()]) {
    ctx.effect(() => ctx.connection.fetch.register(route), `meeting-table: ${route.path}`)
  }
  registerPhones(ctx, operations)
  dispatcher.start()
  codex.start()
}
