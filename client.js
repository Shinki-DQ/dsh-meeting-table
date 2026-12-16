/* @local/dsh-meeting-table · task-3 · DSH Desktop 0.2.2-rc.5
 * dsh.client: platform "web", immediately true, exports "./client": "./client.js".
 * dsh.client.inject:
 *   @deepseek-ai/dsh-client-ui-layout, @deepseek-ai/dsh-client-ui-sidebar,
 *   @deepseek-ai/dsh-client-ui-workspace, @deepseek-ai/dsh-client-locale,
 *   @deepseek-ai/dsh-client-connection.
 * Runtime inject: slots, layout, uiWorkspace, locale, connection.
 * Native registrations: main (key meeting-table), sidebar.panellist (id meeting-table).
 * The Host mounts this bundle's owner-only /api/meeting-table/request route on Connection.
 * React and the optional DSH image lightbox come from the shell's static module table.
 * CSS is inline so this file remains a standalone client bundle.
 */
;(function () {
  'use strict'

  const PACKAGE = '@local/dsh-meeting-table'
  const PANEL = 'meeting-table'
  const NS = 'local.meeting-table'
  const PAGE_SIZE = 48
  const INJECT = ['slots', 'layout', 'uiWorkspace', 'locale', 'connection']
  const MODES = ['mention', 'normal', 'all']
  const EMPTY = Object.freeze([])
  const DRAFT_KEY = PACKAGE + ':draft:v1:'
  const REMINDER_KEY = PACKAGE + ':viewed-reminders:v1:'
  const MEDIA_ROUTE = '/api/meeting-table/media'
  const RASTER_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  const MiB = 1024 * 1024
  const FILE_BYTES = 12 * MiB
  const MESSAGE_FILES = 8
  const MESSAGE_BYTES = 24 * MiB

  function errorMessage(error) {
    return typeof error?.message === 'string' ? error.message : ''
  }

  function integer(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0
  }

  class RolledBackRequest extends Error {}

  function useGateway(ctx) {
    return async (op, p = {}) => {
      const result = await ctx.connection.rpc.call('/api', 'meeting-table/request', { op, p })
      if (result?.ok === false) {
        // Only the page's explicit failure envelope confirms the send rolled back.
        const Failure = result.error?.code === 'meeting/request-failed' ? RolledBackRequest : Error
        const error = new Failure(result.error?.message || String(result.error?.code || ''))
        error.code = result.error?.code
        throw error
      }
      return result?.ok === true && Object.hasOwn(result, 'value') ? result.value : result
    }
  }

  function mimeType(value) {
    const type = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : ''
    return /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type) ? type : ''
  }

  function mediaDTO(value) {
    if (!value || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' ||
        typeof value.mime !== 'string' || !Number.isSafeInteger(value.size) || value.size < 0 ||
        !['image', 'file'].includes(value.kind)) return null
    const { id, name, mime, size, kind } = value
    return { id, name, mime, size, kind }
  }

  function attachmentList(value) {
    if (!Array.isArray(value)) return EMPTY
    const byId = new Map()
    for (const item of value) {
      const dto = mediaDTO(item)
      if (dto && !byId.has(dto.id)) byId.set(dto.id, dto)
    }
    return [...byId.values()]
  }

  function previewable(dto) {
    return dto?.kind === 'image' && typeof dto.id === 'string' && !!dto.id && RASTER_TYPES.includes(mimeType(dto.mime))
  }

  function mediaPath(roomId, id, download = false) {
    return `${MEDIA_ROUTE}?room=${encodeURIComponent(roomId)}&id=${encodeURIComponent(id)}` +
      (download ? '&download=1' : '')
  }

  function createMediaClient(env = globalThis) {
    // Web uses its authenticated origin. Desktop forwards the same paths from
    // dsh-app://app with the Host cookie. An embedded Host can supply a fetch tunnel.
    const transport = env.__DSH_TRANSPORT__
    const uploadHook = env.__DSH_FILE_UPLOAD__
    const tunnel = typeof transport?.fetch === 'function'
    const downloads = new Map()
    const avatarRetries = new Set()
    const lifetime = new env.AbortController()

    async function request(path, options, isUpload = false) {
      const init = { credentials: 'same-origin', redirect: 'error', ...options,
        signal: options.signal ? env.AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal }
      const response = isUpload && typeof uploadHook?.fetch === 'function' ? await uploadHook.fetch(path, init)
        : tunnel ? await transport.fetch(path, init) : await env.fetch(path, init)
      if (!response.ok || response.redirected) {
        const error = response.headers.get('content-type')?.startsWith('application/json')
          ? (await response.json().catch(() => null))?.error : null
        throw new Error(typeof error === 'string' ? `HTTP ${response.status} · ${error}` : `HTTP ${response.status}`)
      }
      return response
    }

    return {
      // Serve native <img> requests on the Web and Desktop origins; tunnels need Blob URLs.
      imagePath: tunnel ? null : mediaPath,
      async upload(roomId, purpose, file, signal) {
        if (purpose !== 'attachment' && purpose !== 'avatar') throw new Error('meeting/invalid-media-purpose')
        const path = `${MEDIA_ROUTE}-upload?room=${encodeURIComponent(roomId)}&purpose=${purpose}` +
          `&name=${encodeURIComponent(file.name)}`
        const response = await request(path, {
          method: 'POST', headers: { 'content-type': 'application/octet-stream' },
          body: file, signal,
        }, true)
        const dto = mediaDTO(await response.json())
        if (!dto || (purpose === 'avatar' && !previewable(dto))) throw new Error('meeting/invalid-media')
        return dto
      },
      async image(roomId, dto, signal) {
        const response = await request(mediaPath(roomId, dto.id), { method: 'GET', cache: 'no-store', signal })
        const blob = await response.blob()
        const type = mimeType(blob.type) || mimeType(dto.mime)
        if (!RASTER_TYPES.includes(type)) throw new Error('meeting/invalid-image')
        return env.URL.createObjectURL(blob.slice(0, blob.size, type))
      },
      releaseImage(url) { env.URL.revokeObjectURL(url) },
      onAvatarRetry(retry) {
        avatarRetries.add(retry)
        return () => avatarRetries.delete(retry)
      },
      retryAvatars() {
        for (const retry of [...avatarRetries]) retry()
      },
      async download(roomId, dto) {
        const response = await request(mediaPath(roomId, dto.id, true), { method: 'GET' })
        const blob = await response.blob()
        lifetime.signal.throwIfAborted()
        const url = env.URL.createObjectURL(blob)
        const native = env.dshDesktop?.fileActions
        if (typeof native?.save === 'function') {
          // The Desktop preload only exposes save in the trusted frame. Its
          // native downloader accepts Blob URLs, but rejects dsh-app: URLs.
          try {
            await native.save({ url, mode: 'download', name: dto.name, mediaType: blob.type || dto.mime })
          } finally {
            env.URL.revokeObjectURL(url)
          }
          return
        }
        downloads.set(url, env.setTimeout(() => {
          env.URL.revokeObjectURL(url)
          downloads.delete(url)
        }, 30000))
        const link = env.document.createElement('a')
        link.href = url
        link.download = dto.name || 'attachment'
        link.rel = 'noopener noreferrer'
        env.document.body.append(link)
        try { link.click() } finally { link.remove() }
      },
      dispose() {
        lifetime.abort()
        avatarRetries.clear()
        for (const [url, timer] of downloads) {
          env.clearTimeout(timer)
          env.URL.revokeObjectURL(url)
        }
        downloads.clear()
      },
    }
  }

  function observable(initial) {
    let value = initial
    const listeners = new Set()
    return {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      patch(patch) {
        value = { ...value, ...patch }
        for (const listen of listeners) listen()
      },
      clear() { listeners.clear() },
    }
  }

  function validMessage(row) {
    return row && typeof row.id === 'string' && integer(row.seq) > 0
  }

  function mergeMessages(current, page) {
    if (!page.length) return current
    const byId = new Map(current.map(row => [row.id, row]))
    const bySeq = new Map(current.map(row => [row.seq, row.id]))
    let changed = false
    for (const row of page) {
      if (!validMessage(row)) continue
      const old = byId.get(row.id)
      if (old && JSON.stringify(old) === JSON.stringify(row)) continue
      if (old) bySeq.delete(old.seq)
      const duplicate = bySeq.get(row.seq)
      if (duplicate) byId.delete(duplicate)
      byId.set(row.id, row)
      bySeq.set(row.seq, row.id)
      changed = true
    }
    return changed ? Array.from(byId.values()).sort((a, b) => a.seq - b.seq) : current
  }

  function reminderView(reminder) {
    // rc.5's local store uses kind/answered; the declared wire face uses type/resolved.
    return { ...reminder, type: reminder.type || reminder.kind,
      status: reminder.status === 'answered' ? 'resolved' : reminder.status }
  }

  function snapshotView(value) {
    if (!value || typeof value.roomId !== 'string' || !Array.isArray(value.members) ||
        !Array.isArray(value.messages) || !Array.isArray(value.reminders)) {
      throw new Error('meeting/invalid-snapshot')
    }
    return value
  }

  function executionRows(value) {
    return Array.isArray(value) ? value.filter(row => row &&
      typeof row.id === 'string' && row.id && typeof row.messageId === 'string' && row.messageId &&
      ['pending', 'approved', 'denied'].includes(row.status)) : EMPTY
  }

  function wakeBudget(room) {
    const enabled = room.budgetEnabled !== false
    const limit = Number.isSafeInteger(room.budgetLimit) && room.budgetLimit > 0 ? room.budgetLimit : 4
    const remaining = typeof room.budget === 'number' ? room.budget : room.budget?.remaining
    return { enabled, limit, exhausted: enabled && remaining === 0 }
  }

  function parseBudgetLimit(text) {
    if (typeof text !== 'string' || !text || /\D/.test(text)) return null
    const limit = Number(text)
    return Number.isSafeInteger(limit) && limit > 0 ? limit : null
  }

  function createRoomStore(request, onReconnect) {
    const state = observable({
      room: null, messages: EMPTY, loading: true, syncError: null,
      hasOlder: false, loadingOlder: false, olderError: null,
    })
    let disposed = false
    let running = false
    let active = false
    let timer
    let syncing
    let syncAgain = false
    let reconnecting = false
    let loadingOlder
    let reads = Promise.resolve()
    let seenRun
    let roomEpoch = 0
    let budgetReceipt
    let visibleRange
    const seenQueue = new Set()
    const acknowledged = new Set()
    const reactions = new Set()

    // Serialize snapshot reads so an old before-page cannot overwrite newer room metadata.
    function read(query) {
      const result = reads.then(async () => {
        if (disposed) return null
        return snapshotView(await request('snapshot', query))
      })
      reads = result.catch(() => {})
      return result
    }

    function absorb(value, kind) {
      if (disposed || !value) return
      const previous = state.getSnapshot()
      const isNewRoom = previous.room?.roomId !== value.roomId ||
        (kind === 'initial' && value.latestSeq < previous.room.latestSeq)
      if (isNewRoom && kind !== 'initial') return
      if (isNewRoom) {
        roomEpoch++
        visibleRange = undefined
        seenQueue.clear()
        acknowledged.clear()
        budgetReceipt = undefined
      }
      const before = isNewRoom ? null : previous.room
      const { messages: page, hasMore, ...metadata } = value
      if (budgetReceipt && metadata.revision >= budgetReceipt.revision) budgetReceipt = undefined
      const room = before && metadata.revision < before.revision
        ? before
        : { ...metadata, ...budgetReceipt?.settings, reminders: metadata.reminders.map(reminderView) }
      const messages = mergeMessages(isNewRoom ? EMPTY : previous.messages, page)
      for (const seq of acknowledged) {
        if (seq <= room.readSeq) acknowledged.delete(seq)
      }
      const reconnected = reconnecting || previous.syncError !== null
      reconnecting = false
      state.patch({
        room: before && JSON.stringify(room) === JSON.stringify(before) ? before : room,
        messages,
        hasOlder: kind === 'initial' || kind === 'older' ? !!hasMore : previous.hasOlder,
        loading: false,
        syncError: null,
      })
      if (reconnected) onReconnect?.()
    }

    async function syncPass() {
      const { room, messages } = state.getSnapshot()
      if (!room) {
        absorb(await read({ limit: PAGE_SIZE }), 'initial')
        return
      }
      let after = messages.at(-1)?.seq || 0
      const previousTail = after
      let latest
      // after is the last row we actually have. latestSeq is a watermark, not a cursor.
      for (let i = 0; i < 4 && !disposed; i++) {
        latest = await read({ after, limit: PAGE_SIZE })
        if (!latest || disposed) return
        if (latest.roomId !== room.roomId || latest.latestSeq < after) {
          absorb(await read({ limit: PAGE_SIZE }), 'initial')
          return
        }
        absorb(latest, 'delta')
        const next = state.getSnapshot().messages.at(-1)?.seq || 0
        if (next <= after || next >= latest.latestSeq) break
        after = next
      }
      // Reactions on already-loaded messages do not appear in an after-page.
      if (active && latest && latest.revision !== room.revision && previousTail > 0) {
        const before = Math.min(visibleRange?.end || previousTail, previousTail) + 1
        absorb(await read({ before, limit: PAGE_SIZE }), 'recent')
      }
    }

    function schedule() {
      if (!running || disposed) return
      clearTimeout(timer)
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      const backoff = state.getSnapshot().syncError !== null
      timer = setTimeout(sync, hidden ? 15000 : backoff ? 5000 : active ? 1500 : 6000)
    }

    function sync(afterWrite = false) {
      if (disposed) return Promise.resolve()
      if (syncing) {
        if (afterWrite) syncAgain = true
        return syncing
      }
      clearTimeout(timer)
      syncing = (async () => {
        do {
          syncAgain = false
          try {
            await syncPass()
          } catch (error) {
            if (!disposed) state.patch({ loading: false, syncError: error })
          }
        } while (!disposed && syncAgain)
      })().finally(() => {
        syncing = null
        schedule()
      })
      return syncing
    }

    function more() {
      if (loadingOlder) return loadingOlder
      const { messages, hasOlder } = state.getSnapshot()
      const before = messages[0]?.seq
      if (!before || !hasOlder || disposed) return Promise.resolve(false)
      state.patch({ loadingOlder: true, olderError: null })
      loadingOlder = (async () => {
        const page = await read({ before, limit: PAGE_SIZE })
        if (!page || page.roomId !== state.getSnapshot().room?.roomId) return false
        absorb(page, 'older')
        return (state.getSnapshot().messages[0]?.seq || before) < before
      })().catch(error => {
        if (!disposed) state.patch({ olderError: error })
        return false
      }).finally(() => {
        loadingOlder = null
        if (!disposed) state.patch({ loadingOlder: false })
      })
      return loadingOlder
    }

    function seen(sequences) {
      const { room } = state.getSnapshot()
      if (disposed || !room) return Promise.resolve()
      for (const seq of sequences) {
        if (seq > room.readSeq && seq <= room.latestSeq && !acknowledged.has(seq)) seenQueue.add(seq)
      }
      if (seenRun || !seenQueue.size) return seenRun || Promise.resolve()
      const epoch = roomEpoch
      let changed = false
      // The Host accepts one visible sequence. A gap remains unread until it is displayed.
      seenRun = (async () => {
        while (!disposed && roomEpoch === epoch && seenQueue.size) {
          const seq = seenQueue.values().next().value
          if (seq > state.getSnapshot().room.readSeq) await request('seen', { seq })
          if (disposed || epoch !== roomEpoch) return
          seenQueue.delete(seq)
          acknowledged.add(seq)
          changed = true
        }
      })().catch(() => {
        // A later visibility sample or poll will retry without advancing the watermark here.
      }).finally(() => {
        seenRun = null
        if (changed) void sync(true)
      })
      return seenRun
    }

    function applyBudgetReceipt(result, epoch) {
      const { room } = state.getSnapshot()
      if (epoch !== roomEpoch || !room || result?.roomId !== room.roomId) return
      const { revision, budget, budgetEnabled, budgetLimit } = result
      if (!Number.isSafeInteger(revision) || revision < room.revision ||
          (budgetReceipt && revision < budgetReceipt.revision) ||
          !Number.isSafeInteger(budget) || budget < 0 || typeof budgetEnabled !== 'boolean' ||
          !Number.isSafeInteger(budgetLimit) || budgetLimit <= 0) return
      const settings = { budget, budgetEnabled, budgetLimit }
      // Keep the room revision tied to snapshots so a newer snapshot still refreshes reactions and other metadata.
      budgetReceipt = { revision, settings }
      state.patch({ room: { ...room, ...settings } })
    }

    async function mutate(op, payload) {
      const epoch = roomEpoch
      const result = await request(op, payload)
      if (!disposed) {
        const isBudgetUpdate = op === 'admin' && payload?.action === 'budget'
        const awaitRefresh = op === 'admin' &&
          ['budget', 'execution-policy', 'execution-decision', 'connector-mode'].includes(payload?.action)
        if (isBudgetUpdate) applyBudgetReceipt(result, epoch)
        const refreshed = sync(true)
        if (awaitRefresh) await refreshed
      }
      return result
    }

    async function react(row) {
      if (reactions.has(row.id)) return
      reactions.add(row.id)
      const epoch = roomEpoch
      try {
        const result = await request('react', { messageId: row.id, active: !row.reacted })
        if (disposed || epoch !== roomEpoch) return
        if (validMessage(result)) {
          state.patch({ messages: mergeMessages(state.getSnapshot().messages, [result]) })
        } else {
          absorb(await read({ after: row.seq - 1, limit: 1 }), 'recent')
        }
        await sync(true)
      } finally {
        reactions.delete(row.id)
      }
    }

    return {
      getSnapshot: state.getSnapshot, subscribe: state.subscribe, request, sync, more, seen, mutate, react,
      reconnect() {
        // A transport reset can arrive between polls without a snapshot error.
        reconnecting = true
        return sync(true)
      },
      observeRows(sequences) {
        visibleRange = sequences.length ? { end: Math.max(...sequences) } : undefined
        return seen(sequences)
      },
      start() { running = true; void sync() },
      setActive(value) {
        active = value
        if (active) void sync()
        else {
          visibleRange = undefined
          schedule()
        }
      },
      dispose() {
        disposed = true
        clearTimeout(timer)
        state.clear()
        seenQueue.clear()
        acknowledged.clear()
      },
    }
  }

  const EMPTY_DRAFT = Object.freeze({ text: '', mentions: EMPTY, mentionsExplicit: false, all: false,
    quote: null, replyMention: null, wait: null, attachments: EMPTY })
  const EMPTY_DRAFT_VIEW = Object.freeze({ draft: EMPTY_DRAFT, uploads: EMPTY, pending: null, error: null,
    fileError: null, waitWarning: null, sending: false })

  function stringIds(value) {
    return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && id))] : EMPTY
  }

  function replyTarget(row, selfId, members) {
    if (!selfId || !row.authorId || row.authorId === selfId || row.kind === 'system') return null
    const addressed = Array.isArray(row.mentions) && row.mentions.includes(selfId)
    return addressed && members.has(row.authorId) ? row.authorId : null
  }

  function withQuote(draft, row, target = null) {
    if ((row?.id ?? null) === (draft.quote?.id ?? null)) return draft
    const mentions = draft.mentions.filter(id => id !== draft.replyMention)
    const replyMention = row && target && !draft.all && !mentions.includes(target) ? target : null
    return { ...draft, quote: row ? cleanQuote(row) : null, replyMention,
      mentions: replyMention ? [...mentions, replyMention] : mentions }
  }

  function selectMention(draft, id) {
    const manual = draft.mentions.filter(candidate => candidate !== draft.replyMention)
    return { ...draft, all: id === null, replyMention: null, mentionsExplicit: true,
      mentions: id === null ? EMPTY : [...new Set([...manual, id])] }
  }

  function removeMention(draft, id) {
    return { ...draft, mentionsExplicit: true, all: id === null ? false : draft.all,
      replyMention: draft.replyMention === id ? null : draft.replyMention,
      mentions: draft.mentions.filter(candidate => candidate !== id) }
  }

  function cleanQuote(quote) {
    if (typeof quote?.id !== 'string') return null
    const { id, seq, nick, text } = quote
    return { id, seq: integer(seq), nick: typeof nick === 'string' ? nick : '', text: typeof text === 'string' ? text : '' }
  }

  function cleanWait(wait) {
    return typeof wait?.targetId === 'string' && Number.isFinite(wait.minutes)
      ? { targetId: wait.targetId, minutes: wait.minutes } : null
  }

  function encodeDraft(draft) {
    return {
      text: draft.text,
      // An ordinary quote and an explicitly cleared selection both override Host inference.
      ...(draft.mentions.length || draft.mentionsExplicit || draft.all || draft.quote ? { mentions: draft.mentions.slice() } : {}),
      ...(draft.all ? { all: true } : {}),
      ...(draft.quote?.id ? { replyTo: draft.quote.id } : {}),
      ...(draft.wait ? { wait: { targetId: draft.wait.targetId, minutes: draft.wait.minutes } } : {}),
      ...(draft.attachments.length ? { attachmentIds: draft.attachments.map(item => item.id) } : {}),
    }
  }

  function cleanDraft(value) {
    if (!value || typeof value.text !== 'string') return EMPTY_DRAFT
    const mentions = stringIds(value.mentions)
    const quote = cleanQuote(value.quote)
    return {
      text: value.text,
      mentions,
      mentionsExplicit: value.mentionsExplicit === true,
      all: value.all === true,
      quote,
      replyMention: quote && mentions.includes(value.replyMention) ? value.replyMention : null,
      wait: cleanWait(value.wait),
      attachments: attachmentList(value.attachments),
    }
  }

  function cleanPending(value) {
    if (typeof value?.requestId !== 'string' || typeof value.text !== 'string') return null
    const wait = cleanWait(value.wait)
    return {
      requestId: value.requestId, text: value.text,
      ...(Array.isArray(value.mentions) ? { mentions: stringIds(value.mentions) } : {}),
      ...(value.all === true ? { all: true } : {}),
      ...(typeof value.replyTo === 'string' ? { replyTo: value.replyTo } : {}),
      ...(wait ? { wait } : {}),
      ...(Array.isArray(value.attachmentIds) ? { attachmentIds: stringIds(value.attachmentIds) } : {}),
    }
  }

  function readDraft(storage, key) {
    try {
      const stored = JSON.parse(storage?.getItem(key) || 'null')
      if (!stored) return EMPTY_DRAFT_VIEW
      const draft = cleanDraft(stored.draft)
      const pending = cleanPending(stored.pending)
      return { ...EMPTY_DRAFT_VIEW, draft, pending }
    } catch {
      return EMPTY_DRAFT_VIEW
    }
  }

  function newRequestId() {
    if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID()
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
    return Array.from(bytes, item => item.toString(16).padStart(2, '0')).join('')
  }

  function hasDraftContent(draft) {
    return !!draft.text.trim() || draft.attachments.length > 0
  }

  function createDraftStore(storage, send, makeId = newRequestId, upload) {
    const rooms = new Map()
    const listeners = new Set()
    const uploading = new Set()
    let uploadId = 0
    let disposed = false
    function get(roomId) {
      if (!roomId) return EMPTY_DRAFT_VIEW
      if (!rooms.has(roomId)) rooms.set(roomId, readDraft(storage, DRAFT_KEY + roomId))
      return rooms.get(roomId)
    }
    function commit(roomId, patch) {
      const updated = { ...get(roomId), ...patch }
      rooms.set(roomId, updated)
      if (Object.hasOwn(patch, 'draft') || Object.hasOwn(patch, 'pending')) {
        try {
          const key = DRAFT_KEY + roomId
          if (!updated.pending && JSON.stringify(updated.draft) === JSON.stringify(EMPTY_DRAFT)) storage?.removeItem(key)
          else storage?.setItem(key, JSON.stringify({ draft: updated.draft, pending: updated.pending }))
        } catch { /* The in-memory draft remains available in restricted storage contexts. */ }
      }
      for (const notify of listeners) notify()
    }
    async function pumpUploads(roomId) {
      // A single draft upload at a time preserves selection order and leaves a Host slot for avatar uploads.
      if (disposed || uploading.has(roomId)) return
      const task = get(roomId).uploads.find(item => item.error === null)
      if (!task) return
      uploading.add(roomId)
      const controller = new AbortController()
      commit(roomId, { uploads: get(roomId).uploads.map(item => item === task ? { ...task, controller, error: null } : item) })
      try {
        const dto = mediaDTO(await upload(roomId, 'attachment', task.file, controller.signal))
        if (!dto) throw new Error('meeting/invalid-media')
        if (controller.signal.aborted) return
        const { draft, uploads } = get(roomId)
        commit(roomId, { uploads: uploads.filter(item => item.controller !== controller),
          draft: { ...draft, attachments: attachmentList([...draft.attachments, dto]) } })
      } catch (error) {
        if (controller.signal.aborted) return
        commit(roomId, { uploads: get(roomId).uploads.map(item => item.controller === controller
          ? { ...item, controller: null, error: error || new Error('meeting/upload-failed') } : item) })
      } finally {
        uploading.delete(roomId)
        void pumpUploads(roomId)
      }
    }
    return {
      get,
      subscribe(notify) {
        listeners.add(notify)
        return () => listeners.delete(notify)
      },
      edit(roomId, update) {
        if (roomId) {
          const { draft } = get(roomId)
          const next = update(draft)
          if (next !== draft) commit(roomId, { draft: cleanDraft(next),
            ...(next?.attachments !== draft.attachments ? { fileError: null } : {}) })
        }
      },
      addFiles(roomId, files) {
        if (disposed || !roomId || !upload || !files.length) return
        const { draft, uploads } = get(roomId)
        const allFiles = [...draft.attachments, ...uploads.map(task => task.file), ...files]
        let fileError
        if (files.some(file => file.size > FILE_BYTES)) fileError = 'fileTooLarge'
        else if (allFiles.length > MESSAGE_FILES) fileError = 'tooManyFiles'
        else if (allFiles.reduce((sum, file) => sum + file.size, 0) > MESSAGE_BYTES) fileError = 'filesTooLarge'
        if (fileError) {
          commit(roomId, { fileError })
          return
        }
        const queue = files.map(file => ({ id: ++uploadId, file, controller: null, error: null }))
        commit(roomId, { uploads: [...uploads, ...queue], fileError: null })
        void pumpUploads(roomId)
      },
      retryUpload(roomId, id) {
        commit(roomId, { uploads: get(roomId).uploads.map(item => item.id === id && item.error ? { ...item, error: null } : item) })
        return pumpUploads(roomId)
      },
      removeUpload(roomId, id) {
        const { uploads } = get(roomId)
        uploads.find(item => item.id === id)?.controller?.abort()
        commit(roomId, { uploads: uploads.filter(item => item.id !== id), fileError: null })
      },
      dispose() {
        disposed = true
        for (const { uploads } of rooms.values()) for (const task of uploads) task.controller?.abort()
        listeners.clear()
      },
      abandon(roomId) {
        if (!get(roomId).sending) commit(roomId, { pending: null, error: null })
      },
      async submit(roomId, retry = false) {
        const { draft, pending, sending, uploads } = get(roomId)
        if (!roomId || sending || !!pending !== retry || (!pending && (uploads.length || !hasDraftContent(draft)))) return false
        const payload = pending || { requestId: makeId(), ...encodeDraft(draft) }
        commit(roomId, { sending: true, pending: payload, error: null, fileError: null, waitWarning: null })
        try {
          const receipt = await send(payload)
          const current = get(roomId).draft
          const { requestId, attachmentIds = EMPTY, ...sent } = payload
          const { attachmentIds: _currentIds, ...content } = encodeDraft(current)
          // Older pending quotes omitted empty mentions. Keep their retry payload intact.
          if (!Object.hasOwn(sent, 'mentions') && content.mentions?.length === 0 && !current.mentionsExplicit) delete content.mentions
          const same = JSON.stringify(content) === JSON.stringify(sent)
          const remaining = current.attachments.filter(item => !attachmentIds.includes(item.id))
          commit(roomId, { draft: { ...(same ? EMPTY_DRAFT : current), attachments: remaining }, pending: null, sending: false,
            waitWarning: receipt?.waitWarning ?? null })
          return true
        } catch (error) {
          if (error instanceof RolledBackRequest) commit(roomId, { pending: null, sending: false, error })
          else commit(roomId, { sending: false, error })
          return false
        }
      },
    }
  }

  function readStorage() {
    try { return globalThis.localStorage } catch { return undefined }
  }

  function numberLabel(number) {
    return '#' + String(number).padStart(2, '0')
  }

  function folded(value) {
    return String(value ?? '').normalize('NFKC').trim().toLowerCase()
  }

  function memberMatches(member, query) {
    const normalized = folded(query)
    return [member.nick, member.title, member.cwd, member.number, numberLabel(member.number)]
      .some(value => folded(value).includes(normalized))
  }

  function sessionOptions(sessions, members, memberId, query) {
    const blocked = new Set(members.filter(member => member.id !== memberId).map(member => member.sessionId))
    const normalized = folded(query)
    return sessions.filter(session => typeof session.sessionId === 'string' && !blocked.has(session.sessionId) &&
      [session.title, session.cwd, session.sessionId].some(value => folded(value).includes(normalized)))
  }

  function mentionAt(text, caret) {
    const segment = text.slice(0, caret)
    const match = /[@＠]([^\s@＠]{0,48})$/u.exec(segment)
    if (!match || /[a-z0-9._%+-]/i.test(segment.charAt(match.index - 1))) return null
    return { start: match.index, end: caret, query: match[1] }
  }

  function composerKey(event, composing, menu, hasChoice) {
    if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229 || event.which === 229) return null
    if (menu && event.key === 'Escape') return 'dismiss'
    if (menu && hasChoice && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) return event.key
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null
    if (menu) return hasChoice ? 'choose' : 'hold'
    return 'send'
  }

  function isRowVisible(rect, viewport) {
    const overlap = Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top)
    return overlap >= Math.min(rect.height, 24) && overlap > 0
  }

  function filesFromTransfer(transfer) {
    const files = Array.from(transfer?.files || EMPTY)
    return files.length ? files : Array.from(transfer?.items || EMPTY)
      .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean)
  }

  function fileDrag(transfer) {
    return Array.from(transfer?.types || EMPTY).includes('Files')
  }

  function textWithLinks(text) {
    const parts = []
    let start = 0
    const candidates = /\b(?:javascript|vbscript|data|blob|file):[^\s<>"']*|https?:\/\/[^\s\u0000-\u001f<>"'\\，。；！？、：）】》“”‘’「」『』]+/giu
    for (const match of text.matchAll(candidates)) {
      if (!/^https?:\/\//i.test(match[0]) || /[a-z0-9_+./\-]/i.test(text.charAt(match.index - 1))) continue
      let label = match[0].replace(/[.,!?;:]+$/u, '')
      for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
        let balance = 0
        for (const ch of label) balance += ch === open ? 1 : ch === close ? -1 : 0
        while (balance < 0 && label.endsWith(close)) { label = label.slice(0, -1); balance++ }
      }
      let url
      try { url = new URL(label) } catch { continue }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
      if (start < match.index) parts.push(text.slice(start, match.index))
      parts.push({ text: label, href: url.href })
      start = match.index + label.length
    }
    if (start < text.length) parts.push(text.slice(start))
    return parts
  }

  function visibleMenuAnchor(anchor, clip, bounds) {
    const left = Math.max(anchor.left, clip.left, bounds.left)
    const right = Math.min(anchor.right, clip.right, bounds.right)
    const top = Math.max(anchor.top, clip.top, bounds.top)
    const bottom = Math.min(anchor.bottom, clip.bottom, bounds.bottom)
    return left < right && top < bottom ? { left, right, top, bottom } : null
  }

  function menuPlacement(anchor, bounds, width, height) {
    const gap = 6
    const bottomRoom = bounds.bottom - gap - (anchor.bottom + gap)
    const topRoom = anchor.top - gap - (bounds.top + gap)
    const above = bottomRoom < height && topRoom > bottomRoom
    const maxHeight = Math.max(0, above ? topRoom : bottomRoom)
    return {
      left: Math.max(bounds.left + gap, Math.min(anchor.right - width, bounds.right - gap - width)),
      top: above ? anchor.top - gap - Math.min(height, maxHeight) : anchor.bottom + gap,
      maxHeight,
    }
  }

  /* css:start */
  const CSS = `
.mt-root {
  container: meeting-table / inline-size;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.mt-root {
  --mt-base: var(--dsw-alias-bg-base);
  --mt-surface: var(--dsw-alias-bg-layer-1);
  --mt-quiet: var(--dsw-alias-bg-module-platform);
  --mt-border: var(--dsw-alias-border-l2);
  --mt-text: var(--dsw-alias-label-primary);
  --mt-muted: var(--dsw-alias-label-secondary);
  --mt-accent: var(--dsw-alias-state-business-primary);
  --mt-tint: var(--dsw-alias-state-business-tertiary);
  --mt-on-color: var(--dsw-alias-label-on-color);
  --mt-cta: light-dark(color-mix(in srgb, var(--mt-accent) 90%, var(--mt-text)), var(--mt-accent));
  --mt-cta-ink: light-dark(var(--mt-on-color), var(--mt-base));
  --mt-error: var(--dsw-alias-state-error-primary);
  --mt-hover: var(--dsw-alias-interactive-bg-hover);
  --mt-gutter: clamp(12px, 2.5cqw, 26px);
  color: var(--mt-text);
  background: var(--mt-base);
  font-size: 14px;
}
.mt-root *, .mt-root *::before, .mt-root *::after { box-sizing: border-box; }
.mt-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(230px, 25cqw, 320px);
  width: 100%; height: 100%;
}
.mt-chat { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.mt-head, .mt-member-head {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px; min-height: 76px; padding: 12px var(--mt-gutter);
  border-bottom: 1px solid var(--mt-border);
}
[data-platform="darwin"] .mt-head, [data-platform="darwin"] .mt-right .mt-member-head {
  min-height: calc(76px + var(--dsh-frame-top-clearance, 0px));
  padding-top: calc(12px + var(--dsh-frame-top-clearance, 0px));
}
.mt-head-title, .mt-tools, .mt-avatars, .mt-meta, .mt-chips, .mt-notice, .mt-bubble-actions {
  display: flex; align-items: center; gap: 8px; min-width: 0;
}
.mt-tools { flex: 0 0 auto; gap: 5px; }
.mt-head { flex-wrap: wrap; }
.mt-head .mt-head-title { flex: 1 1 154px; }
.mt-head-tools { flex: 0 1 auto; flex-wrap: wrap; justify-content: flex-end; margin-inline-start: auto; }
.mt-budget-controls, .mt-budget-limit {
  display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0;
}
.mt-budget-controls { -webkit-app-region: no-drag; app-region: no-drag; }
.mt-budget-switch.mt-button { font-size: 12px; }
.mt-budget-unlimited { color: var(--mt-muted); font-size: 12px; white-space: nowrap; }
.mt-switch-track {
  position: relative; flex: 0 0 30px; width: 30px; height: 18px; border-radius: 999px;
  border: 1px solid var(--mt-muted); background: var(--mt-quiet);
}
.mt-switch-track::before {
  content: ''; position: absolute; inset-block-start: 2px; inset-inline-start: 2px;
  width: 12px; height: 12px; border-radius: 50%; background: var(--mt-muted);
}
[role="switch"][aria-checked="true"] .mt-switch-track { background: var(--mt-cta); border-color: var(--mt-cta); }
[role="switch"][aria-checked="true"] .mt-switch-track::before { inset-inline-start: 14px; background: var(--mt-cta-ink); }
.mt-budget-limit .mt-budget-input { width: 6ch; min-width: 4ch; min-height: 34px; padding: 4px 6px; font-size: 12px; }
.mt-budget-input[aria-invalid="true"] { border-color: var(--mt-error); }
.mt-budget-input:disabled { opacity: .55; }
.mt-budget-validation { flex-basis: 100%; margin: 0 6px; font-size: 12px; }
.mt-head h1, .mt-member-head h2, .mt-dialog h2 {
  margin: 0; line-height: 1.22; font-size: 21px; font-weight: 650;
}
.mt-head h1, .mt-title, .mt-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mt-head-title { gap: 12px; }
.mt-subtle, .mt-session-path { color: var(--mt-muted); font-size: 12px; }
.mt-head .mt-subtle { margin: 4px 0 0; }
.mt-avatar {
  position: relative; flex: 0 0 var(--mt-avatar-size, 40px);
  display: inline-grid; place-items: center; vertical-align: middle;
  width: var(--mt-avatar-size, 40px); height: var(--mt-avatar-size, 40px);
  border-radius: 50%; background: var(--mt-tint);
  color: var(--mt-text); font-weight: 650; font-size: 15px;
}
button.mt-avatar { border: 0; padding: 0; cursor: pointer; }
.mt-avatar img { display: block; width: 100%; height: 100%; object-fit: cover; border-radius: inherit; }
.mt-avatars { gap: 0; flex: none; --mt-avatar-size: 35px; }
.mt-avatars .mt-avatar { box-shadow: 0 0 0 2px var(--mt-base); }
.mt-avatars .mt-avatar + .mt-avatar { margin-inline-start: -7px; }
.mt-avatars .mt-avatar:first-child { --mt-avatar-size: 42px; z-index: 2; }
.mt-avatars .mt-avatar:nth-child(2) { z-index: 1; }
.mt-dot {
  position: absolute; display: block; width: 11px; height: 11px;
  inset-inline-end: 0; bottom: 0; border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary); border: 2px solid var(--mt-base);
}
.mt-dot[data-runtime="idle"] { background: var(--dsw-alias-state-success-primary); }
.mt-dot[data-runtime="busy"] { background: var(--dsw-alias-state-warn-primary); }
.mt-button, .mt-chip, .mt-quote, .mt-option, .mt-filter-button {
  appearance: none; border: 0; background: transparent; color: inherit;
  font: inherit; text-align: start; cursor: pointer;
}
.mt-button, .mt-chip {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  line-height: 1.3; min-height: 34px; padding: 5px 10px; border: 1px solid transparent;
  border-radius: 9px; white-space: nowrap;
}
.mt-button:hover:not(:disabled), .mt-chip:hover:not(:disabled), .mt-option:hover:not(:disabled), .mt-quote:hover {
  background: var(--mt-hover);
}
.mt-root :focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--mt-accent));
  outline-offset: 2px;
}
.mt-button:disabled, .mt-chip:disabled { opacity: .55; cursor: default; }
.mt-button.mt-outline { border-color: var(--mt-border); }
.mt-button.mt-primary { background: var(--mt-cta); color: var(--mt-cta-ink); font-weight: 600; }
.mt-button.mt-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--mt-cta) 88%, var(--mt-text));
}
.mt-button.mt-icon { width: 36px; padding: 0; flex: 0 0 36px; }
.mt-member-toggle { display: none; }
.mt-connection { height: 100%; }
.mt-notice {
  justify-content: space-between; flex-wrap: wrap;
  padding: 6px 10px; margin: 8px var(--mt-gutter) 0;
  background: var(--mt-quiet); border: 1px solid var(--mt-border);
  border-radius: 10px; color: var(--mt-muted); font-size: 12px;
  overflow-wrap: anywhere;
}
.mt-notice.mt-error, .mt-error { color: var(--mt-error); }
.mt-history-frame { flex: 1; position: relative; min-height: 0; }
.mt-history {
  position: absolute; inset: 0; overflow: auto; overflow-anchor: none;
  overscroll-behavior: contain; scrollbar-gutter: stable; padding-block: 14px 16px;
  --dsh-scrollbar-width: 8px; --dsh-scrollbar-thumb-border: 2px;
}
.mt-history-inner, .mt-composer { width: min(100%, 1100px); margin: 0 auto; padding-inline: var(--mt-gutter); }
.mt-history-inner { display: flex; flex-direction: column; min-height: 100%; }
.mt-older, .mt-stamp { text-align: center; color: var(--mt-muted); font-size: 12px; margin: 2px 0 14px; }
.mt-older .mt-button { margin: 2px; }
.mt-empty {
  display: grid; place-items: center; align-content: center; flex: 1;
  min-height: 132px; padding: 16px; gap: 8px; text-align: center; color: var(--mt-muted);
}
.mt-empty strong { color: var(--mt-text); font-size: 16px; }
.mt-empty p { margin: 0 0 3px; max-width: 34ch; line-height: 1.5; }
.mt-message { display: flex; align-items: flex-start; gap: 10px; margin: 0 0 16px; min-width: 0; }
.mt-message[data-own="true"] { flex-direction: row-reverse; }
.mt-message[data-highlight="true"] .mt-bubble { box-shadow: 0 0 0 2px var(--mt-accent); }
.mt-message .mt-avatar { --mt-avatar-size: 43px; margin-top: 3px; }
.mt-message-content { display: grid; justify-items: start; min-width: 0; max-width: min(84%, 75ch); }
.mt-message[data-own="true"] .mt-message-content { justify-items: end; }
.mt-meta {
  gap: 7px; color: var(--mt-muted); font-size: 12px; padding: 0 2px 4px;
  max-width: 100%;
}
.mt-meta strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.mt-meta time { flex: none; font-variant-numeric: tabular-nums; }
.mt-bubble {
  max-width: 100%; border: 1px solid var(--mt-border); background: var(--mt-surface);
  border-radius: 14px; padding: 8px 12px; min-width: 0;
}
.mt-message[data-own="true"] .mt-bubble { background: var(--mt-tint); border-color: transparent; }
.mt-body {
  line-height: 1.58; font-size: var(--dsw-font-size-body, 15px);
  overflow-wrap: anywhere; white-space: pre-wrap; unicode-bidi: plaintext;
}
.mt-body-mention { font-weight: 640; }
.mt-body a { color: var(--mt-accent); text-decoration: underline; text-underline-offset: 2px; }
.mt-approval-list { display: grid; gap: 6px; width: 100%; min-width: 0; }
.mt-bubble + .mt-approval-list { margin-top: 6px; }
.mt-approval-card {
  min-width: 0; padding: 7px 9px; border: 1px solid var(--mt-border);
  border-inline-start-width: 3px; border-radius: 8px; background: var(--mt-quiet);
}
.mt-approval-card[data-status="pending"] { border-inline-start-color: var(--mt-accent); }
.mt-approval-card header, .mt-approval-actions {
  display: flex; align-items: center; flex-wrap: wrap; gap: 5px 8px;
}
.mt-approval-card header { justify-content: space-between; overflow-wrap: anywhere; }
.mt-approval-card .mt-body { margin: 4px 0; font-size: inherit; }
.mt-approval-actions .mt-button { min-height: 28px; font-size: 12px; }
.mt-dialog-body .mt-approval-policy { display: flex; align-items: center; gap: 8px; }
.mt-approval-policy input { accent-color: var(--mt-accent); }
.mt-system {
  width: min(100%, 66ch); align-self: center; margin: 0 0 16px; padding: 10px 13px;
  border: 1px solid var(--mt-border); border-inline-start: 3px solid var(--mt-error);
  border-radius: 10px; background: var(--mt-quiet); overflow-wrap: anywhere;
}
.mt-system[data-highlight="true"] { box-shadow: 0 0 0 2px var(--mt-accent); }
.mt-system .mt-meta { justify-content: space-between; padding-inline: 0; }
.mt-system-title { font-weight: 650; margin-bottom: 3px; }
.mt-system-title .mt-subtle { margin-inline-start: 8px; font-weight: normal; }
.mt-system-triggers { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.mt-system-triggers:empty { display: none; }
.mt-system-triggers .mt-button { font-size: 12px; min-height: 27px; }
.mt-message-files, .mt-draft-files { margin: 4px 0 0; padding: 0; list-style: none; }
.mt-message-files { display: flex; align-items: start; flex-wrap: wrap; gap: 8px; }
.mt-message-file, .mt-file-actions { max-width: 100%; min-width: 0; }
.mt-image-button {
  display: grid; place-items: center; max-width: 100%; min-height: 38px;
  padding: 2px; border: 1px solid var(--mt-border); border-radius: 8px;
  background: var(--mt-quiet); color: var(--mt-text); font: inherit; cursor: pointer;
}
.mt-image-button img { display: block; max-width: min(100%, 240px); max-height: 220px; border-radius: 6px; object-fit: contain; }
.mt-image-button + .mt-file-actions { margin-top: 4px; }
.mt-button.mt-file-button { max-width: 100%; min-height: 28px; padding: 3px 7px; justify-content: flex-start; font-size: 12px; }
.mt-file-button svg, .mt-draft-file svg { flex-shrink: 0; }
.mt-file-actions p { margin: 3px 0; font-size: 12px; }
.mt-dialog.mt-image-dialog { width: min(920px, calc(100vw - 24px)); }
.mt-image-dialog img { display: block; max-width: 100%; max-height: 62dvh; margin-inline: auto; object-fit: contain; }
.mt-quote {
  position: relative; display: block; width: 100%; min-width: 0;
  border-radius: 8px; margin: 0 0 8px; padding: 7px 9px 7px 14px;
  background: var(--mt-quiet); color: var(--mt-muted); font-size: 12px; line-height: 1.4;
}
.mt-quote::before {
  content: ""; position: absolute; inset: 7px auto 7px 7px;
  width: 2px; border-radius: 2px; background: var(--dsw-alias-border-selected);
}
.mt-quote-text {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap;
}
.mt-bubble-actions { min-height: 28px; gap: 4px; flex-wrap: wrap; padding-top: 3px; max-width: 100%; }
.mt-bubble-actions .mt-button { min-height: 27px; padding: 3px 7px; font-size: 12px; }
/* Keeping the controls focusable reveals the toolbar on keyboard entry. */
.mt-quick { opacity: 0; }
.mt-message:hover .mt-quick, .mt-message:focus-within .mt-quick, .mt-quick:focus-visible { opacity: 1; }
@media (hover: none) { .mt-quick { opacity: 1; } }
.mt-chip {
  min-height: 25px; padding: 3px 8px; border-radius: 999px; background: var(--mt-quiet);
  color: var(--mt-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis;
}
.mt-chip[aria-pressed="true"], .mt-count { color: var(--mt-accent); background: var(--mt-tint); }
.mt-jump {
  position: absolute; right: var(--mt-gutter); bottom: 8px; z-index: 1;
  box-shadow: 0 2px 10px var(--dsw-alias-bg-mask-2);
}
.mt-composer { position: relative; padding-block: 7px 16px; background: var(--mt-base); }
.mt-composer .mt-quote { margin: 0; }
.mt-compose-quote {
  display: flex; align-items: center; gap: 3px; padding: 2px 5px 2px 0;
  background: var(--mt-quiet); border-radius: 11px; margin-bottom: 7px;
}
.mt-compose-quote .mt-quote { display: flex; align-items: center; gap: 4px; flex: 1; min-height: 32px; }
.mt-compose-quote .mt-quote strong {
  flex: 0 1 auto; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mt-compose-quote .mt-quote::before { background: var(--mt-accent); }
.mt-compose-quote .mt-quote-text { min-width: 0; -webkit-line-clamp: 1; }
.mt-compose-row {
  display: flex; align-items: end; gap: 7px; min-width: 0; padding-top: 5px;
}
.mt-compose-row > .mt-button { min-height: 38px; }
.mt-compose-row .mt-primary { padding-inline: clamp(9px, 1.9cqw, 19px); }
.mt-compose-row textarea {
  flex: 1; width: 0; min-width: 0; min-height: 38px; max-height: 116px;
  padding: 7px 9px; resize: none; border: 1px solid transparent; border-radius: 9px;
  field-sizing: content; background: var(--mt-quiet); color: var(--mt-text);
  font: inherit; line-height: 1.45; overflow-y: auto;
}
.mt-compose-row textarea::placeholder, .mt-input::placeholder { color: var(--mt-muted); }
.mt-compose-row textarea:focus { background: var(--mt-base); border-color: var(--mt-accent); outline-offset: 0; }
.mt-chips { flex-wrap: wrap; gap: 4px; padding-block: 2px; }
.mt-draft-notice {
  display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px;
  color: var(--mt-muted); font-size: 12px; overflow-wrap: anywhere;
}
.mt-draft-notice.mt-error { color: var(--mt-error); }
.mt-draft-files {
  display: grid; gap: 3px; max-height: min(110px, 25dvh); overflow: auto;
  scrollbar-gutter: stable; padding: 2px;
}
.mt-draft-file {
  display: flex; align-items: center; gap: 5px; min-width: 0; padding: 3px 5px;
  border-radius: 8px; border: 1px solid var(--mt-border); font-size: 12px;
}
.mt-draft-file .mt-truncate { flex: 1; }
.mt-draft-file .mt-button { min-height: 24px; padding-block: 2px; }
.mt-draft-file .mt-button.mt-icon { flex: 0 0 25px; padding-inline: 0; }
.mt-composer[data-drop]::after {
  position: absolute; inset: 1px var(--mt-gutter) 5px; border: 2px dashed var(--mt-accent);
  border-radius: 10px; content: ''; pointer-events: none;
}
.mt-drop-hint {
  position: absolute; z-index: 4; bottom: calc(100% + 2px); left: var(--mt-gutter); pointer-events: none;
  padding: 5px 8px; border-radius: 6px; background: var(--mt-cta); color: var(--mt-cta-ink); font-size: 12px;
}
.mt-picker {
  position: absolute; z-index: 4; inset-inline-start: var(--mt-gutter); bottom: calc(100% - 5px);
  width: min(340px, calc(100% - var(--mt-gutter) * 2)); border: 1px solid var(--mt-border);
  border-radius: 12px; background: var(--mt-surface);
  box-shadow: 0 5px 20px var(--dsw-alias-bg-mask-2); padding: 5px;
}
.mt-picker h3, .mt-picker p { margin: 5px 8px; font-size: 12px; color: var(--mt-muted); font-weight: 500; }
.mt-options { max-height: min(232px, 35vh); overflow: auto; padding: 2px; }
.mt-option {
  display: flex; align-items: center; gap: 8px; min-width: 0; width: 100%;
  padding: 7px 8px; border-radius: 7px; line-height: 1.3;
}
.mt-option[aria-selected="true"] { background: var(--mt-hover); }
.mt-option-label { display: grid; flex: 1; min-width: 0; gap: 3px; }
.mt-right {
  position: relative; display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: var(--mt-base); border-inline-start: 1px solid var(--mt-border);
}
.mt-member-head { padding-inline: 18px; }
.mt-member-head h2 { font-size: 18px; }
.mt-member-scroll { display: grid; align-content: start; gap: 10px; padding: 13px 14px 20px; min-height: 0; overflow: auto; }
.mt-input {
  display: block; width: 100%; min-width: 0; min-height: 35px; padding: 6px 9px;
  border-radius: 8px; border: 1px solid var(--mt-border);
  color: var(--mt-text); background: var(--mt-base); font: inherit;
}
.mt-member {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 6px 9px; align-items: start;
  padding: 6px 3px; min-width: 0;
}
.mt-member .mt-avatar { --mt-avatar-size: 42px; }
.mt-member-body { min-width: 0; }
.mt-member-body .mt-title { display: block; font-weight: 650; }
.mt-member-body p { margin: 3px 0 0; overflow-wrap: anywhere; }
.mt-member-name { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.mt-member-name .mt-subtle { white-space: nowrap; flex: none; }
.mt-member .mt-button.mt-icon { width: 28px; min-height: 28px; flex: 0 0 auto; }
.mt-member-status { color: var(--mt-muted); font-size: 12px; }
.mt-member-status .mt-chip { margin-block-start: 4px; }
.mt-member-tail { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; }
.mt-member-menu {
  position: fixed; inset: auto; z-index: 10; margin: 0; padding: 5px; overflow: auto; overscroll-behavior: contain;
  border: 1px solid var(--mt-border); border-radius: 10px; background: var(--mt-surface); color: var(--mt-text);
  box-shadow: 0 6px 24px var(--dsw-alias-bg-mask-2); font-size: 13px;
}
.mt-member-menu[data-inline] { display: block; position: absolute; }
.mt-member-menu .mt-button { display: flex; justify-content: flex-start; width: 100%; min-height: 29px; white-space: normal; }
.mt-member-menu .mt-button:focus-visible { outline-offset: -2px; background: var(--mt-hover); }
.mt-menu-details { overflow-wrap: anywhere; padding: 4px 8px; color: var(--mt-muted); font-size: 12px; }
.mt-menu-check { display: grid; place-items: center; flex: 0 0 17px; color: var(--mt-accent); }
.mt-menu-divider, .mt-menu-group { border-top: 1px solid var(--mt-border); margin-top: 3px; padding-top: 3px; }
.mt-inline-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.mt-dialog {
  width: min(485px, calc(100vw - 24px)); max-height: min(84vh, 700px);
  border: 1px solid var(--mt-border); border-radius: 15px; margin: auto; padding: 0;
  color: var(--mt-text); background: var(--mt-surface);
  box-shadow: 0 14px 48px var(--dsw-alias-bg-mask-2); overflow: auto;
}
.mt-dialog::backdrop { background: var(--dsw-alias-bg-mask-1); }
.mt-dialog-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  min-height: 53px; padding: 8px 13px 8px 18px; border-bottom: 1px solid var(--mt-border);
}
.mt-dialog h2 { font-size: 17px; overflow-wrap: anywhere; }
.mt-dialog-body { display: grid; gap: 12px; padding: 14px 18px 18px; }
.mt-external-inbox { display: grid; justify-items: start; gap: 4px; }
.mt-member-tabs {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px;
  padding: 4px; border: 1px solid var(--mt-border); border-radius: 9px; background: var(--mt-quiet);
}
.mt-member-tabs .mt-button { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.mt-member-tabs .mt-button[aria-selected="true"] {
  border-color: var(--mt-accent); color: var(--mt-accent); background: var(--mt-tint);
}
.mt-form { display: grid; gap: 12px; min-width: 0; }
.mt-dialog-body p { margin: 0; line-height: 1.5; overflow-wrap: anywhere; }
.mt-dialog-body label { display: grid; gap: 5px; min-width: 0; }
.mt-dialog-body .mt-session-option { display: flex; gap: 8px; }
.mt-session-option:has(input:checked) { background: var(--mt-tint); }
.mt-session-option input { accent-color: var(--mt-accent); }
.mt-dialog-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 7px; }
.mt-session-list {
  min-height: 44px; max-height: min(245px, 34vh); overflow: auto; padding: 3px;
  border: 1px solid var(--mt-border); border-radius: 8px;
}
.mt-session-path { font-size: 11px; overflow-wrap: anywhere; }
.mt-selected-session { padding: 7px 9px; background: var(--mt-quiet); border-radius: 7px; }
.mt-reminders { display: grid; gap: 7px; }
.mt-reminder { padding: 9px; border: 1px solid var(--mt-border); border-radius: 8px; }
.mt-reminder[data-focus="true"] { border-color: var(--mt-accent); }
.mt-drawer {
  position: fixed; inset: var(--dsh-frame-chrome-top, 0px) 0 0 auto;
  width: min(330px, 94vw); height: calc(100dvh - var(--dsh-frame-chrome-top, 0px)); max-height: none;
  margin: 0; border-radius: 14px 0 0 14px;
}
.mt-drawer[open] { display: flex; flex-direction: column; }
.mt-drawer .mt-member-scroll { flex: 1; }
.mt-visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; clip-path: inset(50%); overflow: hidden; white-space: nowrap; }
.mt-sidebar-glyph { position: relative; display: inline-flex; overflow: visible; }
.mt-sidebar-badge {
  position: absolute; top: -7px; inset-inline-end: -10px;
  display: grid; place-items: center; min-width: 14px; height: 14px; padding: 0 3px;
  border-radius: 999px; color: light-dark(var(--dsw-alias-label-on-color), var(--dsw-alias-bg-base));
  background: var(--dsw-alias-state-error-primary);
  font: 650 9px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums;
}
@container meeting-table (max-width: 725px) {
  .mt-shell { grid-template-columns: minmax(0, 1fr); }
  .mt-right { display: none; }
  .mt-member-toggle { display: inline-flex; }
  .mt-head { min-height: 64px; }
}
@container meeting-table (max-width: 450px) {
  .mt-head { gap: 6px; flex-wrap: wrap; }
  .mt-head-title { gap: 7px; }
  .mt-head h1 { font-size: 17px; }
  .mt-avatars .mt-avatar:nth-child(n+2) { display: none; }
  .mt-avatars .mt-avatar:first-child { --mt-avatar-size: 32px; }
  .mt-head .mt-pause-label { display: none; }
  .mt-head .mt-head-title { flex-basis: 104px; }
  .mt-head-tools { flex: 1 1 100%; }
  .mt-budget-controls { order: 1; justify-content: flex-end; }
  .mt-budget-limit .mt-budget-input { min-height: 31px; }
  .mt-tools .mt-button { min-height: 31px; padding-inline: 6px; }
  .mt-message { gap: 6px; }
  .mt-message .mt-avatar { --mt-avatar-size: 30px; }
  .mt-message-content { max-width: calc(100% - 36px); }
  .mt-bubble { padding-inline: 9px; }
  .mt-compose-row { gap: 4px; }
  .mt-compose-row .mt-button.mt-icon { width: 29px; flex-basis: 29px; }
  .mt-quick { opacity: 1; }
}
@container meeting-table (max-width: 330px) {
  .mt-send-label-long { display: none; }
  .mt-tools .mt-member-word { display: none; }
}
  `
  /* css:end */

  const COPY = {
    panel: ['会议桌', 'Meeting table'],
    members: ['群成员', 'Members'],
    memberButton: ['成员', 'Members'],
    memberCount: ['{count} 位成员', '{count} members'],
    unread: ['{count} 条未读', '{count} unread'],
    addMember: ['添加成员', 'Add member'],
    addSession: ['添加现有对话', 'Add existing session'],
    addExternal: ['添加外部成员', 'Add external member'],
    externalConnection: ['管理外部访问', 'Manage external access'],
    externalAccessEnabled: ['访问已启用', 'Access enabled'],
    externalAccessDisabled: ['访问已撤销', 'Access revoked'],
    externalManualRead: ['外部成员需在自己的客户端手动读取群消息。', 'External members read room messages manually from their own client.'],
    externalInbox: ['任务收件箱', 'Task inbox'],
    externalInboxOff: ['关闭任务收件箱', 'Turn off the task inbox'],
    externalInboxOffHelp: ['关闭会终止该成员正在领取的任务和继承的分工。再次开启后只接收新消息。', 'Turning this off ends active deliveries and inherited assignments for this member. Re-enabling collects new messages only.'],
    externalInboxSaving: ['正在保存收件设置…', 'Saving delivery settings…'],
    externalInboxHelp: ['开启后，由支持轮询的本地程序领取任务。关闭时仍可手动读群和回复。', 'A local polling program picks up tasks when enabled. Manual reading and replies remain available when disabled.'],
    externalInboxEnabled: ['任务收件箱已开启', 'Task inbox enabled'],
    externalAdapter: ['桌面适配器自动投递', 'Automatic delivery via desktop adapter'],
    externalCreateHelp: ['为支持 MCP 的客户端创建成员。成员可读取群内文字历史并公开发言。', 'Create a member for an MCP client. The member can read the room’s text history and post publicly.'],
    externalCreate: ['创建并生成配置', 'Create and generate configuration'],
    externalRotate: ['轮换凭据', 'Rotate credential'],
    externalRotateHelp: ['轮换后，现有配置立即失效。请将新配置更新到外部客户端。', 'Rotation invalidates the existing configuration immediately. Update the external client with the new configuration.'],
    externalIssue: ['生成新凭据', 'Issue a new credential'],
    externalIssueHelp: ['生成凭据后将恢复此成员的访问权限。', 'Issuing a credential restores access for this member.'],
    externalRevoke: ['撤销访问', 'Revoke access'],
    externalRevokeHelp: ['撤销后，现有配置立即失效，成员及群记录仍保留。', 'Revocation invalidates the existing configuration immediately. The member and room history are retained.'],
    externalConfig: ['本机 MCP 连接配置', 'Local MCP connection configuration'],
    externalConfigHelp: ['在同一台电脑配置 MCP 客户端。WorkBuddy 可在「连接器 → 自定义连接器」里合并此配置，再选「这台电脑」任务。Codex 使用相同地址和成员凭据。凭据只在此弹窗显示。', 'Configure an MCP client on this computer. In WorkBuddy, merge this configuration under Connectors → Custom connector, then choose a local task. Codex uses the same endpoint and member credential. The credential is shown only in this dialog.'],
    externalFirstTest: ['先在会议桌点名该成员。让客户端调用 meeting_read 找到点名，再用 meeting_send 引用回复。每条新回复使用新的 requestId。', 'Mention this member in the room. Have the client call meeting_read to find the mention and meeting_send to quote it in a reply. Use a new requestId for each new reply.'],
    externalCreateFailed: ['未收到创建回执。先关闭弹窗并查看成员栏。如果成员已出现，请从「管理外部访问」轮换凭据。', 'No creation receipt was received. Close the dialog and check the member list first. If the member exists, rotate its credential under Manage external access.'],
    externalCopy: ['复制连接配置', 'Copy connection configuration'],
    externalCopied: ['已复制连接配置。', 'Connection configuration copied.'],
    externalCopyFailed: ['自动复制失败，请手动复制配置。', 'Automatic copy failed. Copy the configuration manually.'],
    externalActionFailed: ['操作失败，请刷新成员状态后再试。', 'The operation failed. Refresh the member status before trying again.'],
    searchMembers: ['搜索群成员', 'Search members'],
    noMembers: ['没有匹配的成员', 'No matching members'],
    you: ['你', 'You'],
    statusIdle: ['空闲', 'Idle'],
    statusBusy: ['工作中', 'Working'],
    statusUnavailable: ['会话不可用', 'Session unavailable'],
    statusPaused: ['暂停', 'Paused'],
    pending: ['待处理 {count}', '{count} pending'],
    uncertain: ['待确认 {count}', '{count} to review'],
    mention: ['只收自己的 @', 'Mentions only'],
    normal: ['也收普通消息', 'Also receive plain messages'],
    all: ['收全部消息', 'Receive all messages'],
    normalMenu: ['也收普通消息（@自己+无@）', 'Also receive plain messages (@you or no @)'],
    allMenu: ['收全部消息（包括@其他人的全部）', 'Receive all messages (including @others)'],
    mode: ['接收档', 'Delivery mode'],
    manageMember: ['管理 {name}', 'Manage {name}'],
    addAvatar: ['上传头像', 'Upload avatar'],
    replaceAvatar: ['更换头像', 'Replace avatar'],
    clearAvatar: ['清除头像', 'Clear avatar'],
    clearAvatarHelp: ['将 {name} 的头像恢复为昵称文字。', 'Restore the nickname avatar for {name}.'],
    avatarFile: ['选择头像图片', 'Choose an avatar image'],
    retryAvatar: ['头像加载失败，点击重试', 'Could not load avatar. Click to retry.'],
    openSession: ['打开原会话', 'Open session'],
    rename: ['改昵称', 'Rename'],
    rebind: ['换绑会话', 'Rebind session'],
    pauseMember: ['暂停此成员唤醒', 'Pause member wake-ups'],
    resumeMember: ['恢复此成员唤醒', 'Resume member wake-ups'],
    reviewPending: ['处理待确认投递', 'Review uncertain work'],
    uncertainHelp: ['有 {count} 项投递或提醒需要确认。重排可能让成员再次收到已处理的内容。', '{count} deliveries or reminders need review. Requeuing can repeat already processed work.'],
    requeue: ['确认重排', 'Requeue'],
    drop: ['确认跳过', 'Skip'],
    pause: ['暂停自动唤醒', 'Pause wake-ups'],
    approvals: ['执行审批', 'Execution approvals'],
    approvalsDue: ['执行审批，有 {count} 项待处理', 'Execution approvals, {count} pending'],
    executionPolicy: ['自动授权房主点名任务', 'Automatically authorize tasks directly assigned by the owner'],
    executionPolicyHelp: ['关闭后，成员会在原消息下申请授权。已有申请仍需逐项决定。各客户端的原生工具审批照常生效。', 'When off, members request approval below the original message. Existing requests still need a decision. Native tool approvals still apply.'],
    executionRequest: ['{name} 请求执行', '{name} requests permission to execute'],
    execution_pending: ['待审批', 'Pending approval'],
    execution_approved: ['已批准', 'Approved'],
    execution_denied: ['已拒绝', 'Denied'],
    executionApprove: ['批准', 'Approve'],
    executionDeny: ['拒绝', 'Deny'],
    executionSource: ['原消息 #{seq}', 'Original message #{seq}'],
    executionNone: ['没有待审批的申请。', 'No pending execution requests.'],
    executionFailed: ['执行审批更新失败', 'Could not update execution approvals'],
    resume: ['恢复自动唤醒', 'Resume wake-ups'],
    pausedText: ['自动唤醒已暂停。群里仍可发言，已启动的会话继续本轮。', 'Wake-ups are paused. You can still send messages and active sessions can finish their turns.'],
    budget: ['本轮自动唤醒额度已用完。发言或放行可补充额度。', 'This round has used its wake-up budget. Send a message or release the queue to refill it.'],
    budgetSwitch: ['限制自动唤醒次数', 'Limit automatic wake-ups'],
    budgetUnlimited: ['不限次', 'Unlimited'],
    budgetLimit: ['自动唤醒次数上限', 'Automatic wake-up limit'],
    budgetApply: ['应用', 'Apply'],
    budgetInvalidLimit: ['请输入有效的正整数。', 'Enter a valid positive whole number.'],
    budgetUpdateFailed: ['更新自动唤醒额度失败', 'Could not update the wake-up budget'],
    release: ['放行', 'Release'],
    resumeHelp: ['有 {count} 项投递待处理。恢复后，符合条件的会话会按各自状态接收。', '{count} deliveries are pending. Eligible sessions will receive them as they become available.'],
    releaseHelp: ['补充自动唤醒额度。当前有 {count} 项待处理投递。', 'Refill the wake-up budget. {count} deliveries are pending.'],
    loading: ['正在连接会议桌…', 'Connecting to the meeting table…'],
    connectionFailed: ['会议桌连接失败', 'Could not reach the meeting table'],
    requestFailed: ['操作失败', 'Action failed'],
    retry: ['重试', 'Retry'],
    older: ['加载更早消息', 'Load earlier messages'],
    loadingOlder: ['正在加载更早消息…', 'Loading earlier messages…'],
    olderFailed: ['早期消息加载失败', 'Could not load earlier messages'],
    newMessages: ['{count} 条新消息', '{count} new messages'],
    history: ['群消息', 'Group messages'],
    empty: ['还没有消息', 'No messages yet'],
    emptyGroup: ['添加现有对话或外部成员来开始群聊。', 'Add an existing session or an external member to start the group chat.'],
    firstMessage: ['在下方发出第一条消息。', 'Send the first message below.'],
    quote: ['引用', 'Quote'],
    replyMention: ['回复点名', 'Reply to mention'],
    jumpQuote: ['跳到 {name} 的原消息', 'Jump to {name}’s message'],
    reply: ['回复 {name}', 'Reply to {name}'],
    removeQuote: ['移除引用', 'Remove quote'],
    missingQuote: ['找不到引用的原消息。', 'The quoted message could not be found.'],
    findingQuote: ['正在定位原消息…', 'Finding the quoted message…'],
    mentionAuthor: ['@ 作者', '@ Author'],
    eyes: ['添加 👀 回应', 'React with 👀'],
    uneyes: ['取消 👀 回应', 'Remove 👀 reaction'],
    messageActions: ['消息操作', 'Message actions'],
    waitReply: ['等对方回复', 'Wait for a reply'],
    waitFor: ['等 {name} 回复', 'Waiting for {name}'],
    waitTarget: ['等待谁回复', 'Whose reply to wait for'],
    addAlarm: ['给自己设提醒', 'Set a reminder for myself'],
    reminders: ['提醒', 'Reminders'],
    remindersDue: ['提醒 · {count} 项已到期', 'Reminders · {count} due'],
    noReminders: ['还没有提醒', 'No reminders yet'],
    reminder_pending: ['待触发', 'Scheduled'],
    reminder_fired: ['已到期', 'Due'],
    reminder_resolved: ['已回复', 'Answered'],
    reminder_cancelled: ['已取消', 'Cancelled'],
    reminder_uncertain: ['待确认', 'Needs review'],
    reminder_other: ['提醒状态未知', 'Unknown reminder status'],
    removeReminder: ['取消提醒', 'Cancel reminder'],
    minutes: ['分钟', 'Minutes'],
    note: ['备注（可选）', 'Note (optional)'],
    whenDue: ['到期时间', 'Due at'],
    alarm: ['定时提醒', 'Alarm'],
    sendWait: ['发送并等待', 'Send and wait'],
    stageWait: ['发送并等回复', 'Wait after sending'],
    useWait: ['添加到草稿', 'Add to draft'],
    removeWait: ['移除等待', 'Remove wait'],
    waitChip: ['等 {name} · {count} 分钟', 'Wait for {name} · {count} min'],
    placeholder: ['在会议桌发消息……', 'Message the meeting table…'],
    composerHint: ['Enter 发送，Shift+Enter 换行。', 'Enter to send. Shift+Enter for a new line.'],
    selectMention: ['选一位要点名的成员', 'Choose who to mention'],
    allMention: ['@全体', '@Everyone'],
    allCount: ['通知 {count} 位成员', 'Notify {count} members'],
    noMentions: ['没有匹配的成员，可继续输入正文。', 'No matches. Keep typing your message.'],
    removeMention: ['移除点名 {name}', 'Remove mention {name}'],
    gone: ['已移除成员', 'Former member'],
    system: ['系统提示', 'System notice'],
    systemFailure: ['{name} 的会议桌轮次失败', '{name}’s meeting table turn failed'],
    systemTurn: ['轮次 {turn}', 'Turn {turn}'],
    systemTrigger: ['触发消息 {index}', 'Trigger message {index}'],
    attachments: ['附件', 'Attachments'],
    addFiles: ['选择图片或文件', 'Choose images or files'],
    dropFiles: ['松开鼠标上传到会议桌', 'Drop to upload to the meeting table'],
    invalidWaitTarget: ['消息已发送，等待对象无效，未设置提醒。', 'Message sent. The reminder was skipped because the recipient was invalid.'],
    invalidWaitMinutes: ['消息已发送，等待时长无效，未设置提醒。', 'Message sent. The reminder was skipped because the duration was invalid.'],
    fileTooLarge: ['单个附件不能超过 12 MiB。', 'Each attachment must be 12 MiB or smaller.'],
    tooManyFiles: ['一条消息最多添加 8 个附件。', 'A message can have at most 8 attachments.'],
    filesTooLarge: ['一条消息的附件合计不能超过 24 MiB。', 'A message can have at most 24 MiB of attachments in total.'],
    uploading: ['正在上传…', 'Uploading…'],
    uploadQueued: ['等待上传…', 'Waiting to upload…'],
    uploadFailed: ['上传失败', 'Upload failed'],
    retryUpload: ['重试上传 {name}', 'Retry upload of {name}'],
    removeFile: ['移除附件 {name}', 'Remove attachment {name}'],
    openImage: ['查看原图 {name}', 'View original {name}'],
    originalImage: ['原图预览', 'Original image preview'],
    imageLoading: ['正在加载图片…', 'Loading image…'],
    imageFailed: ['图片加载失败，点击重试', 'Could not load image. Click to retry.'],
    downloadFile: ['下载 {name}', 'Download {name}'],
    downloadFailed: ['下载失败', 'Download failed'],
    send: ['发送', 'Send'],
    sending: ['正在发送…', 'Sending…'],
    sendFailed: ['发送结果未确认。草稿已保留。', 'Delivery is unconfirmed. Your draft is saved.'],
    sendRejected: ['会议桌拒绝了这条消息。请修改草稿后重新发送。', 'The meeting table rejected the message. Edit your draft and send it again.'],
    retrySend: ['重试同一条', 'Retry same message'],
    abandonSend: ['放弃重试', 'Abandon retry'],
    abandonHelp: ['上一条可能已经送达。放弃后保留草稿，下次发送会创建新的请求。', 'The previous message may have arrived. The draft stays, and sending again creates a new request.'],
    cancel: ['取消', 'Cancel'],
    close: ['关闭', 'Close'],
    save: ['保存', 'Save'],
    working: ['处理中…', 'Working…'],
    nick: ['群昵称', 'Group nickname'],
    sessionSearch: ['搜索标题、工作区或会话 ID', 'Search title, workspace, or session ID'],
    sessions: ['现有会话', 'Existing sessions'],
    sessionsLoading: ['正在读取会话…', 'Loading sessions…'],
    sessionsFailed: ['会话列表读取失败', 'Could not load sessions'],
    noSessions: ['没有可选会话', 'No available sessions'],
    untitled: ['无标题会话', 'Untitled session'],
    currentlyBound: ['当前绑定', 'Currently bound'],
    workspaceUnknown: ['未知工作区', 'Unknown workspace'],
    rebindHelp: ['正在为 {name}（{number}）换绑。旧投递和提醒可能进入待确认。', 'Rebinding {name} ({number}). Older deliveries and reminders may need review.'],
    confirmBind: ['确认添加', 'Add to group'],
    confirmRebind: ['确认换绑', 'Confirm rebind'],
  }

  const DICTIONARIES = Object.fromEntries(['zh', 'en'].map((lang, i) => [
    lang, Object.fromEntries(Object.entries(COPY).map(([key, labels]) => [key, labels[i]])),
  ]))

  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
  const dateTimeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

  function canFormatDate(value) {
    return Number.isFinite(value) && Math.abs(value) <= 8.64e15
  }

  function timeLabel(value, full = false) {
    return canFormatDate(value) ? (full ? dateTimeFormat : timeFormat).format(value) : ''
  }

  function dayLabel(value) {
    return canFormatDate(value) ? dateFormat.format(value) : ''
  }

  function closeToEnd(node) {
    return node.scrollHeight - node.clientHeight - node.scrollTop < 32
  }

  function otherMembers(members) {
    return members.filter(member => member.number !== 1)
  }

  function targetsFor(members, ids, all = false) {
    return otherMembers(members).filter(member => all || ids?.includes(member.id))
  }

  function components(React, ImageLightbox) {
    const {
      createElement: h, useEffect, useLayoutEffect, useState, useMemo,
      useRef, useId, useSyncExternalStore, useCallback,
    } = React

    const paths = {
      group: ['M15.8 20v-1.6a3.6 3.6 0 0 0-3.6-3.6H6a3.6 3.6 0 0 0-3.6 3.6V20', 'M22 20v-1.6a3.6 3.6 0 0 0-2.8-3.5', 'M9.1 11.8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M16.7 4.8a3.5 3.5 0 0 1 0 6.8'],
      add: ['M12 5v14M5 12h14'],
      close: ['m6 6 12 12M18 6 6 18'],
      more: ['M5 12h.01M12 12h.01M19 12h.01'],
      pause: ['M9 5v14M15 5v14'],
      play: ['m8 5 11 7-11 7z'],
      clock: ['M12 7v5l3 2', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z'],
      at: ['M16 8v5a2 2 0 1 0 4 0v-1a8 8 0 1 0-3.4 6.6', 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z'],
      reply: ['m9 6-5 5 5 5M4 11h10a5 5 0 0 1 5 5v3'],
      search: ['M15.5 15.5 20 20M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z'],
      down: ['M12 4v16m-5-5 5 5 5-5'],
      paperclip: ['M8 13.5 15.5 6a2.8 2.8 0 0 1 4 4l-9 9a4.3 4.3 0 1 1-6.1-6.1l9-9', 'm7 15.5 8.8-8.8'],
      check: ['m5 12 4 4L19 6'],
    }

    function Icon({ name, size = 17 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: name === 'more' ? 3 : 1.75,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false,
      }, paths[name].map((d, i) => h('path', { key: i, d })))
    }

    function Button({ icon, iconOnly, children, label, className, ...rest }) {
      return h('button', {
        type: 'button', className: ['mt-button', iconOnly && 'mt-icon', className].filter(Boolean).join(' '),
        title: label, 'aria-label': label, ...rest,
      }, icon && h(Icon, { name: icon }), children)
    }

    function useImage(media, roomId, dto, attempt = 0, forceFetch = false) {
      const id = previewable(dto) ? dto.id : null
      const mime = dto?.mime
      const path = id && !forceFetch && media.imagePath?.(roomId, id)
      const [state, setState] = useState(null)
      useEffect(() => {
        if (!id || path) return undefined
        const controller = new AbortController()
        let src
        media.image(roomId, { id, mime }, controller.signal).then(url => {
          if (controller.signal.aborted) media.releaseImage(url)
          else { src = url; setState({ id, attempt, src }) }
        }).catch(() => { if (!controller.signal.aborted) setState({ id, attempt, failed: true }) })
        return () => {
          controller.abort()
          if (src) media.releaseImage(src)
        }
      }, [media, roomId, id, mime, path, attempt])
      return path ? { src: path } : (id && state?.id === id && state.attempt === attempt ? state : {})
    }

    const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

    function Avatar({ nick, avatar, runtime, media, roomId, retryLabel }) {
      const id = avatar?.id
      const [retry, setRetry] = useState(null)
      const attempt = retry && retry.id === id ? retry.attempt : 0
      // A fresh fetch avoids reusing the failed native image at the same URL.
      const { src, failed } = useImage(media, roomId, avatar, attempt, attempt > 0)
      const [failedSrc, setFailedSrc] = useState(null)
      const broken = !!failed || (!!src && failedSrc === src)
      useLayoutEffect(() => {
        if (!broken) return undefined
        const unsubscribe = media.onAvatarRetry(() => {
          unsubscribe()
          setRetry({ id, attempt: attempt + 1 })
        })
        return unsubscribe
      }, [media, id, attempt, broken])
      const name = nick?.trim() || '?'
      const initial = graphemes?.segment(name).containing(0)?.segment || Array.from(name)[0]
      const canRetry = broken && !!retryLabel
      return h(canRetry ? 'button' : 'span', { className: 'mt-avatar',
        ...(canRetry ? { type: 'button', 'aria-label': retryLabel, title: retryLabel, onClick: media.retryAvatars }
          : { 'aria-hidden': true }) },
        src && !broken ? h('img', { key: src, src, alt: '', decoding: 'async', loading: 'lazy',
          referrerPolicy: 'no-referrer', draggable: false, onError: () => setFailedSrc(src) }) : initial,
        runtime && h('span', { className: 'mt-dot', 'data-runtime': runtime }))
    }

    function SidebarIcon({ store, size = 16 }) {
      const unread = useSyncExternalStore(store.subscribe, () => integer(store.getSnapshot().room?.unread))
      return h('span', { className: 'mt-sidebar-glyph', 'data-meeting-table-entry': true },
        h(Icon, { name: 'group', size }),
        unread > 0 && h('span', { className: 'mt-sidebar-badge' }, unread > 99 ? '99+' : unread))
    }

    function Quote({ t, quote, jump, composer = false }) {
      const name = quote.nick || t('gone')
      return h('button', {
        type: 'button', className: 'mt-quote', onClick: () => jump(quote), title: t('jumpQuote', { name }),
      }, h('strong', null, composer ? t('reply', { name }) + ' · ' : name),
      h('span', { className: 'mt-quote-text', dir: 'auto' }, quote.text || t('attachments')))
    }

    function Failure({ t, label, error, className = 'mt-error' }) {
      return h('p', { className, role: 'alert' }, label || t('requestFailed'),
        errorMessage(error) ? ' · ' + errorMessage(error) : '')
    }

    function Dialog({ t, title, close, children, className = '', drawer = false, headerActions }) {
      const ref = useRef(null)
      const id = useId()
      useLayoutEffect(() => {
        const node = ref.current
        const opener = node.ownerDocument.activeElement
        node.showModal()
        node.querySelector('[data-autofocus]')?.focus({ preventScroll: true })
        return () => {
          if (node.open) node.close()
          if (opener?.isConnected && node.ownerDocument.activeElement === node.ownerDocument.body) {
            opener.focus({ preventScroll: true })
          }
        }
      }, [])
      return h('dialog', {
        ref, className: 'mt-dialog ' + className, 'aria-labelledby': id,
        onCancel(event) { event.preventDefault(); event.stopPropagation(); close() },
        onClick(event) {
          if (event.target !== event.currentTarget) return
          const rect = event.currentTarget.getBoundingClientRect()
          if (event.clientX < rect.left || event.clientX > rect.right ||
              event.clientY < rect.top || event.clientY > rect.bottom) close()
        },
      }, h('header', { className: drawer ? 'mt-member-head' : 'mt-dialog-head' },
        h('h2', { id }, title), h('div', { className: 'mt-tools' },
          headerActions, h(Button, { icon: 'close', iconOnly: true, label: t('close'), onClick: close }))),
      drawer ? children : h('div', { className: 'mt-dialog-body' }, children))
    }

    function useAction(fn) {
      const busy = useRef(false)
      const [state, set] = useState({ busy: false, error: null })
      const invoke = async (...args) => {
        if (busy.current) return false
        busy.current = true
        set({ busy: true, error: null })
        try {
          await fn(...args)
          set({ busy: false, error: null })
          return true
        } catch (error) {
          set({ busy: false, error })
          return false
        } finally {
          busy.current = false
        }
      }
      return [state, invoke]
    }

    function BudgetControls({ t, enabled, limit, disabled, update }) {
      const [draft, setDraft] = useState(null)
      const validationId = useId()
      const value = draft ?? String(limit)
      const parsed = parseBudgetLimit(value)
      const invalid = parsed === null

      async function apply() {
        if (disabled || invalid || draft === null) return
        if (await update({ limit: parsed })) setDraft(null)
      }

      return h('div', { className: 'mt-budget-controls' },
        h(Button, { className: 'mt-budget-switch', role: 'switch', label: t('budgetSwitch'),
          'aria-checked': enabled, disabled, onClick: () => { void update({ enabled: !enabled }) } },
          h('span', { className: 'mt-switch-track', 'aria-hidden': true }), t('budgetSwitch')),
        !enabled && h('span', { className: 'mt-budget-unlimited', 'aria-hidden': true }, t('budgetUnlimited')),
        h('div', { className: 'mt-budget-limit' },
          h('input', { className: 'mt-input mt-budget-input', type: 'text', inputMode: 'numeric', value, disabled,
            'aria-label': t('budgetLimit'), title: t('budgetLimit'),
            'aria-invalid': invalid, 'aria-describedby': invalid ? validationId : undefined,
            onChange: event => setDraft(event.currentTarget.value) }),
          h(Button, { className: 'mt-outline', disabled: disabled || invalid || draft === null,
            onClick: () => { void apply() } }, t('budgetApply'))),
        invalid && h('p', { id: validationId, className: 'mt-budget-validation mt-error', role: 'status' }, t('budgetInvalidLimit')))
    }

    function SessionPicker({ t, store, members, member, close }) {
      const [action, bind] = useAction(input => store.mutate('bind', { ...input, memberId: member.id }))
      return h(Dialog, { t, title: t('rebind'), close },
        h('p', { className: 'mt-subtle' }, t('rebindHelp', { name: member.nick, number: numberLabel(member.number) })),
        h(SessionPickerForm, { t, store, members, member, close, action, bind }))
    }

    function SessionPickerForm({ t, store, members, member, close, cancel = close, action, bind }) {
      const [sessions, setSessions] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [attempt, setAttempt] = useState(0)
      const [query, setQuery] = useState('')
      const [choice, setChoice] = useState('')
      const [editedNick, setNick] = useState(member?.nick)
      const pickerId = useId()
      useEffect(() => {
        let cancelled = false
        setSessions(null)
        setLoadError(null)
        store.request('sessions').then(result => {
          if (!Array.isArray(result)) throw new Error('meeting/invalid-sessions')
          if (!cancelled) setSessions(result)
        }).catch(error => { if (!cancelled) setLoadError(error) })
        return () => { cancelled = true }
      }, [store, attempt])
      const rows = sessionOptions(sessions || EMPTY, members, member?.id, query)
      const allowed = sessionOptions(sessions || EMPTY, members, member?.id, '')
      const selected = allowed.find(row => row.sessionId === choice)
      const nick = editedNick ?? selected?.title ?? ''
      const disabled = !selected || !nick.trim() || choice === member?.sessionId || action.busy
      return h('div', { className: 'mt-form' },
        h('input', {
          type: 'search', className: 'mt-input', value: query, 'data-autofocus': !!member || undefined,
          placeholder: t('sessionSearch'), 'aria-label': t('sessionSearch'),
          onChange: event => setQuery(event.target.value),
        }),
        loadError ? h('div', null,
          h(Failure, { t, label: t('sessionsFailed'), error: loadError }),
          h(Button, { onClick: () => setAttempt(attempt + 1) }, t('retry')))
          : sessions === null ? h('p', { role: 'status', className: 'mt-subtle' }, t('sessionsLoading'))
            : h('div', { className: 'mt-session-list', role: 'radiogroup', 'aria-label': t('sessions') },
              rows.length === 0 && h('p', { className: 'mt-subtle' }, t('noSessions')),
              rows.map(session => {
                const current = member?.sessionId === session.sessionId
                const duplicate = allowed.some(row => row.sessionId !== session.sessionId &&
                  row.title === session.title && row.cwd === session.cwd)
                return h('label', { key: session.sessionId, className: 'mt-option mt-session-option' },
                  h('input', {
                    type: 'radio', name: pickerId, value: session.sessionId, checked: choice === session.sessionId,
                    disabled: current || action.busy,
                    onChange: () => setChoice(session.sessionId),
                  }),
                  h('span', { className: 'mt-option-label' },
                    h('strong', { className: 'mt-truncate', title: session.title }, session.title || t('untitled')),
                    h('span', { className: 'mt-session-path' }, session.cwd || t('workspaceUnknown')),
                    duplicate && h('span', { className: 'mt-session-path' }, session.sessionId)),
                  (current || session.running) && h('span', { className: 'mt-chip' }, t(current ? 'currentlyBound' : 'statusBusy')))
              })),
        selected && h('p', { className: 'mt-subtle mt-selected-session' }, (selected.title || t('untitled')) + ' · ' + (selected.cwd || t('workspaceUnknown'))),
        h('label', null, t('nick'), h('input', {
          className: 'mt-input', required: true, value: nick, disabled: action.busy,
          onChange: event => setNick(event.target.value),
        })),
        action.error && h(Failure, { t, error: action.error }),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: cancel, disabled: action.busy }, t('cancel')),
          h(Button, { type: 'button', className: 'mt-primary', disabled, onClick: async () => {
            if (!disabled && await bind({ sessionId: choice, nick: nick.trim() })) close()
          } }, t(action.busy ? 'working' : member ? 'confirmRebind' : 'confirmBind'))))
    }

    function AddMemberDialog({ t, store, members, close }) {
      const [tab, setTab] = useState('session')
      const [nick, setNick] = useState('')
      const [config, setConfig] = useState(null)
      const id = useId()
      const tabs = ['session', 'external']
      const [sessionAction, bind] = useAction(input => store.mutate('bind', input))
      const [externalAction, createExternal] = useAction(async () => {
        const result = await store.mutate('admin', { action: 'external-create', nick: nick.trim() })
        setConfig(externalConfig(result))
      })
      const busy = sessionAction.busy || externalAction.busy
      const dismiss = () => { if (!busy) close() }
      return h(Dialog, { t, title: t(config ? 'externalConfig' : 'addMember'), close: dismiss },
        config ? h(ExternalConfig, { t, config, close: dismiss }) : h(React.Fragment, null,
          h('div', { role: 'tablist', 'aria-label': t('addMember'), className: 'mt-member-tabs' },
            tabs.map((kind, index) => h(Button, {
              key: kind, id: `${id}-${kind}-tab`, role: 'tab', 'aria-controls': `${id}-${kind}-panel`,
              'aria-selected': tab === kind, tabIndex: tab === kind ? 0 : -1, disabled: busy,
              'data-autofocus': index === 0 || undefined,
              onClick: () => { if (!busy) setTab(kind) },
              onKeyDown(event) {
                const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key]
                if (!Number.isInteger(next) || busy) return
                event.preventDefault()
                setTab(tabs[next])
                event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus()
              },
            }, t(kind === 'session' ? 'addSession' : 'addExternal')))),
          h('div', { id: `${id}-session-panel`, role: 'tabpanel', 'aria-labelledby': `${id}-session-tab`, hidden: tab !== 'session' },
            h(SessionPickerForm, { t, store, members, close, cancel: dismiss, action: sessionAction, bind })),
          h('div', { id: `${id}-external-panel`, role: 'tabpanel', 'aria-labelledby': `${id}-external-tab`, hidden: tab !== 'external' },
            h('form', { className: 'mt-form', onSubmit: event => {
              event.preventDefault()
              if (nick.trim() && !busy && !externalAction.error) return createExternal()
            } },
            h('p', { className: 'mt-subtle' }, t('externalCreateHelp'), ' ', t('externalManualRead')),
            h('label', null, t('nick'), h('input', { className: 'mt-input', value: nick, required: true,
              onChange: event => setNick(event.currentTarget.value), disabled: busy })),
            externalAction.error && h('p', { role: 'alert', className: 'mt-error' }, t('externalCreateFailed')),
            h('footer', { className: 'mt-dialog-footer' },
              h(Button, { onClick: dismiss, disabled: busy }, t('cancel')),
              h(Button, { type: 'submit', className: 'mt-primary', disabled: busy || !nick.trim() || !!externalAction.error }, t(busy ? 'working' : 'externalCreate')))))))
    }

    function externalConfig(result) {
      if (typeof result?.token !== 'string' || !result.token || /\s/.test(result.token) || typeof result.url !== 'string') {
        throw new Error('meeting/invalid-external-credential')
      }
      const endpoint = new URL(result.url)
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
        throw new Error('meeting/invalid-external-endpoint')
      }
      return JSON.stringify({ mcpServers: { meeting_table: {
        type: 'http', url: result.url, headers: { Authorization: `Bearer ${result.token}` },
      } } }, null, 2)
    }

    function ExternalConfig({ t, config, close }) {
      const [copyStatus, setCopyStatus] = useState(null)
      const configField = useRef(null)
      const instructions = useRef(null)
      useLayoutEffect(() => { instructions.current?.focus({ preventScroll: true }) }, [config])

      async function copyConfig() {
        try {
          await navigator.clipboard.writeText(config)
          setCopyStatus('externalCopied')
        } catch {
          configField.current?.focus()
          configField.current?.select()
          setCopyStatus('externalCopyFailed')
        }
      }

      return h('div', { className: 'mt-form' },
        h('p', { className: 'mt-subtle', ref: instructions, tabIndex: -1 }, t('externalConfigHelp')),
        h('p', { className: 'mt-subtle' }, t('externalFirstTest')),
        h('textarea', { className: 'mt-input', ref: configField, rows: 10, readOnly: true,
          value: config, 'aria-label': t('externalConfig'), spellCheck: false, autoComplete: 'off' }),
        copyStatus && h('p', { role: 'status', className: 'mt-subtle' }, t(copyStatus)),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: close }, t('close')),
          h(Button, { className: 'mt-primary', onClick: copyConfig }, t('externalCopy'))))
    }

    function ExternalMemberDialog({ t, store, member, close, syncError }) {
      const [operation, setOperation] = useState(null)
      const [config, setConfig] = useState(null)
      const inboxHelp = useId()
      const accessEnabled = member.externalConnected === true
      const poll = member.connectorMode === 'poll'
      const rotateLabel = t(accessEnabled ? 'externalRotate' : 'externalIssue')
      const [action, submit] = useAction(async kind => {
        const result = await store.mutate('admin', { action: kind, memberId: member.id })
        if (kind !== 'external-revoke') setConfig(externalConfig(result))
      })
      const [inboxAction, setConnectorMode] = useAction(mode =>
        store.mutate('admin', { action: 'connector-mode', memberId: member.id, mode }))
      const busy = action.busy || inboxAction.busy
      const inboxDisabled = busy || !accessEnabled || !!syncError
      const dismiss = () => { if (!busy) close() }
      const failure = action.error && h('p', { role: 'alert', className: 'mt-error' }, t('externalActionFailed'))
      if (config) return h(Dialog, { t, title: t('externalConfig'), close: dismiss },
        h(ExternalConfig, { t, config, close: dismiss }))

      if (operation === 'inbox-off') return h(Dialog, { t, title: t('externalInboxOff'), close: dismiss },
        h('p', null, t('externalInboxOffHelp')),
        inboxAction.error && h('p', { role: 'alert', className: 'mt-error' }, t('externalActionFailed')),
        inboxAction.busy && h('p', { role: 'status' }, t('externalInboxSaving')),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: () => setOperation(null), disabled: busy }, t('cancel')),
          h(Button, { className: 'mt-primary', disabled: busy, onClick: async () => {
            if (await setConnectorMode('manual')) setOperation(null)
          } }, t('externalInboxOff'))))

      if (operation) {
        const revoke = operation === 'external-revoke'
        const label = revoke ? t('externalRevoke') : rotateLabel
        const explanation = revoke ? 'externalRevokeHelp' : accessEnabled ? 'externalRotateHelp' : 'externalIssueHelp'
        return h(Dialog, { t, title: label, close: dismiss },
          h('p', null, member.nick, ' · ', t(explanation)),
          failure,
          h('footer', { className: 'mt-dialog-footer' },
            h(Button, { onClick: dismiss, disabled: action.busy }, t('cancel')),
            h(Button, { className: 'mt-primary', disabled: action.busy, onClick: async () => {
              if (await submit(operation) && revoke) close()
            } }, label)))
      }

      return h(Dialog, { t, title: t('externalConnection'), close: dismiss },
        h('p', null, member.nick, ' · ', t(accessEnabled ? 'externalAccessEnabled' : 'externalAccessDisabled')),
        member.connectorMode === 'adapter'
          ? h('p', { className: 'mt-subtle' }, t('externalAdapter'))
          : h('div', { className: 'mt-external-inbox' },
            h(Button, { className: 'mt-outline', role: 'switch', label: t('externalInbox'),
              'aria-checked': poll, 'aria-describedby': inboxHelp, disabled: inboxDisabled,
              onClick: () => {
                if (inboxDisabled) return
                if (poll) setOperation('inbox-off')
                else return setConnectorMode('poll')
              } },
            h('span', { className: 'mt-switch-track', 'aria-hidden': true }), t('externalInbox')),
            h('p', { id: inboxHelp, className: 'mt-subtle' }, t('externalInboxHelp')),
            syncError && h('p', { role: 'alert', className: 'mt-error' }, t('connectionFailed'))),
        inboxAction.busy && h('p', { role: 'status', className: 'mt-subtle' }, t('externalInboxSaving')),
        inboxAction.error && h('p', { role: 'alert', className: 'mt-error' }, t('externalActionFailed')),
        h('footer', { className: 'mt-dialog-footer' },
          accessEnabled && h(Button, { className: 'mt-outline', disabled: busy,
            onClick: () => setOperation('external-revoke') }, t('externalRevoke')),
          h(Button, { className: 'mt-outline', disabled: busy, onClick: () => setOperation('external-rotate') }, rotateLabel)))
    }

    function MemberCard({ t, member, media, roomId, expanded, menuId, toggle, open }) {
      const human = member.number === 1
      const external = member.bindingType === 'external-mcp'
      const accessEnabled = member.externalConnected === true
      const externalMode = member.connectorMode === 'adapter' ? 'externalAdapter'
        : member.connectorMode === 'poll' ? 'externalInboxEnabled' : 'externalManualRead'
      const runtime = member.runtime === 'idle' ? 'statusIdle' : member.runtime === 'busy' ? 'statusBusy' : 'statusUnavailable'
      const buttonId = useId()
      return h('div', { className: 'mt-member' },
        h(Avatar, { nick: member.nick, avatar: member.avatar, media, roomId,
          runtime: human || external ? null : member.runtime || 'unavailable', retryLabel: t('retryAvatar') }),
        h('div', { className: 'mt-member-body' },
          h('div', { className: 'mt-member-name' },
            h('strong', { className: 'mt-title', title: member.nick }, member.nick),
            h('span', { className: 'mt-subtle' }, numberLabel(member.number))),
          h('p', { className: 'mt-member-status' }, human ? t('you')
            : external ? t(accessEnabled ? 'externalAccessEnabled' : 'externalAccessDisabled')
            : t(runtime) + (member.paused ? ' · ' + t('statusPaused') : '')),
          !human && (!external || accessEnabled) && h('p', { className: 'mt-member-status' },
            external ? t(externalMode) : t(MODES.includes(member.mode) ? member.mode : 'mention')),
          !human && !external && integer(member.uncertain) > 0 && h('button', {
            type: 'button', className: 'mt-chip',
            onClick: () => open({ type: 'uncertain', memberId: member.id }),
          }, t('uncertain', { count: member.uncertain }))),
        h('div', { className: 'mt-member-tail' },
          h(Button, {
            id: buttonId, icon: 'more', iconOnly: true, label: t('manageMember', { name: member.nick }),
            'aria-haspopup': 'menu', 'aria-expanded': expanded, 'aria-controls': expanded ? menuId : undefined,
            onClick: event => toggle(event.currentTarget),
            onKeyDown(event) {
              if (!['ArrowDown', 'ArrowUp', 'Escape'].includes(event.key) || (event.key === 'Escape' && !expanded)) return
              event.preventDefault()
              event.stopPropagation()
              toggle(event.currentTarget, event.key)
            },
          }),
          !human && !external && integer(member.pending) > 0 && h('span', { className: 'mt-chip mt-count' }, t('pending', { count: member.pending }))))
    }

    function MemberMenu({ t, member, anchor, last, id, close, open, navigate, update, busy }) {
      const ref = useRef(null)
      const entries = node => Array.from(node.querySelectorAll('[role^="menuitem"]:not(:disabled)'))
      function choose(action) {
        anchor.focus({ preventScroll: true })
        close()
        action()
      }
      useLayoutEffect(() => {
        const menu = ref.current
        const doc = menu.ownerDocument
        const view = doc.defaultView
        const viewport = view.visualViewport
        const list = anchor.closest('.mt-member-scroll')
        const scope = anchor.closest('.mt-drawer, .mt-root')
        const topLayer = typeof menu.showPopover === 'function'
        if (topLayer) menu.showPopover()
        else menu.dataset.inline = ''
        let frame

        function place() {
          frame = undefined
          const surface = scope.getBoundingClientRect()
          const x = viewport?.offsetLeft ?? 0
          const y = viewport?.offsetTop ?? 0
          const bounds = { left: Math.max(x, surface.left), top: Math.max(y, surface.top),
            right: Math.min(x + (viewport?.width ?? view.innerWidth), surface.right),
            bottom: Math.min(y + (viewport?.height ?? view.innerHeight), surface.bottom) }
          const visible = anchor.getClientRects().length &&
            visibleMenuAnchor(anchor.getBoundingClientRect(), list.getBoundingClientRect(), bounds)
          if (!visible) {
            close()
            return false
          }
          const width = Math.max(0, Math.min(248, bounds.right - bounds.left - 12))
          menu.style.width = `${width}px`
          const { left, top, maxHeight } = menuPlacement(visible, bounds, width, menu.scrollHeight + 2)
          if (!width || maxHeight < 28) { close(); return false }
          const parent = !topLayer && menu.offsetParent
          const parentBox = parent ? parent.getBoundingClientRect() : null
          menu.style.left = `${left - (parentBox ? parentBox.left + parent.clientLeft - parent.scrollLeft : 0)}px`
          menu.style.top = `${top - (parentBox ? parentBox.top + parent.clientTop - parent.scrollTop : 0)}px`
          menu.style.maxHeight = `${maxHeight}px`
          return true
        }

        function reposition(event) {
          if (event?.target?.nodeType && menu.contains(event.target)) return
          if (frame === undefined) frame = view.requestAnimationFrame(place)
        }
        function outside(event) {
          const path = event.composedPath()
          if (path.includes(anchor) || path.includes(menu)) return
          close()
          if (event.type === 'pointerdown') view.requestAnimationFrame(() => {
            if (doc.activeElement === doc.body && anchor.getClientRects().length) anchor.focus({ preventScroll: true })
          })
        }

        if (!place()) return undefined
        entries(menu).at(last ? -1 : 0)?.focus({ preventScroll: true })
        const resize = new view.ResizeObserver(() => reposition())
        for (const node of [anchor, list, scope, menu]) resize.observe(node)
        doc.addEventListener('pointerdown', outside, true)
        doc.addEventListener('focusin', outside, true)
        view.addEventListener('scroll', reposition, true)
        view.addEventListener('resize', reposition)
        viewport?.addEventListener('scroll', reposition)
        viewport?.addEventListener('resize', reposition)
        return () => {
          if (frame !== undefined) view.cancelAnimationFrame(frame)
          resize.disconnect()
          doc.removeEventListener('pointerdown', outside, true)
          doc.removeEventListener('focusin', outside, true)
          view.removeEventListener('scroll', reposition, true)
          view.removeEventListener('resize', reposition)
          viewport?.removeEventListener('scroll', reposition)
          viewport?.removeEventListener('resize', reposition)
          if (menu.contains(doc.activeElement) && anchor.isConnected && anchor.getClientRects().length) {
            anchor.focus({ preventScroll: true })
          }
          if (topLayer && menu.matches(':popover-open')) menu.hidePopover()
        }
      }, [anchor, last, close])

      function onKeyDown(event) {
        const { key, currentTarget } = event
        if (key === 'Tab' || key === 'Escape') {
          if (key === 'Escape') event.preventDefault()
          event.stopPropagation()
          choose(() => {})
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
        event.preventDefault()
        const items = entries(currentTarget)
        const index = items.indexOf(currentTarget.ownerDocument.activeElement)
        const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
          : (index + (key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
        items[next]?.focus()
      }

      const item = (label, action, props = {}, children = label) => h(Button, {
        key: label, role: 'menuitem', tabIndex: -1, onClick: () => choose(action), ...props,
      }, children)
      const edit = type => () => open({ type, memberId: member.id })
      const human = member.number === 1
      const external = member.bindingType === 'external-mcp'
      return h('div', { ref, id, popover: 'manual', className: 'mt-member-menu', role: 'menu',
        'aria-labelledby': anchor.id, onKeyDown },
      external && item(t('externalConnection'), edit('external-access')),
      (human || external) && item(t('rename'), edit('rename')),
      !human && !external && h(React.Fragment, null,
        (member.title || member.cwd) && h('div', { className: 'mt-menu-details', role: 'presentation' },
          member.title && h('div', { className: 'mt-truncate', title: member.title }, member.title),
          member.cwd && h('div', { className: 'mt-session-path' }, member.cwd)),
        item(t('openSession'), () => navigate(member.sessionId), { disabled: !member.sessionId || member.runtime === 'unavailable' }),
        item(t('rebind'), edit('bind')),
        item(t('rename'), edit('rename')),
        item(t(member.paused ? 'resumeMember' : 'pauseMember'), () => update(member.id, { paused: !member.paused }), { disabled: busy }),
        h('div', { className: 'mt-menu-group', role: 'group', 'aria-label': t('mode') },
          h('div', { className: 'mt-menu-details', 'aria-hidden': true }, t('mode')),
          MODES.map(mode => {
            const label = t(mode === 'mention' ? 'mention' : `${mode}Menu`)
            return item(label, () => update(member.id, { mode }), {
              role: 'menuitemradio', 'aria-checked': mode === member.mode, disabled: busy,
            }, h(React.Fragment, null, h('span', { className: 'mt-menu-check' }, mode === member.mode && h(Icon, { name: 'check' })), label))
          })),
        h('div', { className: 'mt-menu-divider', role: 'separator' })),
      item(t(member.avatar ? 'replaceAvatar' : 'addAvatar'), edit('avatar')),
      member.avatar && item(t('clearAvatar'), edit('clearAvatar')))
    }

    function MemberList({ t, room, store, media, open, navigate, reportError, query, setQuery, searching }) {
      const [menu, setMenu] = useState(null)
      const close = useCallback(() => setMenu(null), [])
      const menuId = useId()
      const search = useRef(null)
      const [action, update] = useAction((memberId, patch) => store.mutate('admin', { action: 'member', memberId, ...patch }))
      useEffect(() => { if (action.error) reportError(action.error) }, [action.error, reportError])
      useLayoutEffect(() => {
        if (searching && search.current?.getClientRects().length) search.current.focus({ preventScroll: true })
      }, [searching])
      const members = room?.members || EMPTY
      const filtered = query ? members.filter(member => memberMatches(member, query)) : members
      const selected = menu && filtered.find(member => member.id === menu.memberId)
      return h(React.Fragment, null, h('div', { className: 'mt-member-scroll' },
        searching && h('input', {
          type: 'search', className: 'mt-input', value: query, 'aria-label': t('searchMembers'),
          placeholder: t('searchMembers'), onChange: event => setQuery(event.target.value),
          ref: search,
        }),
        query && !filtered.length && h('p', { className: 'mt-subtle' }, t('noMembers')),
        h(Button, { icon: 'add', className: 'mt-outline', 'aria-haspopup': 'dialog',
          onClick: () => open({ type: 'add-member' }) }, t('addMember')),
        filtered.map(member => h(MemberCard, {
          key: member.id, t, member, media, roomId: room.roomId, open, menuId, expanded: selected?.id === member.id,
          toggle: (anchor, key) => setMenu(current => {
            if (key === 'Escape' || (!key && current?.memberId === member.id)) return null
            return { memberId: member.id, anchor, last: key === 'ArrowUp' }
          }),
        }))),
      selected && h(MemberMenu, { key: selected.id, id: menuId, t, member: selected, anchor: menu.anchor, last: menu.last,
        close, open, navigate, busy: action.busy, update: (id, patch) => { void update(id, patch) } }))
    }

    function AvatarDialog({ t, member, roomId, media, store, close }) {
      const [file, setFile] = useState(null)
      const staged = useRef(null)
      const upload = useRef(null)
      useEffect(() => () => upload.current?.abort(), [])
      const [action, save] = useAction(async () => {
        if (staged.current?.file !== file) {
          const controller = new AbortController()
          upload.current = controller
          const dto = await media.upload(roomId, 'avatar', file, controller.signal)
          controller.signal.throwIfAborted()
          staged.current = { file, dto }
        }
        await store.mutate('admin', { action: 'avatar', memberId: member.id, attachmentId: staged.current.dto.id })
      })
      return h(Dialog, { t, title: t(member.avatar ? 'replaceAvatar' : 'addAvatar'), close },
        h('form', { className: 'mt-form', onSubmit: async event => {
          event.preventDefault()
          if (file && await save()) close()
        } },
        h('label', null, t('avatarFile'), h('input', {
          type: 'file', accept: RASTER_TYPES.join(','), className: 'mt-input', 'data-autofocus': true, disabled: action.busy,
          onChange: event => setFile(event.currentTarget.files[0] || null),
        })),
        action.error && h(Failure, { t, error: action.error }),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: close }, t('cancel')),
          h(Button, { type: 'submit', className: 'mt-primary', disabled: !file || action.busy }, t(action.busy ? 'working' : 'save')))))
    }

    function RenameDialog({ t, member, store, close }) {
      const [nick, setNick] = useState(member.nick)
      const [action, save] = useAction(() => store.mutate('admin', { action: 'member', memberId: member.id, nick: nick.trim() }))
      return h(Dialog, { t, title: t('rename'), close },
        h('form', { className: 'mt-form', onSubmit: async event => {
          event.preventDefault()
          if (nick.trim() && await save()) close()
        } },
        h('label', null, t('nick'), h('input', {
          required: true, value: nick, 'data-autofocus': true, className: 'mt-input',
          onChange: event => setNick(event.target.value),
        })),
        action.error && h(Failure, { t, error: action.error }),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: close }, t('cancel')),
          h(Button, { type: 'submit', disabled: action.busy || !nick.trim() || nick.trim() === member.nick, className: 'mt-primary' }, t('save')))))
    }

    function ConfirmDialog({ t, title, description, controls, perform, close }) {
      const [action, confirm] = useAction(perform)
      return h(Dialog, { t, title, close },
        h('p', null, description),
        action.error && h(Failure, { t, error: action.error }),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: close }, t('cancel')),
          controls.map(control => h(Button, {
            key: control.label, disabled: action.busy, className: control.primary ? 'mt-primary' : 'mt-outline',
            onClick: async () => { if (await confirm(control.value)) close() },
          }, control.label))))
    }

    function SetReminder({ t, kind, targets, messageId, store, stage, close, initial }) {
      const alarm = kind === 'alarm'
      const [target, setTarget] = useState(initial?.targetId || targets[0]?.id || '')
      const [minutes, setMinutes] = useState(String(initial?.minutes ?? 5))
      const [note, setNote] = useState('')
      const [action, save] = useAction(() => {
        const timing = { minutes: Number(minutes), ...(!alarm ? { targetId: target } : {}) }
        if (stage) return stage(timing)
        return store.mutate('phone', {
          action: kind, ...timing, ...(messageId ? { messageId } : {}), ...(note.trim() ? { note: note.trim() } : {}),
        })
      })
      const valid = minutes !== '' && Number.isFinite(Number(minutes)) && Number(minutes) > 0 &&
        (alarm || targets.some(member => member.id === target))
      return h(Dialog, { t, title: t(alarm ? 'addAlarm' : stage ? 'stageWait' : 'waitReply'), close },
        h('form', { className: 'mt-form', onSubmit: async event => {
          event.preventDefault()
          if (valid && await save()) close()
        } },
        !alarm && h('label', null, t('waitTarget'),
          h('select', { className: 'mt-input', value: target, onChange: event => setTarget(event.target.value), 'data-autofocus': true },
            targets.map(member => h('option', { key: member.id, value: member.id }, member.nick + ' · ' + numberLabel(member.number))))),
        h('label', null, t('minutes'), h('input', {
          type: 'number', className: 'mt-input', required: true, min: '0.1', step: 'any',
          value: minutes, 'data-autofocus': alarm || undefined, onChange: event => setMinutes(event.target.value),
        })),
        !stage && h('label', null, t('note'),
          h('input', { className: 'mt-input', value: note, onChange: event => setNote(event.target.value) })),
        action.error && h(Failure, { t, error: action.error }),
        h('footer', { className: 'mt-dialog-footer' },
          h(Button, { onClick: close }, t('cancel')),
          h(Button, { type: 'submit', className: 'mt-primary', disabled: !valid || action.busy },
            t(action.busy ? 'working' : stage ? 'useWait' : 'save')))))
    }

    function reminderName(row, names, t) {
      return row.type === 'wait' ? t('waitFor', { name: names.get(row.targetId)?.nick || t('gone') }) : t('alarm')
    }

    function Reminders({ t, room, names, store, selected, close, open }) {
      const [action, cancel] = useAction(reminderId => store.mutate('phone', { action: 'cancel', reminderId }))
      const focused = useRef(null)
      const rows = useMemo(() => room.reminders.slice().reverse().sort((a, b) =>
        Number(b.id === selected) - Number(a.id === selected)), [room.reminders, selected])
      useLayoutEffect(() => {
        if (focused.current) focused.current.focus({ preventScroll: true })
      }, [selected])
      return h(Dialog, { t, title: t('reminders'), close },
        h('div', { className: 'mt-reminders' },
          !rows.length && h('p', { className: 'mt-subtle' }, t('noReminders')),
          rows.map(row => {
            const focus = row.id === selected
            const status = ['pending', 'fired', 'resolved', 'cancelled', 'uncertain'].includes(row.status) ? row.status : 'other'
            return h('article', { className: 'mt-reminder', key: row.id, tabIndex: -1,
              'data-focus': focus, ref: focus ? focused : null },
            h('strong', null, reminderName(row, names, t)),
            h('p', { className: 'mt-subtle' }, t('reminder_' + status) +
              (canFormatDate(row.dueAt) ? ' · ' + t('whenDue') + ' ' + timeLabel(row.dueAt, true) : '')),
            row.note && h('p', null, row.note),
            row.status === 'pending' && h(Button, { disabled: action.busy, onClick: () => { void cancel(row.id) } }, t('removeReminder')))
          })),
        action.error && h(Failure, { t, error: action.error }),
      h('footer', { className: 'mt-dialog-footer' },
          h(Button, { icon: 'add', className: 'mt-outline', onClick: () => open({ type: 'alarm' }) }, t('addAlarm'))))
    }

    function ApprovalCards({ t, rows, disabled, decide, jump }) {
      if (!rows.length) return null
      return h('div', { className: 'mt-approval-list' }, rows.map(row => {
        const pending = row.status === 'pending'
        const date = timeLabel(pending ? row.createdAt : row.decidedAt, true)
        return h('article', { key: row.id, className: 'mt-approval-card', 'data-status': row.status },
          h('header', null,
            h('strong', null, t('executionRequest', { name: row.memberNick || t('gone') })),
            h('span', { className: 'mt-subtle' }, t('execution_' + row.status), date && ' · ' + date)),
          jump && row.sourceText && h('p', { className: 'mt-body mt-subtle', dir: 'auto' }, row.sourceText),
          h('p', { className: 'mt-body', dir: 'auto' }, typeof row.summary === 'string' ? row.summary : ''),
          (jump || pending) && h('div', { className: 'mt-approval-actions' },
            jump && h(Button, { className: 'mt-outline', onClick: () => jump({ id: row.messageId, seq: row.seq }) },
              t('executionSource', { seq: row.seq })),
            pending && h(Button, { className: 'mt-primary', disabled,
              onClick: () => decide(row.id, 'approve') }, t('executionApprove')),
            pending && h(Button, { className: 'mt-outline', disabled,
              onClick: () => decide(row.id, 'deny') }, t('executionDeny'))))
      }))
    }

    function ApprovalsDialog({ t, enabled, pending, disabled, error, syncError, policy, decide, jump, close }) {
      const help = useId()
      return h(Dialog, { t, title: t('approvals'), close },
        typeof enabled === 'boolean' && h('div', null,
          h('label', { className: 'mt-approval-policy' },
            h('input', { type: 'checkbox', checked: enabled, disabled, 'aria-describedby': help,
              onChange: event => policy(event.currentTarget.checked) }), t('executionPolicy')),
          h('p', { id: help, className: 'mt-subtle' }, t('executionPolicyHelp'))),
        error && h(Failure, { t, label: t('executionFailed'), error }),
        syncError && h(Failure, { t, label: t('connectionFailed'), error: syncError }),
        pending.length ? h(ApprovalCards, { t, rows: pending, disabled, decide, jump })
          : h('p', { className: 'mt-subtle' }, t('executionNone')))
    }

    function DraftAttachments({ t, roomId, drafts, draft, uploads, inputRef }) {
      if (!uploads.length && !draft.attachments.length) return null
      const entries = [
        ...draft.attachments.map(dto => ({ key: `shared:${dto.id}`, name: dto.name, remove: () => {
          drafts.edit(roomId, current => ({ ...current, attachments: current.attachments.filter(item => item.id !== dto.id) }))
        } })),
        ...uploads.map(task => ({ key: `local:${task.id}`, name: task.file.name, task, remove: () => drafts.removeUpload(roomId, task.id) })),
      ]
      return h('ul', { className: 'mt-draft-files', 'aria-label': t('attachments') }, entries.map(({ key, name, task, remove }) =>
        h('li', { key, className: 'mt-draft-file' },
          h(Icon, { name: 'paperclip', size: 14 }), h('span', { className: 'mt-truncate', title: name }, name),
          task && (task.error
            ? h(React.Fragment, null,
              h('span', { className: 'mt-error', role: 'alert', title: errorMessage(task.error) }, t('uploadFailed')),
              h(Button, { className: 'mt-outline', label: t('retryUpload', { name }),
                onClick: () => { void drafts.retryUpload(roomId, task.id); inputRef.current?.focus({ preventScroll: true }) } }, t('retry')))
            : h('span', { className: 'mt-subtle', role: 'status' }, t(task.controller ? 'uploading' : 'uploadQueued'))),
          h(Button, { icon: 'close', iconOnly: true, label: t('removeFile', { name }), onClick: () => {
            remove()
            inputRef.current?.focus({ preventScroll: true })
          } }))))
    }

    function Composer({ t, room, media, names, drafts, inputRef, jump, open, dragOver }) {
      const { roomId, members } = room
      const { draft, uploads, pending, sending, error, fileError, waitWarning } = useSyncExternalStore(drafts.subscribe, () => drafts.get(roomId))
      const [caret, setCaret] = useState(null)
      const [dismissed, setDismissed] = useState(null)
      const [active, setActive] = useState(0)
      const composition = useRef(false)
      const compositionEnded = useRef(-Infinity)
      const caretRestore = useRef(null)
      const listbox = useRef(null)
      const fileInput = useRef(null)
      const listId = useId()
      const hintId = useId()
      const range = caret === null ? null : mentionAt(draft.text, caret)
      const rangeKey = range ? [range.start, range.end, range.query].join(':') : null
      const menu = !!range && dismissed !== rangeKey
      const others = otherMembers(members)
      const options = menu ? [
        ...(others.length && folded(t('allMention')).slice(1).includes(folded(range.query)) ? [{ id: null }] : []),
        ...others.filter(member => memberMatches(member, range.query)),
      ] : EMPTY
      const index = Math.min(active, Math.max(options.length - 1, 0))
      const targets = targetsFor(members, draft.mentions, draft.all)
      const waitingFor = targets.find(member => member.id === draft.wait?.targetId)
      const sendDisabled = sending || !!pending || uploads.length > 0 || !hasDraftContent(draft)
      const change = update => drafts.edit(roomId, update)
      const update = fn => change(previous => {
        const next = fn(previous)
        if (next.wait && !targetsFor(members, next.mentions, next.all).some(row => row.id === next.wait.targetId)) next.wait = null
        return next
      })
      const edit = patch => update(previous => ({ ...previous, ...patch }))
      useLayoutEffect(() => {
        if (caretRestore.current === null || !inputRef.current) return
        inputRef.current.focus({ preventScroll: true })
        inputRef.current.setSelectionRange(caretRestore.current, caretRestore.current)
        caretRestore.current = null
      }, [draft.text])
      useEffect(() => {
        if (menu) listbox.current?.children[index]?.scrollIntoView({ block: 'nearest' })
      }, [menu, rangeKey, index])
      useEffect(() => {
        if (draft.wait && !waitingFor) edit({ wait: null })
      }, [draft.wait, waitingFor])
      function readCaret(node) {
        if (composition.current || node.selectionStart !== node.selectionEnd) setCaret(null)
        else setCaret(node.selectionStart)
      }
      function insertAt() {
        if (menu) {
          setDismissed(rangeKey)
          inputRef.current?.focus({ preventScroll: true })
          return
        }
        const input = inputRef.current
        const start = input?.selectionStart ?? draft.text.length
        const end = input?.selectionEnd ?? start
        const before = draft.text.slice(0, start)
        const insert = /[a-z0-9._%+@＠-]$/iu.test(before) ? ' @' : '@'
        caretRestore.current = start + insert.length
        edit({ text: before + insert + draft.text.slice(end) })
        setCaret(caretRestore.current)
        setActive(0)
        setDismissed(null)
      }
      function choose(option) {
        if (!range || !option) return
        caretRestore.current = range.start
        const text = draft.text.slice(0, range.start) + draft.text.slice(range.end)
        update(previous => ({ ...selectMention(previous, option.id), text }))
        setCaret(null)
      }
      function submit() {
        if (sendDisabled || composition.current) return
        setCaret(null)
        void drafts.submit(roomId)
      }
      function onKeyDown(event) {
        const isComposing = composition.current || performance.now() - compositionEnded.current < 35
        const action = composerKey(event.nativeEvent, isComposing, menu, options.length > 0)
        if (!action) return
        event.preventDefault()
        event.stopPropagation()
        // 'hold' consumes Enter without changing the draft or closing the empty picker.
        if (action === 'dismiss') setDismissed(rangeKey)
        if (action === 'choose') choose(options[index])
        if (action === 'send') submit()
        if (action === 'ArrowUp') setActive((index + options.length - 1) % options.length)
        if (action === 'ArrowDown') setActive((index + 1) % options.length)
      }
      return h('form', {
        className: 'mt-composer', 'data-drop': dragOver || undefined,
        onSubmit: event => { event.preventDefault(); submit() },
        onPaste(event) {
          const files = filesFromTransfer(event.clipboardData)
          if (!files.length) return
          event.stopPropagation()
          if (!event.clipboardData.getData('text/plain')) event.preventDefault()
          drafts.addFiles(roomId, files)
        },
      },
       dragOver && h('div', { className: 'mt-drop-hint', role: 'status' }, t('dropFiles')),
      menu && h('div', { className: 'mt-picker' },
        h('h3', null, t('selectMention')),
        h('div', { className: 'mt-options', role: 'listbox', id: listId, ref: listbox, 'aria-label': t('selectMention') },
          options.map((member, i) => h('button', {
            key: member.id ?? 'everyone', id: listId + '-' + i, type: 'button', className: 'mt-option',
            role: 'option', 'aria-selected': i === index, tabIndex: -1,
            onPointerDown: event => event.preventDefault(), onClick: () => choose(member),
          }, member.id === null
            ? h(Icon, { name: 'group' })
             : h(Avatar, { nick: member.nick, avatar: member.avatar, media, roomId }),
          h('span', { className: 'mt-option-label' },
            h('strong', null, member.id === null ? t('allMention') : '@' + member.nick + ' · ' + numberLabel(member.number)),
            h('span', { className: 'mt-subtle mt-truncate' },
              member.id === null ? t('allCount', { count: others.length }) : member.title))))),
        !options.length && h('p', { role: 'status' }, t('noMentions'))),
       (pending || error) && h('div', { className: sending ? 'mt-draft-notice' : 'mt-draft-notice mt-error',
         role: sending ? 'status' : 'alert' },
        h('span', null, t(sending ? 'sending' : pending ? 'sendFailed' : 'sendRejected'),
          errorMessage(error) && ' · ' + errorMessage(error)),
        pending && !sending && h(Button, { className: 'mt-outline', onClick: () => { void drafts.submit(roomId, true) } }, t('retrySend')),
        pending && !sending && h(Button, { onClick: () => open({ type: 'abandon' }) }, t('abandonSend'))),
      draft.quote && h('div', { className: 'mt-compose-quote' },
        h(Quote, { t, quote: draft.quote, jump, composer: true }),
        h(Button, { icon: 'close', iconOnly: true, label: t('removeQuote'), onClick: () => {
           update(previous => withQuote(previous, null))
          inputRef.current?.focus({ preventScroll: true })
        } })),
      (draft.all || draft.mentions.length > 0 || waitingFor) && h('div', { className: 'mt-chips' },
        draft.all && h('button', {
          className: 'mt-chip', type: 'button', 'aria-label': t('removeMention', { name: t('allMention') }),
           onClick: () => { update(previous => removeMention(previous, null)); inputRef.current?.focus({ preventScroll: true }) },
        }, t('allMention'), ' · ', t('allCount', { count: others.length }), h(Icon, { name: 'close', size: 12 })),
        draft.mentions.map(id => {
          const nick = names.get(id)?.nick || t('gone')
          return h('button', {
            key: id, className: 'mt-chip', type: 'button', 'aria-label': t('removeMention', { name: nick }),
             onClick: () => { update(previous => removeMention(previous, id)); inputRef.current?.focus({ preventScroll: true }) },
          }, '@' + nick, h(Icon, { name: 'close', size: 12 }))
        }),
        waitingFor && h('button', {
          className: 'mt-chip', type: 'button', 'aria-label': t('removeWait'), onClick: () => edit({ wait: null }),
        }, t('waitChip', { name: waitingFor.nick, count: draft.wait.minutes }), h(Icon, { name: 'close', size: 12 }))),
       waitWarning && h('div', { className: 'mt-draft-notice', role: 'status' }, t(waitWarning)),
       fileError && h('div', { className: 'mt-draft-notice mt-error', role: 'alert' }, t(fileError)),
       h(DraftAttachments, { t, roomId, drafts, draft, uploads, inputRef }),
       h('span', { id: hintId, className: 'mt-visually-hidden' }, t('composerHint')),
      h('div', { className: 'mt-compose-row' },
         h(Button, { icon: 'at', iconOnly: true, label: t('selectMention'), 'aria-expanded': menu, onClick: insertAt,
           disabled: !others.length, onPointerDown: event => event.preventDefault() }),
         h('input', { ref: fileInput, type: 'file', multiple: true, hidden: true, 'aria-label': t('addFiles'),
           onChange(event) {
             drafts.addFiles(roomId, Array.from(event.currentTarget.files))
             event.currentTarget.value = ''
             inputRef.current?.focus({ preventScroll: true })
           } }),
         h(Button, { icon: 'paperclip', iconOnly: true, label: t('addFiles'), onClick: () => fileInput.current?.click() }),
        h('textarea', {
          ref: inputRef, rows: 1, value: draft.text, placeholder: t('placeholder'), 'aria-label': t('placeholder'),
          'aria-describedby': hintId, 'aria-autocomplete': 'list', 'aria-controls': menu ? listId : undefined,
          'aria-activedescendant': menu && options.length ? listId + '-' + index : undefined,
          onCompositionStart() { composition.current = true; setCaret(null) },
          onCompositionEnd(event) {
            composition.current = false
            compositionEnded.current = performance.now()
            readCaret(event.currentTarget)
          },
          onChange(event) {
            edit({ text: event.currentTarget.value })
            setActive(0)
            setDismissed(null)
            readCaret(event.currentTarget)
          },
          onSelect: event => readCaret(event.currentTarget),
          onBlur: () => setCaret(null),
          onKeyDown,
        }),
        h(Button, {
          icon: 'clock', iconOnly: true, label: t('stageWait'), disabled: !targets.length || !!pending,
          onClick: () => open({ type: 'stageWait' }),
        }),
        h(Button, { type: 'submit', className: 'mt-primary', disabled: sendDisabled,
          label: t(waitingFor ? 'sendWait' : 'send') },
        t('send'), waitingFor && h('span', { className: 'mt-send-label-long' }, t('sendWait').replace(t('send'), '').trim()))))
    }

    function AttachmentImage({ t, dto, media, roomId, open }) {
      const [attempt, retry] = useState(0)
      const [badAttempt, fail] = useState(-1)
      const { src, failed } = useImage(media, roomId, dto, attempt)
      const broken = failed || badAttempt === attempt
      return h('button', { type: 'button', className: 'mt-image-button',
        'aria-label': broken ? t('imageFailed') : t('openImage', { name: dto.name }),
        'aria-busy': !broken && !src || undefined, disabled: !src && !broken,
        onClick: () => { if (broken) retry(attempt + 1); else if (src) open({ type: 'image', dto, src }) },
      }, broken ? t('imageFailed') : src ? h('img', {
        key: attempt, src, alt: dto.name, loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer',
        draggable: false, onError: () => fail(attempt),
      }) : t('imageLoading'))
    }

    function DownloadButton({ t, media, roomId, dto }) {
      const [state, download] = useAction(() => media.download(roomId, dto))
      return h('div', { className: 'mt-file-actions' },
        h(Button, { icon: 'down', className: 'mt-file-button mt-outline', disabled: state.busy,
          label: t('downloadFile', { name: dto.name }), onClick: () => { void download() } },
        h('span', { className: 'mt-truncate' }, dto.name)),
        state.error && h(Failure, { t, label: t('downloadFailed'), error: state.error }))
    }

    function MessageAttachments({ t, media, roomId, attachments, open }) {
      const files = attachmentList(attachments)
      return files.length > 0 && h('ul', { className: 'mt-message-files', 'aria-label': t('attachments') }, files.map(dto =>
        h('li', { key: dto.id, className: 'mt-message-file' },
          previewable(dto) && h(AttachmentImage, { t, media, roomId, dto, open }),
          h(DownloadButton, { t, media, roomId, dto }))))
    }

    function ImagePreview({ t, media, roomId, dto, src, close }) {
      if (ImageLightbox) return h(ImageLightbox, { src, alt: dto.name, onClose: close,
        labels: { dialog: t('originalImage'), close: t('close') } })
      return h(Dialog, { t, title: t('originalImage'), className: 'mt-image-dialog', close },
        h('img', { src, alt: dto.name, referrerPolicy: 'no-referrer', draggable: false }),
        h(DownloadButton, { t, media, roomId, dto }))
    }

    function linkedBodyText(text) {
      return textWithLinks(typeof text === 'string' ? text : '').map((part, i) => typeof part === 'string' ? part
        : h('a', { key: i, href: part.href, target: '_blank', rel: 'noopener noreferrer' }, part.text))
    }

    function SystemRow({ t, row, byId, names, highlight, jump }) {
      const { memberId, memberNick, turn, batchId, triggerIds } = row.system || {}
      const name = memberNick || names.get(memberId)?.nick
      const triggers = stringIds(triggerIds)
      return h('article', { className: 'mt-system', 'aria-label': t('system'), tabIndex: -1,
        'data-mt-id': row.id, 'data-mt-seq': row.seq, 'data-mt-batch': batchId, 'data-highlight': highlight === row.id },
      h('header', { className: 'mt-meta' },
        h('strong', null, t('system')), h('time', { title: timeLabel(row.createdAt, true) }, timeLabel(row.createdAt))),
      name && h('div', { className: 'mt-system-title' }, t('systemFailure', { name }),
        (typeof turn === 'number' || typeof turn === 'string') && h('span', { className: 'mt-subtle' }, t('systemTurn', { turn }))),
      h('div', { className: 'mt-body', dir: 'auto' }, linkedBodyText(row.text)),
      triggers.length > 0 && h('div', { className: 'mt-system-triggers' }, triggers.map((id, index) =>
        h(Button, { key: id, className: 'mt-outline', onClick: () => jump(byId.get(id) || { id }) }, t('systemTrigger', { index: index + 1 })))))
    }

    function MessageRow({ t, row, byId, names, reminders, highlight, actions, media, roomId, selfId, approvals }) {
      const own = selfId ? row.authorId === selfId : row.number === 1
      const quote = row.quote || (row.replyTo && byId.get(row.replyTo))
      const canMention = !own && names.has(row.authorId)
      const author = names.get(row.authorId)
      const reply = replyTarget(row, selfId, names) ? 'replyMention' : 'quote'
      return h('article', {
        className: 'mt-message', 'data-own': own, 'data-mt-id': row.id, 'data-mt-seq': row.seq,
        'data-highlight': highlight === row.id, tabIndex: -1,
      },
      h(Avatar, { nick: author?.nick || row.nick, avatar: author?.avatar, media, roomId }),
      h('div', { className: 'mt-message-content' },
        h('div', { className: 'mt-meta' },
          h('strong', { title: row.nick }, row.nick),
          h('time', { title: timeLabel(row.createdAt, true) }, timeLabel(row.createdAt))),
        h('div', { className: 'mt-bubble' },
          quote && h(Quote, { t, quote, jump: actions.jump }),
          h('div', { className: 'mt-body', dir: 'auto' },
            row.all
              ? h('span', { className: 'mt-body-mention' }, t('allMention'), ' ')
              : row.mentions?.map(id => h('span', { className: 'mt-body-mention', key: id }, '@' + (names.get(id)?.nick || t('gone')), ' ')),
             linkedBodyText(row.text),
             h(MessageAttachments, { t, media, roomId, attachments: row.attachments, open: actions.open }))),
        approvals && h(ApprovalCards, { t, ...approvals }),
        h('div', { className: 'mt-bubble-actions' },
          reminders.map(reminder => h('button', {
            key: reminder.id, type: 'button', className: 'mt-chip',
            onClick: () => actions.open({ type: 'reminders', reminderId: reminder.id }),
          }, reminderName(reminder, names, t))),
          h('button', {
            type: 'button', className: row.eyes || row.reacted ? 'mt-chip' : 'mt-button mt-quick',
            title: t(row.reacted ? 'uneyes' : 'eyes'), 'aria-label': t(row.reacted ? 'uneyes' : 'eyes'),
            'aria-pressed': !!row.reacted, onClick: () => actions.react(row),
          }, '👀', integer(row.eyes) > 0 && ' ' + row.eyes),
           h(Button, { className: 'mt-quick', onClick: () => actions.reply(row) }, t(reply)),
          canMention && h(Button, { className: 'mt-quick', onClick: () => actions.mention(row.authorId) }, t('mentionAuthor')),
          h(Button, { icon: 'more', className: 'mt-quick', label: t('messageActions'),
            onClick: () => actions.open({ type: 'message', messageId: row.id }) },
          h('span', { className: 'mt-visually-hidden' }, t('messageActions'))))))
    }

    function MessageMenu({ t, row, room, names, actions, close, selfId }) {
      const waits = row.number === 1 && targetsFor(room.members, row.mentions).length > 0
      return h(Dialog, { t, title: t('messageActions'), close },
        h('div', { className: 'mt-inline-controls' },
           h(Button, { icon: 'reply', className: 'mt-outline', onClick: () => { close(); actions.reply(row) } },
             t(replyTarget(row, selfId, names) ? 'replyMention' : 'quote')),
          row.number !== 1 && names.has(row.authorId) && h(Button, {
            icon: 'at', className: 'mt-outline', onClick: () => { close(); actions.mention(row.authorId) },
          }, t('mentionAuthor')),
          waits && h(Button, { icon: 'clock', className: 'mt-outline', onClick: () => actions.open({ type: 'wait', messageId: row.id }) }, t('waitReply')),
          h(Button, { icon: 'clock', className: 'mt-outline', onClick: () => actions.open({ type: 'alarm', messageId: row.id }) }, t('addAlarm'))))
    }

    function useHistory(store, snapshot, root, isActive, setNotice, t) {
      const scroll = useRef(null)
      const follow = useRef(true)
      const anchor = useRef(null)
      const readTimer = useRef()
      const seekToken = useRef(0)
      const [jumpTarget, setJumpTarget] = useState(null)
      const [highlight, setHighlight] = useState(null)
      const [newCount, setNewCount] = useState(0)
      const followSeq = useRef(0)
      const room = snapshot.room
      const messages = snapshot.messages

      function rows(node) {
        return node.querySelectorAll('[data-mt-seq]')
      }

      function capture(node) {
        const { top } = node.getBoundingClientRect()
        const row = Array.from(rows(node)).find(item => item.getBoundingClientRect().bottom > top)
        anchor.current = row ? { id: row.dataset.mtId, offset: row.getBoundingClientRect().top - top } : null
      }

      const checkSeen = useCallback(() => {
        clearTimeout(readTimer.current)
        readTimer.current = setTimeout(() => {
          const node = scroll.current
          if (!node || !isActive() || node.ownerDocument.visibilityState !== 'visible' ||
               !node.ownerDocument.hasFocus() || root.current?.querySelector('dialog[open], [data-previewing="true"]')) return
          const viewport = node.getBoundingClientRect()
          const visible = []
          for (const row of rows(node)) {
            const rect = row.getBoundingClientRect()
            if (rect.top >= viewport.bottom) break
            const body = row.querySelector('.mt-body')
            if (body && isRowVisible(body.getBoundingClientRect(), viewport)) visible.push(Number(row.dataset.mtSeq))
          }
          void store.observeRows(visible)
        }, 95)
      }, [store, root, isActive])

      function trackTail() {
        followSeq.current = messages.at(-1)?.seq || 0
        setNewCount(0)
      }

      function toEnd() {
        const node = scroll.current
        if (!node) return
        follow.current = true
        node.scrollTop = node.scrollHeight
        trackTail()
        capture(node)
        checkSeen()
      }

      useLayoutEffect(() => {
        const node = scroll.current
        if (!node) return
        const nodes = rows(node)
        const found = jumpTarget && Array.from(nodes).find(item => item.dataset.mtId === jumpTarget)
        if (found) {
          follow.current = false
          const top = found.getBoundingClientRect().top - node.getBoundingClientRect().top
          node.scrollTop += top - Math.min(node.clientHeight / 4, 90)
          found.focus({ preventScroll: true })
          setJumpTarget(null)
          setHighlight(jumpTarget)
        } else if (follow.current) {
          node.scrollTop = node.scrollHeight
          trackTail()
        } else if (anchor.current) {
          const previous = Array.from(nodes).find(item => item.dataset.mtId === anchor.current.id)
          if (previous) node.scrollTop += previous.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.current.offset
          setNewCount(messages.filter(row => row.seq > followSeq.current).length)
        }
        capture(node)
        checkSeen()
      }, [messages, jumpTarget, snapshot.hasOlder, snapshot.loadingOlder, room.reminders, checkSeen])

      useEffect(() => { checkSeen() }, [snapshot, checkSeen])

      useEffect(() => {
        if (!highlight) return undefined
        const timer = setTimeout(() => setHighlight(null), 2200)
        return () => clearTimeout(timer)
      }, [highlight])

      useEffect(() => {
        const node = scroll.current
        if (!node) return undefined
        const doc = node.ownerDocument
        const view = doc.defaultView
        const resize = new ResizeObserver(() => {
          if (follow.current) node.scrollTop = node.scrollHeight
          else if (anchor.current) {
            const previous = Array.from(rows(node)).find(item => item.dataset.mtId === anchor.current.id)
            if (previous) node.scrollTop += previous.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.current.offset
          }
          capture(node)
          checkSeen()
        })
        resize.observe(node)
        resize.observe(node.firstElementChild)
        doc.addEventListener('visibilitychange', checkSeen)
        view?.addEventListener('focus', checkSeen)
        return () => {
          resize.disconnect()
          seekToken.current++
          doc.removeEventListener('visibilitychange', checkSeen)
          view?.removeEventListener('focus', checkSeen)
          clearTimeout(readTimer.current)
        }
      }, [checkSeen])

      async function jump(quote) {
        if (!quote?.id) return
        const token = ++seekToken.current
        const existing = () => store.getSnapshot().messages.some(row => row.id === quote.id)
        if (!existing()) setNotice({ text: t('findingQuote') })
        while (token === seekToken.current && !existing()) {
          const state = store.getSnapshot()
          if (!state.hasOlder || (quote.seq && quote.seq >= state.messages[0]?.seq) || !await store.more()) break
        }
        if (token !== seekToken.current) return
        if (existing()) {
          setNotice(null)
          setJumpTarget(quote.id)
        } else setNotice({ text: t('missingQuote'), error: store.getSnapshot().olderError, failed: true })
      }

      return {
        scroll, jump, highlight, newCount, toEnd, checkSeen,
        onScroll(event) {
          const node = event.currentTarget
          follow.current = closeToEnd(node)
          if (follow.current) trackTail()
          capture(node)
          if (!follow.current && node.scrollTop < 58 && snapshot.hasOlder && !snapshot.loadingOlder && !snapshot.olderError) void store.more()
          checkSeen()
        },
      }
    }

    function RoomView({ t, snapshot, store, drafts, media, isActive, openSession, root }) {
      const { room, messages } = snapshot
      const [notice, setNotice] = useState(null)
      const [modal, setModal] = useState(null)
      const [drawer, setDrawer] = useState(false)
      const [searching, setSearching] = useState(false)
      const [memberQuery, setMemberQuery] = useState('')
      const [dragOver, setDragOver] = useState(false)
      const dragDepth = useRef(0)
      const reminderKey = REMINDER_KEY + room.roomId
      const [viewedReminders, setViewedReminders] = useState(() => {
        try {
          const ids = JSON.parse(readStorage()?.getItem(reminderKey) || '[]')
          return new Set(Array.isArray(ids) ? ids : [])
        } catch {
          return new Set()
        }
      })
      const inputRef = useRef(null)
      const membersToggle = useRef(null)
      const byId = useMemo(() => new Map(messages.map(row => [row.id, row])), [messages])
      const names = useMemo(() => new Map(room.members.map(member => [member.id, member])), [room.members])
      const selfId = room.members.find(member => member.number === 1)?.id
      const reminders = useMemo(() => {
        const groups = new Map()
        for (const row of room.reminders) {
          if (!row.messageId || !['pending', 'fired', 'uncertain'].includes(row.status)) continue
          const rows = groups.get(row.messageId) || []
          rows.push(row)
          groups.set(row.messageId, rows)
        }
        return groups
      }, [room.reminders])
      const executions = useMemo(() => executionRows(room.executionRequests), [room.executionRequests])
      const pendingExecutions = useMemo(() => executions.filter(row => row.status === 'pending'), [executions])
      const executionsByMessage = useMemo(() => {
        const groups = new Map()
        for (const row of executions) {
          const rows = groups.get(row.messageId) || []
          rows.push(row)
          groups.set(row.messageId, rows)
        }
        return groups
      }, [executions])
      const hasApprovals = typeof room.executionAuto === 'boolean' || Array.isArray(room.executionRequests)
      const history = useHistory(store, snapshot, root, isActive, setNotice, t)
      const close = useCallback(() => setModal(current => current === modal ? null : current), [modal])
      const reportError = useCallback(error => setNotice({ text: t('requestFailed'), error, failed: true }), [t])
      const selectedMember = modal?.memberId ? names.get(modal.memberId) : undefined
      const selectedMessage = modal?.messageId ? byId.get(modal.messageId) : undefined
      const totalPending = room.members.reduce((total, member) => total + integer(member.pending), 0)
      const { enabled: budgetEnabled, limit: budgetLimit, exhausted: wakeFundsEmpty } = wakeBudget(room)
      const due = useMemo(() => room.reminders.filter(reminder =>
        reminder.status === 'fired' && !viewedReminders.has(reminder.id)), [room.reminders, viewedReminders])
      const [pauseState, pause] = useAction(() => store.mutate('admin', { action: 'pause', paused: true }))
      const [budgetState, updateBudget] = useAction(settings => store.mutate('admin', { action: 'budget', ...settings }))
      const [executionState, updateExecution] = useAction(payload => store.mutate('admin', payload))
      const executionDisabled = executionState.busy || !!snapshot.syncError
      const decideExecution = (executionId, decision) => updateExecution({ action: 'execution-decision', executionId, decision })
      useEffect(() => {
        if (!budgetEnabled && modal?.type === 'release') close()
      }, [budgetEnabled, modal, close])
      useEffect(() => {
        if (modal?.type !== 'reminders' || !due.length) return
        const next = new Set([...viewedReminders, ...due.map(row => row.id)])
        setViewedReminders(next)
        try { readStorage()?.setItem(reminderKey, JSON.stringify([...next])) } catch { /* The open room still remembers. */ }
      }, [modal, due, viewedReminders, reminderKey])
      useEffect(() => {
        if (!modal && !drawer) history.checkSeen()
      }, [modal, drawer, history.checkSeen])
      useEffect(() => {
        const node = membersToggle.current
        if (!node) return undefined
        const resize = new ResizeObserver(() => {
          if (!node.getClientRects().length) setDrawer(false)
        })
        resize.observe(root.current)
        return () => resize.disconnect()
      }, [root])

      function focusComposer() {
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
      }

      function toggleSearch() {
        if (searching) setMemberQuery('')
        setSearching(!searching)
      }

      function navigate(id) {
        try { openSession(id) } catch (error) { reportError(error) }
      }

      const actions = {
        jump: history.jump,
        open: setModal,
        reply(row) {
          drafts.edit(room.roomId, draft => withQuote(draft, row, replyTarget(row, selfId, names)))
          focusComposer()
        },
        mention(id) {
          drafts.edit(room.roomId, draft => selectMention(draft, id))
          focusComposer()
        },
        react(row) {
          void store.react(row).catch(reportError)
        },
      }
      const controls = [
        h(Button, { key: 'search', icon: 'search', iconOnly: true, label: t('searchMembers'),
          'aria-expanded': searching, onClick: toggleSearch }),
      ]
      const memberListProps = {
        t, room, store, media, open: setModal, navigate, reportError, query: memberQuery, setQuery: setMemberQuery, searching,
      }

      function renderModal() {
        const shared = { t, store, close }
        switch (modal?.type) {
          case 'approvals':
            return h(ApprovalsDialog, { ...shared, enabled: room.executionAuto, pending: pendingExecutions,
              disabled: executionDisabled, error: executionState.error, syncError: snapshot.syncError, decide: decideExecution,
              policy: enabled => updateExecution({ action: 'execution-policy', enabled }),
              jump: quote => { close(); void history.jump(quote) },
            })
          case 'bind':
            return selectedMember && h(SessionPicker, { ...shared, members: room.members, member: selectedMember })
          case 'add-member':
            return h(AddMemberDialog, { ...shared, members: room.members })
          case 'external-access':
            return selectedMember?.bindingType === 'external-mcp' &&
              h(ExternalMemberDialog, { ...shared, key: selectedMember.id, member: selectedMember, syncError: snapshot.syncError })
          case 'rename':
            return selectedMember && h(RenameDialog, { ...shared, member: selectedMember })
          case 'avatar':
            return selectedMember && h(AvatarDialog, { ...shared, member: selectedMember, media, roomId: room.roomId })
          case 'clearAvatar':
            return selectedMember && h(ConfirmDialog, { ...shared, title: t('clearAvatar'),
              description: t('clearAvatarHelp', { name: selectedMember.nick }),
              controls: [{ label: t('clearAvatar'), primary: true }],
              perform: () => store.mutate('admin', { action: 'avatar', memberId: selectedMember.id, attachmentId: null }),
            })
          case 'image':
            return h(ImagePreview, { t, media, roomId: room.roomId, dto: modal.dto, src: modal.src, close })
          case 'resume':
          case 'release': {
            const resume = modal.type === 'resume'
            if (!resume && !budgetEnabled) return null
            const label = t(resume ? 'resume' : 'release')
            return h(ConfirmDialog, { ...shared, title: label,
              description: t(resume ? 'resumeHelp' : 'releaseHelp', { count: totalPending }),
              controls: [{ label, primary: true }],
              perform: () => store.mutate('admin', resume ? { action: 'pause', paused: false } : { action: 'release' }),
            })
          }
          case 'uncertain':
            return selectedMember && h(ConfirmDialog, { ...shared,
              title: t('reviewPending'),
              description: t('uncertainHelp', { count: selectedMember.uncertain }),
              controls: [{ label: t('drop'), value: 'drop' }, { label: t('requeue'), value: 'retry', primary: true }],
              perform: decision => store.mutate('admin', { action: 'confirm', memberId: selectedMember.id, decision }),
            })
          case 'message':
            return selectedMessage && selectedMessage.kind !== 'system' &&
              h(MessageMenu, { t, row: selectedMessage, room, names, actions, close, selfId })
          case 'wait':
            return selectedMessage && h(SetReminder, { ...shared, kind: 'wait', messageId: selectedMessage.id,
              targets: targetsFor(room.members, selectedMessage.mentions) })
          case 'alarm':
            return h(SetReminder, { ...shared, kind: 'alarm', targets: EMPTY, messageId: selectedMessage?.id })
          case 'stageWait': {
            const { draft } = drafts.get(room.roomId)
            return h(SetReminder, { ...shared, kind: 'wait', initial: draft.wait,
              targets: targetsFor(room.members, draft.mentions, draft.all),
              stage: wait => { drafts.edit(room.roomId, current => ({ ...current, wait })); focusComposer() },
            })
          }
          case 'reminders':
            return h(Reminders, { ...shared, room, names, selected: modal.reminderId, open: setModal })
          case 'abandon':
            return h(ConfirmDialog, { ...shared, title: t('abandonSend'), description: t('abandonHelp'),
              controls: [{ label: t('abandonSend'), primary: true }],
              perform: () => drafts.abandon(room.roomId),
            })
          default: return null
        }
      }

      return h('div', { className: 'mt-shell', 'data-previewing': modal?.type === 'image' || undefined },
        h('section', { className: 'mt-chat',
          onDragEnter(event) {
            if (!fileDrag(event.dataTransfer)) return
            event.preventDefault()
            event.stopPropagation()
            if (++dragDepth.current === 1) setDragOver(true)
          },
          onDragOver(event) {
            if (!fileDrag(event.dataTransfer)) return
            event.preventDefault()
            event.stopPropagation()
            event.dataTransfer.dropEffect = 'copy'
          },
          onDragLeave() {
            if (dragDepth.current && --dragDepth.current === 0) setDragOver(false)
          },
          onDrop(event) {
            dragDepth.current = 0
            setDragOver(false)
            const files = filesFromTransfer(event.dataTransfer)
            if (!files.length && !fileDrag(event.dataTransfer)) return
            event.preventDefault()
            event.stopPropagation()
            drafts.addFiles(room.roomId, files)
            focusComposer()
          },
        },
          h('header', { className: 'mt-head', 'data-window-drag': true },
            h('div', { className: 'mt-head-title' },
              room.members.length > 0 && h('div', { className: 'mt-avatars' }, room.members.slice(0, 3).map(member =>
                h(Avatar, { key: member.id, nick: member.nick, avatar: member.avatar, media, roomId: room.roomId }))),
              h('div', { className: 'mt-truncate' },
                h('h1', { title: room.title }, room.title || t('panel')),
                h('p', { className: 'mt-subtle mt-truncate' }, t('memberCount', { count: room.members.length }),
                  integer(room.unread) > 0 && ' · ' + t('unread', { count: room.unread })))),
            h('div', { className: 'mt-tools mt-head-tools' },
              hasApprovals && h(Button, { icon: 'check', className: 'mt-outline', 'aria-haspopup': 'dialog',
                label: pendingExecutions.length ? t('approvalsDue', { count: pendingExecutions.length }) : t('approvals'),
                onClick: () => setModal({ type: 'approvals' }) },
              t('approvals'), pendingExecutions.length > 0 && h('span', null, pendingExecutions.length)),
              h(Button, { icon: 'clock', label: due.length ? t('remindersDue', { count: due.length }) : t('reminders'),
                iconOnly: !due.length,
                onClick: () => setModal({ type: 'reminders' }) }, due.length > 0 && h('span', null, due.length)),
              h('span', { ref: membersToggle, className: 'mt-member-toggle' },
                h(Button, { icon: 'group', label: t('members'), 'aria-expanded': drawer,
                  className: 'mt-outline', onClick: () => setDrawer(true) },
                h('span', { className: 'mt-member-word' }, t('memberButton')), room.members.length)),
              h(Button, { icon: room.paused ? 'play' : 'pause', label: t(room.paused ? 'resume' : 'pause'),
                className: 'mt-outline', disabled: pauseState.busy,
                onClick: () => { if (room.paused) setModal({ type: 'resume' }); else void pause() },
              }, h('span', { className: 'mt-pause-label' }, t(room.paused ? 'resume' : 'pause'))),
              h(BudgetControls, { t, enabled: budgetEnabled, limit: budgetLimit,
                disabled: budgetState.busy || !!snapshot.syncError, update: updateBudget }))),
          room.paused && h('div', { className: 'mt-notice', role: 'status' }, t('pausedText')),
          wakeFundsEmpty && h('div', { className: 'mt-notice', role: 'status' }, t('budget'),
            h(Button, { className: 'mt-outline', disabled: budgetState.busy || !!snapshot.syncError,
              onClick: () => setModal({ type: 'release' }) }, t('release'))),
          snapshot.syncError && h('div', { className: 'mt-notice mt-error', role: 'alert' },
            t('connectionFailed'), errorMessage(snapshot.syncError),
            h(Button, { onClick: () => { void store.reconnect() } }, t('retry'))),
          pauseState.error && h(Failure, { t, error: pauseState.error, className: 'mt-notice mt-error' }),
          budgetState.error && h(Failure, { t, label: t('budgetUpdateFailed'), error: budgetState.error, className: 'mt-notice mt-error' }),
          modal?.type !== 'approvals' && executionState.error && h(Failure, { t, label: t('executionFailed'),
            error: executionState.error, className: 'mt-notice mt-error' }),
          notice && h('div', { className: 'mt-notice' + (notice.failed ? ' mt-error' : ''), role: notice.failed ? 'alert' : 'status' },
            notice.text, errorMessage(notice.error),
            h(Button, { icon: 'close', iconOnly: true, label: t('close'), onClick: () => setNotice(null) })),
          h('div', { className: 'mt-history-frame' },
            h('div', { className: 'mt-history', ref: history.scroll, onScroll: history.onScroll, role: 'region',
              tabIndex: 0, 'aria-label': t('history') },
            h('div', { className: 'mt-history-inner' },
              snapshot.hasOlder && h('div', { className: 'mt-older' },
                h(Button, { className: 'mt-outline', disabled: snapshot.loadingOlder, onClick: () => { void store.more() } },
                  t(snapshot.loadingOlder ? 'loadingOlder' : 'older')),
                snapshot.olderError && h(Failure, { t, label: t('olderFailed'), error: snapshot.olderError })),
              !messages.length && h('div', { className: 'mt-empty' },
                h(Icon, { name: 'group', size: 34 }),
                h('strong', null, t('empty')),
                h('p', null, t(room.members.length <= 1 ? 'emptyGroup' : 'firstMessage')),
                room.members.length <= 1 && h(Button, { icon: 'add', className: 'mt-primary',
                  'aria-haspopup': 'dialog', onClick: () => setModal({ type: 'add-member' }) }, t('addMember'))),
              messages.map((row, i) => {
                const date = dayLabel(row.createdAt)
                return h(React.Fragment, { key: row.id },
                  date && date !== dayLabel(messages[i - 1]?.createdAt) && h('div', { className: 'mt-stamp' }, date),
                  row.kind === 'system'
                    ? h(SystemRow, { t, row, names, byId, highlight: history.highlight, jump: history.jump })
                    : h(MessageRow, { t, row, names, byId, reminders: reminders.get(row.id) || EMPTY,
                      approvals: executionsByMessage.has(row.id) ? { rows: executionsByMessage.get(row.id),
                        disabled: executionDisabled, decide: decideExecution } : null,
                      highlight: history.highlight, actions, media, roomId: room.roomId, selfId }))
              }))),
            history.newCount > 0 && h(Button, { icon: 'down', className: 'mt-jump mt-primary', onClick: () => {
              history.toEnd()
              history.scroll.current?.focus({ preventScroll: true })
            } }, t('newMessages', { count: history.newCount })),
            h('span', { className: 'mt-visually-hidden', role: 'status' },
              history.newCount > 0 ? t('newMessages', { count: history.newCount }) : '')),
          h(Composer, { t, room, media, names, drafts, inputRef, jump: history.jump, open: setModal, dragOver })),
        h('aside', { className: 'mt-right', 'aria-label': t('members') },
          h('header', { className: 'mt-member-head', 'data-window-drag': true },
            h('h2', null, t('members')), h('div', { className: 'mt-tools' }, controls)),
          h(MemberList, memberListProps)),
        drawer && h(Dialog, { t, title: t('members'), drawer: true, className: 'mt-drawer',
          close: () => setDrawer(false), headerActions: controls },
        h(MemberList, memberListProps)),
        renderModal())
    }

    function Main({ t, meetingStore, drafts, media, openSession, isActive }) {
      const snapshot = useSyncExternalStore(meetingStore.subscribe, meetingStore.getSnapshot)
      const root = useRef(null)
      return h('main', { ref: root, className: 'mt-root', 'data-meeting-table-panel': true },
        snapshot.room
          ? h(RoomView, { key: snapshot.room.roomId, t, snapshot, store: meetingStore, root, drafts, media, openSession, isActive })
          : h('div', { className: 'mt-empty mt-connection', role: snapshot.loading ? 'status' : undefined },
            h(Icon, { name: 'group', size: 34 }),
            h('strong', null, t('panel')),
            snapshot.loading ? h('p', null, t('loading')) : h(Failure, { t, label: t('connectionFailed'), error: snapshot.syncError }),
            !snapshot.loading && h(Button, { className: 'mt-outline', onClick: () => { void meetingStore.reconnect() } }, t('retry'))))
    }

    return { Main, SidebarIcon, Avatar, MemberCard, MemberList, MemberMenu, AddMemberDialog, ExternalMemberDialog, ExternalConfig,
      RoomView, ApprovalCards, ApprovalsDialog, MessageRow, SystemRow }
  }

  function factory(require) {
    const React = require('react')
    let lightbox
    try { lightbox = require('@deepseek-ai/dsh-client-ui-primitives')?.ImageLightbox } catch { /* Minimal shells use the local dialog. */ }
    const { Main, SidebarIcon } = components(React, typeof lightbox === 'function' ? lightbox : undefined)
    return {
      inject: INJECT,
      apply(ctx) {
        const media = createMediaClient()
        const room = createRoomStore(useGateway(ctx), media.retryAvatars)
        const drafts = createDraftStore(readStorage(), p => room.mutate('send', p), newRequestId, media.upload)
        const isActive = () => ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'meeting-table: locale')
        ctx.effect(() => {
          if (typeof document === 'undefined') return
          const style = document.createElement('style')
          style.dataset.meetingTable = ''
          style.textContent = CSS
          document.head.append(style)
          return () => style.remove()
        }, 'meeting-table: styles')
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL, locale: NS,
          inject: () => ({ meetingStore: room, drafts, media, isActive,
            openSession: id => ctx.uiWorkspace.openSession(id) }),
        }, Main))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL, order: 12, locale: NS,
          label: () => t('panel'), inject: () => ({ store: room }),
        }, SidebarIcon))
        ctx.effect(() => {
          const select = () => room.setActive(isActive())
          const remove = ctx.layout.panelInfo.subscribe(select)
          select()
          room.start()
          return () => { remove(); room.dispose(); drafts.dispose(); media.dispose() }
        }, 'meeting-table: room')
        ctx.on('connection/reset', () => { void room.reconnect() })
      },
    }
  }

  if (typeof window !== 'undefined') window.__ModuleLoader__.load({ id: PACKAGE, factory })
  if (typeof module !== 'undefined' && module.exports) module.exports = {
    factory, components, useGateway, createRoomStore, createDraftStore, mergeMessages, reminderView, wakeBudget, parseBudgetLimit,
    memberMatches, sessionOptions, mentionAt, composerKey, isRowVisible, createMediaClient,
    replyTarget, withQuote, selectMention, removeMention, encodeDraft, textWithLinks, menuPlacement, visibleMenuAnchor, filesFromTransfer,
  }
})()
