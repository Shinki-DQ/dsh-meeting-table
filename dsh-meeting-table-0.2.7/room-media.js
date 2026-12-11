import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { crc32, createInflate } from 'node:zlib'

const ROOM = 'main'
const HUMAN = 'human'
const MiB = 1024 * 1024
const FILE_BYTES = 12 * MiB
const AVATAR_BYTES = 2 * MiB
const MESSAGE_BYTES = 24 * MiB
export const MESSAGE_FILES = 8
const STAGED_BYTES = 64 * MiB
const STAGED_FILES = 32
const STAGED_MS = 24 * 60 * 60 * 1000
const ROOM_BYTES = 512 * MiB
const ROOM_FILES = 4096
const UPLOAD_SLOTS = 2
const UPLOAD_MS = 60_000
const NAME_BYTES = 180
const BINARY = 'application/octet-stream'
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const UPLOAD_PATH = '/api/meeting-table/media-upload'
const MEDIA_PATH = '/api/meeting-table/media'
export const ROOM_MEDIA_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

export function roomAttachmentDownloadPath(id) {
  return `${MEDIA_PATH}?${new URLSearchParams({ room: ROOM, id, download: '1' })}`
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS room_media (
    id TEXT PRIMARY KEY,
    roomId TEXT NOT NULL REFERENCES rooms(id),
    ownerId TEXT NOT NULL REFERENCES members(id),
    purpose TEXT NOT NULL CHECK (purpose IN ('attachment', 'avatar')),
    name TEXT NOT NULL CHECK (length(CAST(name AS BLOB)) BETWEEN 1 AND ${NAME_BYTES}),
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 0 AND ${FILE_BYTES}),
    expiresAt INTEGER NOT NULL,
    bytes BLOB NOT NULL CHECK (length(bytes) = size),
    CHECK ((kind = 'file' AND mime = '${BINARY}') OR
      (kind = 'image' AND size > 0 AND mime IN (${IMAGE_MIMES.map(mime => "'" + mime + "'").join(', ')}))),
    CHECK (purpose <> 'avatar' OR (ownerId = '${HUMAN}' AND kind = 'image' AND size <= ${AVATAR_BYTES}))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS room_media_expiry ON room_media(roomId, expiresAt, ownerId, size);

  CREATE TABLE IF NOT EXISTS room_message_media (
    messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    mediaId TEXT NOT NULL REFERENCES room_media(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (messageId, position),
    UNIQUE (messageId, mediaId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS room_message_media_id ON room_message_media(mediaId);

  CREATE TABLE IF NOT EXISTS room_member_avatars (
    memberId TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
    mediaId TEXT NOT NULL UNIQUE REFERENCES room_media(id)
  ) STRICT;
`

const META = 'a.id, a.name, a.mime, a.size, a.kind'
const PUBLISHED = `EXISTS (
  SELECT 1 FROM room_message_media l JOIN messages m ON m.id = l.messageId
  WHERE l.mediaId = a.id AND m.roomId = a.roomId
)`
const ACTIVE_AVATAR = `EXISTS (
  SELECT 1 FROM room_member_avatars v JOIN members m ON m.id = v.memberId
  WHERE v.mediaId = a.id AND m.roomId = a.roomId
)`
const STAGED = `NOT ${PUBLISHED} AND NOT ${ACTIVE_AVATAR}`

const SAFE_HEADERS = {
  'cache-control': 'private, no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function paramsFor(request, keys) {
  const url = new URL(request.url)
  if (url.search.length > 2048) throw new RequestError(400, 'Media query is too long.')
  const params = new Map()
  for (const [key, value] of url.searchParams) {
    if (!keys.includes(key) || params.has(key)) throw new RequestError(400, 'Invalid media query.')
    params.set(key, value)
  }
  if (params.get('room') !== ROOM) throw new RequestError(404, 'Room not found.')
  return params
}

function safeName(input) {
  if (!input) throw new RequestError(400, 'A file name is required.')
  let name = input.replace(/^[a-z]:/i, '').split(/[\\/]/u).at(-1).normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"|?*]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '')
  if (/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(name)) name = '_' + name
  if (!name || Buffer.byteLength(name) > NAME_BYTES) throw new RequestError(400, 'Invalid file name or file name too long.')
  return name
}

function contentDisposition(name, inline) {
  const ascii = name.replace(/[^A-Za-z0-9 ._-]/g, '_')
  const utf8 = encodeURIComponent(name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

function validMediaId(id) {
  return typeof id === 'string' && id.length === 36 && ROOM_MEDIA_ID.test(id)
}

function validRowId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128
}

function errorResponse(request, status, message, headers) {
  const init = { status, headers: { ...SAFE_HEADERS, ...headers } }
  return request.method === 'HEAD' ? new Response(null, init) : Response.json({ error: message }, init)
}

function declaredSize(request, limit) {
  const header = request.headers.get('content-length')
  if (header === null) return null
  if (!/^\d+$/.test(header)) throw new RequestError(400, 'Invalid upload length.')
  const size = Number(header)
  if (size > limit) throw new RequestError(413, 'Upload exceeds the size limit.')
  return size
}

async function uploadBytes(body, length, limit, signal) {
  signal.throwIfAborted()
  if (!body) {
    if (length) throw new RequestError(400, 'Upload length does not match its body.')
    return Buffer.alloc(0)
  }
  const reader = body.getReader()
  // Release the reader on rejection so the DSH bridge can send its response
  // before it closes an unread request.
  const release = () => reader.releaseLock()
  signal.addEventListener('abort', release, { once: true })
  try {
    const bytes = Buffer.allocUnsafe(length ?? limit)
    let used = 0
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (!(value instanceof Uint8Array)) throw new RequestError(400, 'Expected raw upload bytes.')
      if (used + value.byteLength > limit) throw new RequestError(413, 'Upload exceeds the size limit.')
      if (used + value.byteLength > bytes.length) throw new RequestError(400, 'Upload length does not match its body.')
      bytes.set(value, used)
      used += value.byteLength
    }
    if (length !== null && used !== length) throw new RequestError(400, 'Upload length does not match its body.')
    return bytes.subarray(0, used)
  } finally {
    signal.removeEventListener('abort', release)
    release()
  }
}

// Inspect the raster container and dimension limits from the bytes. A name
// or request MIME type never decides if a response can be served inline.
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

async function pngPixels(parts, passes) {
  const source = Readable.from(parts)
  const inflater = createInflate()
  source.pipe(inflater)
  let pass = 0, row = 0, remaining = 0
  try {
    for await (const chunk of inflater) {
      let offset = 0
      while (offset < chunk.length) {
        if (remaining === 0) {
          if (pass === passes.length || chunk[offset] > 4) return false
          remaining = passes[pass].rowBytes + 1
          if (++row === passes[pass].height) {
            pass++
            row = 0
          }
        }
        const take = Math.min(remaining, chunk.length - offset)
        offset += take
        remaining -= take
      }
    }
    return pass === passes.length && remaining === 0 &&
      inflater.bytesWritten === parts.reduce((total, part) => total + part.length, 0)
  } catch {
    return false
  } finally {
    source.destroy()
    inflater.destroy()
  }
}

async function isPng(data, fits) {
  if (data.length < 45 || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') return false
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20)
  const depth = data[24], color = data[25], interlace = data[28]
  if (!fits(width, height) || !PNG_DEPTHS[color]?.includes(depth) ||
      data[26] !== 0 || data[27] !== 0 || interlace > 1) return false
  const passes = (interlace ? ADAM7 : [[0, 0, 1, 1]])
    .map(([x, y, dx, dy]) => ({
      rowBytes: Math.ceil(Math.ceil((width - x) / dx) * PNG_CHANNELS[color] * depth / 8),
      height: Math.ceil((height - y) / dy),
    })).filter(pass => pass.rowBytes > 0 && pass.height > 0)

  const parts = []
  let palette = false, afterData = false, chunks = 0
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset)
    const start = offset + 8, end = start + length
    if (++chunks > 8192 || end + 4 > data.length ||
        crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false
    const type = data.toString('latin1', offset + 4, start)
    if (type === 'IHDR') {
      if (offset !== 8) return false
    } else if (type === 'PLTE') {
      if (palette || parts.length || color === 0 || color === 4 || length < 3 || length > 768 || length % 3 ||
          (color === 3 && length / 3 > 2 ** depth)) return false
      palette = true
    } else if (type === 'IDAT') {
      if (afterData || (color === 3 && !palette)) return false
      parts.push(data.subarray(start, end))
    } else if (type === 'IEND') {
      return length === 0 && end + 4 === data.length && parts.length > 0 && pngPixels(parts, passes)
    } else {
      // APNG carries separate rasters that this PNG validator does not inspect.
      if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type) || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false
      if (parts.length) afterData = true
    }
    offset = end + 4
  }
  return false
}

function isJpeg(data, fits) {
  let components = null, progressive = false, scans = 0
  const quantization = new Set()
  const huffman = [new Set(), new Set()]
  const scanned = new Set()
  for (let offset = 2; offset < data.length;) {
    if (data[offset++] !== 0xff) return false
    while (data[offset] === 0xff) offset++
    const marker = data[offset++]
    if (marker === 0xd9) return components !== null && scanned.size === components.size && offset === data.length
    if (offset + 2 > data.length) return false
    const length = data.readUInt16BE(offset)
    const start = offset + 2, end = offset + length
    if (length < 2 || end > data.length) return false
    offset = end

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (components || length < 11 || data[start] !== 8) return false
      const count = data[start + 5]
      if (count < 1 || count > 4 || length !== 8 + 3 * count ||
          !fits(data.readUInt16BE(start + 3), data.readUInt16BE(start + 1))) return false
      components = new Map()
      progressive = marker === 0xc2
      for (let i = start + 6; i < end; i += 3) {
        const sampling = data[i + 1]
        if ((sampling >> 4) < 1 || (sampling >> 4) > 4 || (sampling & 15) < 1 ||
            (sampling & 15) > 4 || data[i + 2] > 3 || components.has(data[i])) return false
        components.set(data[i], data[i + 2])
      }
    } else if (marker === 0xdb || marker === 0xc4) {
      if (length === 2) return false
      for (let i = start; i < end;) {
        const table = data[i++]
        const tableClass = table >> 4, tableId = table & 15
        if (tableClass > 1 || tableId > 3) return false
        if (marker === 0xdb) {
          quantization.add(tableId)
          i += tableClass ? 128 : 64
        } else {
          if (i + 16 > end) return false
          let symbols = 0, available = 1
          for (let depth = 0; depth < 16; depth++) {
            const codes = data[i + depth]
            available = available * 2 - codes
            if (available <= 0) return false
            symbols += codes
          }
          if (!symbols || symbols > 256) return false
          huffman[tableClass].add(tableId)
          i += 16 + symbols
        }
        if (i > end) return false
      }
    } else if (marker === 0xda) {
      const count = data[start]
      if (!components || ++scans > 128 || count < 1 || count > components.size || length !== 6 + 2 * count) return false
      const first = data[end - 3], last = data[end - 2], approximation = data[end - 1]
      const highBit = approximation >> 4, lowBit = approximation & 15
      if (progressive) {
        if (first > last || last > 63 || (first === 0 ? last !== 0 : count !== 1) ||
            lowBit > 13 || (highBit !== 0 && highBit !== lowBit + 1)) return false
      } else if (first !== 0 || last !== 63 || approximation !== 0) return false
      const scan = new Set()
      for (let i = start + 1; i < start + 1 + 2 * count; i += 2) {
        const component = data[i], dc = data[i + 1] >> 4, ac = data[i + 1] & 15
        if (!quantization.has(components.get(component)) || scan.has(component) || dc > 3 || ac > 3 ||
            ((first === 0 && highBit === 0) && !huffman[0].has(dc)) ||
            ((!progressive || first !== 0) && !huffman[1].has(ac))) return false
        scan.add(component)
        scanned.add(component)
      }
      // Stuffed FF00 bytes and restart markers are part of the scan.
      for (;;) {
        const ff = data.indexOf(0xff, offset)
        if (ff < 0) return false
        offset = ff + 1
        while (data[offset] === 0xff) offset++
        if (data[offset] === 0 || (data[offset] >= 0xd0 && data[offset] <= 0xd7)) {
          offset++
        } else {
          if (ff === end) return false
          offset = ff
          break
        }
      }
    } else if (marker === 0xdd) {
      if (length !== 4) return false
    } else if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) {
      return false
    }
  }
  return false
}

function gifBlocks(data, offset) {
  while (offset < data.length) {
    const length = data[offset++]
    if (!length) return offset
    offset += length
  }
  return -1
}

// Validate the LZW code stream and its decoded length without storing pixels.
function gifImage(data, offset, paletteSize, pixels) {
  const minimum = data[offset++]
  if (!(minimum >= 2 && minimum <= 8)) return -1
  const clear = 1 << minimum, stop = clear + 1
  const lengths = new Uint16Array(4096)
  let word = 0, bits = 0, block = 0
  let width = minimum + 1, next = stop + 1, previous = 0, written = 0, started = false
  for (;;) {
    while (bits < width) {
      if (!block) {
        block = data[offset++]
        if (!block || offset + block > data.length) return -1
      }
      word |= data[offset++] << bits
      bits += 8
      block--
    }
    const code = word & ((1 << width) - 1)
    word >>>= width
    bits -= width
    if (code === clear) {
      started = true
      width = minimum + 1
      next = stop + 1
      previous = 0
      continue
    }
    if (!started) return -1
    if (code === stop) return written === pixels ? gifBlocks(data, offset + block) : -1

    let length
    if (code < clear && code < paletteSize) length = 1
    else if (code > stop && code < next) length = lengths[code]
    else if (code === next && previous && next < lengths.length) length = previous + 1
    else return -1
    written += length
    if (written > pixels) return -1
    if (previous && next < lengths.length) {
      lengths[next++] = previous + 1
      if (width < 12 && next === 1 << width) width++
    }
    previous = length
  }
}

function isGif(data, fits, animationPixels) {
  if (data.length < 14) return false
  const width = data.readUInt16LE(6), height = data.readUInt16LE(8)
  if (!fits(width, height)) return false
  const colors = flags => flags & 0x80 ? 2 << (flags & 7) : 0
  const globalColors = colors(data[10])
  let offset = 13 + 3 * globalColors, frames = 0
  while (offset < data.length) {
    const type = data[offset++]
    if (type === 0x3b) return frames > 0 && offset === data.length
    if (type === 0x21) {
      const label = data[offset++]
      if (label === 0xf9) {
        if (data[offset] !== 4 || data[offset + 5] !== 0) return false
      } else if (label === 0xff) {
        if (data[offset] !== 11) return false
      } else if (label === 0x01) {
        if (data[offset] !== 12) return false
      } else if (label !== 0xfe) return false
      offset = gifBlocks(data, offset)
    } else if (type === 0x2c && offset + 9 < data.length) {
      const left = data.readUInt16LE(offset), top = data.readUInt16LE(offset + 2)
      const w = data.readUInt16LE(offset + 4), h = data.readUInt16LE(offset + 6)
      const localColors = colors(data[offset + 8])
      if (!w || !h || left + w > width || top + h > height || (!globalColors && !localColors) ||
          ++frames * width * height > animationPixels || frames > 256) return false
      offset = gifImage(data, offset + 9 + 3 * localColors, localColors || globalColors, w * h)
    } else {
      return false
    }
    if (offset < 0) return false
  }
  return false
}

function webpFrame(data, type, start, end) {
  if (type === 'VP8 ' && end - start > 10) {
    const tag = data.readUIntLE(start, 3)
    if ((tag & 0x1f) >= 0x18 || (tag & 0x11) !== 0x10 || (tag >> 5) === 0 ||
        (tag >> 5) > end - start - 10 || data.readUIntLE(start + 3, 3) !== 0x2a019d) return null
    return [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff]
  }
  if (type === 'VP8L' && end - start > 5 && data[start] === 0x2f) {
    const dimensions = data.readUInt32LE(start + 1)
    if (dimensions >>> 29) return null
    return [(dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1]
  }
  return null
}

function isWebp(data, fits, animationPixels) {
  if (data.length < 20 || data.readUInt32LE(4) !== data.length - 8) return false

  function raster(start, limit, extended) {
    let frame = null, alpha = false
    for (let offset = start; offset < limit;) {
      if (offset + 8 > limit) return null
      const type = data.toString('latin1', offset, offset + 4), size = data.readUInt32LE(offset + 4)
      const payload = offset + 8, end = payload + size
      offset = end + (size & 1)
      if (offset > limit || ((size & 1) && data[end] !== 0)) return null
      if (type === 'ALPH' && extended && !alpha && !frame && size > 1) {
        alpha = true
      } else if (type === 'VP8 ' || type === 'VP8L') {
        if (frame || (alpha && type !== 'VP8 ')) return null
        frame = webpFrame(data, type, payload, end)
        if (!frame) return null
      } else if (!extended || !['ICCP', 'EXIF', 'XMP '].includes(type)) return null
    }
    return frame
  }

  if (data.toString('latin1', 12, 16) !== 'VP8X') {
    const frame = raster(12, data.length, false)
    return frame !== null && fits(...frame)
  }
  if (data.length < 30 || data.readUInt32LE(16) !== 10 ||
      (data[20] & 0xc1) || data.readUIntBE(21, 3) !== 0) return false
  const width = data.readUIntLE(24, 3) + 1, height = data.readUIntLE(27, 3) + 1
  if (!fits(width, height)) return false
  if (!(data[20] & 2)) {
    const frame = raster(30, data.length, true)
    return frame !== null && frame[0] === width && frame[1] === height
  }

  let animation = false, frames = 0
  for (let offset = 30; offset < data.length;) {
    if (offset + 8 > data.length) return false
    const type = data.toString('latin1', offset, offset + 4), size = data.readUInt32LE(offset + 4)
    const start = offset + 8, end = start + size
    offset = end + (size & 1)
    if (offset > data.length || ((size & 1) && data[end] !== 0)) return false
    if (type === 'ANIM' && size === 6 && !animation) {
      animation = true
    } else if (type === 'ANMF' && size >= 24 && animation) {
      const x = 2 * data.readUIntLE(start, 3), y = 2 * data.readUIntLE(start + 3, 3)
      const w = data.readUIntLE(start + 6, 3) + 1, h = data.readUIntLE(start + 9, 3) + 1
      if (x + w > width || y + h > height || data[start + 15] > 3 ||
          ++frames * width * height > animationPixels || frames > 256) return false
      const frame = raster(start + 16, end, true)
      if (!frame || frame[0] !== w || frame[1] !== h) return false
    } else if (!['ICCP', 'EXIF', 'XMP '].includes(type)) return false
  }
  return frames > 0
}

async function imageMime(bytes, avatar, validateImage) {
  const maxSide = avatar ? 2048 : 8192
  const maxPixels = avatar ? 4 * MiB : 16 * MiB
  const fits = (w, h) => w > 0 && h > 0 && w <= maxSide && h <= maxSide && w * h <= maxPixels
  const animationPixels = maxPixels * 4
  let mime
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE) && await isPng(bytes, fits)) mime = 'image/png'
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && isJpeg(bytes, fits)) mime = 'image/jpeg'
  else if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6)) && isGif(bytes, fits, animationPixels)) mime = 'image/gif'
  else if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' &&
      isWebp(bytes, fits, animationPixels)) mime = 'image/webp'
  else return null

  if (validateImage) {
    // Decode with this Host's configured attachment service, without publishing a session attachment.
    try {
      await validateImage({ data: bytes, mediaType: mime })
    } catch {
      return null
    }
  }
  return mime
}

/**
 * The store owns db and its transactions. Instantiate after its room schema.
 * Register routes through rc.5's owner-authenticated exact Fetch registry.
 */
export function createRoomMedia(db, { validateImage } = {}) {
  db.exec(SCHEMA)
  const member = db.prepare('SELECT 1 FROM members WHERE roomId = ? AND id = ?')
  const authoredMessage = db.prepare('SELECT 1 FROM messages WHERE roomId = ? AND id = ? AND authorId = ?')
  const messageMedia = db.prepare(`SELECT ${META} FROM room_message_media l
    JOIN messages m ON m.id = l.messageId JOIN room_media a ON a.id = l.mediaId AND a.roomId = m.roomId
    WHERE m.roomId = ? AND m.id = ? AND a.purpose = 'attachment' ORDER BY l.position`)
  const canAttach = db.prepare(`SELECT a.id, a.size FROM room_media a
    WHERE a.roomId = ? AND a.id = ? AND a.purpose = 'attachment'
      AND ((a.ownerId = ? AND a.expiresAt > ?) OR ${PUBLISHED})`)
  const insertLinks = db.prepare(`INSERT INTO room_message_media(messageId, mediaId, position)
    SELECT ?, value, ? + key FROM json_each(?)`)
  const avatarMeta = db.prepare(`SELECT ${META} FROM room_member_avatars v
    JOIN members m ON m.id = v.memberId JOIN room_media a ON a.id = v.mediaId AND a.roomId = m.roomId
    WHERE m.roomId = ? AND m.id = ? AND a.purpose = 'avatar'`)
  const canSetAvatar = db.prepare(`SELECT ${META} FROM room_media a
    WHERE a.roomId = ? AND a.id = ? AND a.ownerId = ? AND a.purpose = 'avatar'
      AND a.kind = 'image' AND a.size <= ${AVATAR_BYTES}
      AND ((a.expiresAt > ? AND NOT ${ACTIVE_AVATAR}) OR EXISTS (
        SELECT 1 FROM room_member_avatars v WHERE v.memberId = ? AND v.mediaId = a.id
      ))`)
  const putAvatar = db.prepare(`INSERT INTO room_member_avatars(memberId, mediaId) VALUES (?, ?)
    ON CONFLICT(memberId) DO UPDATE SET mediaId = excluded.mediaId`)
  const clearAvatar = db.prepare('DELETE FROM room_member_avatars WHERE memberId = ?')
  const publishedMediaWhere = `FROM room_media a
    WHERE a.roomId = ? AND a.id = ? AND a.purpose = 'attachment' AND a.size <= ${FILE_BYTES}
      AND EXISTS (SELECT 1 FROM members m WHERE m.id = ? AND m.roomId = a.roomId)
      AND ${PUBLISHED}`
  const publishedMeta = db.prepare(`SELECT ${META} ${publishedMediaWhere}`)
  const publishedBytes = db.prepare(`SELECT ${META}, a.bytes ${publishedMediaWhere}`)
  const ownerMediaWhere = `FROM room_media a WHERE a.roomId = ? AND a.id = ? AND a.size <= ${FILE_BYTES}
    AND ((a.ownerId = ? AND a.expiresAt > ?) OR ${PUBLISHED} OR ${ACTIVE_AVATAR})`
  const ownerMeta = db.prepare(`SELECT ${META} ${ownerMediaWhere}`)
  const ownerBytes = db.prepare(`SELECT ${META}, a.bytes ${ownerMediaWhere}`)
  const sweep = db.prepare(`DELETE FROM room_media AS a WHERE a.roomId = ? AND a.expiresAt <= ? AND ${STAGED}`)
  const roomUsage = 'SELECT count(*) AS files, coalesce(sum(size), 0) AS bytes FROM room_media WHERE roomId = ?'
  const stagedUsageSql = `SELECT count(*) AS files, coalesce(sum(a.size), 0) AS bytes
    FROM room_media a WHERE a.roomId = ? AND a.ownerId = ? AND ${STAGED}`
  const stagedUsage = db.prepare(stagedUsageSql)
  const insertMedia = db.prepare(`INSERT INTO room_media (id, roomId, ownerId, purpose, name, mime, kind, size, expiresAt, bytes)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM (${roomUsage}) r, (${stagedUsageSql}) s
    WHERE r.files < ${ROOM_FILES} AND r.bytes <= ? AND s.files < ${STAGED_FILES} AND s.bytes <= ?`)

  sweep.run(ROOM, Date.now())

  function list(messageId) {
    return validRowId(messageId) ? messageMedia.all(ROOM, messageId).map(row => ({ ...row })) : []
  }

  function attach(actorId, messageId, ids) {
    if (ids == null || (Array.isArray(ids) && ids.length === 0)) return
    if (!Array.isArray(ids) || ids.length > MESSAGE_FILES) {
      throw new Error(`A message can have at most ${MESSAGE_FILES} attachments.`)
    }
    if (!db.isTransaction) throw new Error('Attaching media requires the message transaction.')
    if (!validRowId(actorId) || !validRowId(messageId) || !member.get(ROOM, actorId) ||
        !authoredMessage.get(ROOM, messageId, actorId)) throw new Error('Message unavailable for this member.')

    const existing = list(messageId)
    const alreadyLinked = new Set(existing.map(row => row.id))
    const pending = new Set()
    let total = existing.reduce((sum, row) => sum + row.size, 0)
    const now = Date.now()
    for (const id of ids) {
      if (!validMediaId(id) || pending.has(id)) throw new Error('Invalid or duplicate attachment ID.')
      const row = canAttach.get(ROOM, id, actorId, now)
      if (!row) throw new Error('Attachment unavailable for this member.')
      pending.add(id)
      if (!alreadyLinked.has(id)) total += row.size
    }
    const added = [...pending].filter(id => !alreadyLinked.has(id))
    if (existing.length + added.length > MESSAGE_FILES || total > MESSAGE_BYTES) {
      throw new Error(`Message attachments exceed the limit of ${MESSAGE_FILES} files or ${MESSAGE_BYTES / MiB} MiB.`)
    }
    if (added.length) insertLinks.run(messageId, existing.length, JSON.stringify(added))
  }

  // Owner-only Host operation, even when the avatar target is a session member.
  function setAvatar(memberId, idOrNull) {
    if (!validRowId(memberId) || !member.get(ROOM, memberId)) throw new Error('Member unavailable.')
    if (idOrNull === null) {
      clearAvatar.run(memberId)
      return null
    }
    const row = validMediaId(idOrNull) && canSetAvatar.get(ROOM, idOrNull, HUMAN, Date.now(), memberId)
    if (!row) throw new Error('Avatar unavailable. Upload a supported image for this room first.')
    putAvatar.run(memberId, idOrNull)
    return { ...row }
  }

  function avatar(memberId) {
    const row = validRowId(memberId) && avatarMeta.get(ROOM, memberId)
    return row ? { ...row } : null
  }

  // Callers can build vision input from kind=image and the admitted MIME.
  function readForMember(actorId, id) {
    const row = validRowId(actorId) && validMediaId(id) && publishedBytes.get(ROOM, id, actorId)
    if (!row) throw new RangeError('Attachment unavailable for this member.')
    const { bytes, ...meta } = row
    return { meta, bytes }
  }

  let uploads = 0
  async function upload(request, actorId, isCurrent) {
    if (request.method !== 'POST') return errorResponse(request, 405, 'Method not allowed.', { allow: 'POST' })
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(UPLOAD_MS)])
    try {
      const query = paramsFor(request, ['room', 'purpose', 'name'])
      const purpose = query.get('purpose')
      if (purpose !== 'attachment' && (purpose !== 'avatar' || actorId !== HUMAN)) throw new RequestError(400, 'Invalid upload purpose.')
      const name = safeName(query.get('name'))
      const limit = purpose === 'avatar' ? AVATAR_BYTES : FILE_BYTES
      const length = declaredSize(request, limit)
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'multipart/form-data') {
        throw new RequestError(415, 'Expected a single raw file body.')
      }
      if (uploads >= UPLOAD_SLOTS) throw new RequestError(429, 'Too many media uploads in progress.')
      uploads++
      try {
        let bytes
        try {
          bytes = await uploadBytes(request.body, length, limit, signal)
        } catch (error) {
          if (error instanceof RequestError || signal.aborted) throw error
          throw new RequestError(400, 'Unable to read the upload body.')
        }
        const mime = await imageMime(bytes, purpose === 'avatar', validateImage)
        signal.throwIfAborted()
        if (purpose === 'avatar' && mime === null) throw new RequestError(415, 'Avatar must be a supported raster image.')

        // Recheck the original bearer after streaming and image verification, before writing media.
        if (isCurrent && !isCurrent()) {
          return errorResponse(request, 401, 'External credential is no longer valid.', { 'www-authenticate': 'Bearer' })
        }
        // The insert checks both quotas in the same SQLite write statement.
        const now = Date.now()
        sweep.run(ROOM, now)
        if (!member.get(ROOM, actorId)) throw new RequestError(404, 'Room unavailable.')
        const meta = { id: randomUUID(), name, mime: mime ?? BINARY, size: bytes.length, kind: mime ? 'image' : 'file' }
        const inserted = insertMedia.run(
          meta.id, ROOM, actorId, purpose, name, meta.mime, meta.kind, meta.size, now + STAGED_MS, bytes,
          ROOM, ROOM, actorId, ROOM_BYTES - meta.size, STAGED_BYTES - meta.size,
        )
        if (!inserted.changes) {
          const staged = stagedUsage.get(ROOM, actorId)
          if (staged.files >= STAGED_FILES || staged.bytes + meta.size > STAGED_BYTES) {
            throw new RequestError(429, 'Staged media quota reached.')
          }
          throw new RequestError(507, 'Room media quota reached.')
        }
        return Response.json(meta, { headers: SAFE_HEADERS })
      } finally {
        uploads--
      }
    } catch (error) {
      if (signal.aborted) return errorResponse(request, 408, 'Upload cancelled or timed out.')
      if (error instanceof RequestError) return errorResponse(request, error.status, error.message)
      return errorResponse(request, 500, 'Media upload failed.')
    }
  }

  async function serve(request, actorId) {
    if (request.method !== 'HEAD' && request.method !== 'GET') {
      return errorResponse(request, 405, 'Method not allowed.', { allow: 'GET, HEAD' })
    }
    try {
      const query = paramsFor(request, ['room', 'id', 'download'])
      const id = query.get('id'), download = query.get('download')
      if (download !== undefined && download !== '1') throw new RequestError(400, 'Invalid download mode.')
      const head = request.method === 'HEAD'
      let row
      if (validMediaId(id)) {
        row = actorId === HUMAN ? (head ? ownerMeta : ownerBytes).get(ROOM, id, HUMAN, Date.now())
          : (head ? publishedMeta : publishedBytes).get(ROOM, id, actorId)
      }
      if (!row) throw new RequestError(404, 'Media unavailable.')
      const inline = row.kind === 'image' && download !== '1'
      const body = head ? null : new ReadableStream({
        start(controller) {
          if (row.bytes.length) controller.enqueue(row.bytes)
          controller.close()
        },
      })
      return new Response(body, { headers: {
        ...SAFE_HEADERS,
        'content-type': row.mime,
        'content-disposition': contentDisposition(row.name, inline),
        'content-length': String(row.size),
      } })
    } catch (error) {
      if (error instanceof RequestError) return errorResponse(request, error.status, error.message)
      return errorResponse(request, 500, 'Media read failed.')
    }
  }

  function mediaRoutes(stage, download) {
    return [
      { path: UPLOAD_PATH, methods: ['POST'], requestBody: 'streaming', fetch: stage },
      { path: MEDIA_PATH, methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch: download },
    ]
  }

  function routes() {
    return mediaRoutes(request => upload(request, HUMAN), request => serve(request, HUMAN))
  }

  // Only the MCP listener calls these, with the actor derived from the bearer.
  function externalRoutes() {
    return mediaRoutes(
      (request, { actorId, isCurrent }) => upload(request, actorId, isCurrent),
      (request, { actorId }) => serve(request, actorId),
    )
  }

  return { attach, list, setAvatar, avatar, readForMember, routes, externalRoutes }
}
