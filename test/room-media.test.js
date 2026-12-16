import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { createRoomMedia } from '../room-media.js'

const MiB = 1024 * 1024
const ORIGIN = 'http://meeting-table.test'
const BINARY = 'application/octet-stream'
const UPLOAD = '/api/meeting-table/media-upload'
const READ = '/api/meeting-table/media'

function pngChunk(type, payload = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(payload.length + 12)
  chunk.writeUInt32BE(payload.length)
  chunk.write(type, 4)
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function png(scan = Buffer.from([0, 0xff, 0x88, 0x44]), width = 1, height = 1) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scan)), pngChunk('IEND'),
  ])
}

const pictures = {
  'image/png': png(),
  'image/jpeg': Buffer.from(
    '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=',
    'base64',
  ),
  'image/webp': Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoEAAQAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=', 'base64'),
  'image/gif': Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64'),
}

function setup(t, mediaOptions) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE rooms(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE members(id TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES rooms(id)) STRICT;
    CREATE TABLE messages(
      id TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES rooms(id),
      authorId TEXT NOT NULL REFERENCES members(id)
    ) STRICT;
    INSERT INTO rooms VALUES ('main'), ('other');
    INSERT INTO members VALUES ('human', 'main'), ('memberA', 'main'), ('visitor', 'other');
    INSERT INTO messages VALUES ('main-human', 'main', 'human'), ('main-memberA', 'main', 'memberA'), ('other-message', 'other', 'visitor');
  `)
  const media = createRoomMedia(db, mediaOptions)
  const [uploadRoute, readRoute] = media.routes()
  const dbCount = () => db.prepare('SELECT count(*) AS total FROM room_media').get().total
  const expire = (...ids) => {
    const update = db.prepare('UPDATE room_media SET expiresAt = 0 WHERE id = ?')
    for (const id of ids) update.run(id)
  }
  const seed = ({ owner = 'human', room = 'main', size = 1 } = {}) => {
    const id = randomUUID()
    db.prepare(`INSERT INTO room_media VALUES (?, ?, ?, 'attachment', 'fixture.bin', ?, 'file', ?, ?, zeroblob(?))`)
      .run(id, room, owner, BINARY, size, Date.now() + 60_000, size)
    return id
  }
  function upload(body, options = {}) {
    const { purpose = 'attachment', name = 'fixture.bin', room = 'main', headers = {}, signal } = options
    const query = options.query ?? new URLSearchParams({ room, purpose, name })
    const stream = body instanceof ReadableStream
    return uploadRoute.fetch(new Request(`${ORIGIN}${UPLOAD}?${query}`, {
      method: 'POST', body, signal, headers: {
        'content-type': BINARY,
        ...!stream && body instanceof Uint8Array ? { 'content-length': String(body.byteLength) } : {},
        ...headers,
      },
      ...(stream ? { duplex: 'half' } : {}),
    }))
  }
  async function stage(body, options) {
    const response = await upload(body, options)
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result
  }
  function read(id, method = 'GET', extra = '') {
    return readRoute.fetch(new Request(`${ORIGIN}${READ}?room=main&id=${encodeURIComponent(id)}${extra}`, { method }))
  }
  return { db, media, upload, stage, read, expire, seed, dbCount }
}

function inTransaction(db, callback) {
  db.exec('BEGIN IMMEDIATE')
  try {
    callback()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

test('exact routes support owner preview and safe, verbatim file downloads', async t => {
  const { media, stage, read } = setup(t)
  assert.deepEqual(media.routes().map(({ path, methods, requestBody }) => ({ path, methods, requestBody })), [
    { path: UPLOAD, methods: ['POST'], requestBody: 'streaming' },
    { path: READ, methods: ['GET', 'HEAD'], requestBody: 'buffered' },
  ])
  const bytes = Buffer.from('<svg><text>fixture</text></svg>')
  const meta = await stage(bytes, {
    name: 'C:\\discarded-directory\\报告 "v1"\r\n.svg',
    headers: { 'content-type': 'image/svg+xml' },
  })
  assert.deepEqual(meta, { id: meta.id, name: '报告 _v1___.svg', mime: BINARY, size: bytes.length, kind: 'file' })
  const head = await read(meta.id, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), String(bytes.length))
  assert.equal(head.headers.get('content-type'), BINARY)
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(head.headers.get('cache-control'), 'private, no-store')
  assert.equal(head.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.match(head.headers.get('content-security-policy'), /\bsandbox\b/)
  const disposition = head.headers.get('content-disposition')
  assert.match(disposition, /^attachment; filename="[A-Za-z0-9 ._-]+"; filename\*=UTF-8''/)
  assert.equal(decodeURIComponent(disposition.split("''")[1]), meta.name)
  const get = await read(meta.id)
  assert.equal(get.headers.get('content-disposition'), disposition)
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes)
  assert.equal((await read(meta.id, 'POST')).status, 405)
  assert.equal((await read(meta.id, 'GET', '&download=0')).status, 400)
  assert.equal((await read(meta.id, 'GET', '&room=other')).status, 400)
  const missing = await read(randomUUID(), 'HEAD')
  assert.equal(missing.status, 404)
  assert.equal(missing.body, null)
  const empty = await stage(Buffer.alloc(0), { name: 'NUL.txt' })
  assert.equal(empty.name, '_NUL.txt')
  assert.equal((await (await read(empty.id)).arrayBuffer()).byteLength, 0)
})

test('sent attachments share the message transaction and can be reused within the room', async t => {
  const { db, media, stage, read, expire } = setup(t)
  const file = await stage(Buffer.from('公开笔记', 'utf8'))
  const image = await stage(pictures['image/png'])
  const ids = [image.id, file.id]

  assert.doesNotThrow(() => media.attach(null, null, []))
  assert.doesNotThrow(() => media.attach(null, null))
  assert.throws(() => media.attach('human', 'main-human', ids), /transaction/)
  assert.throws(() => media.readForMember('human', file.id), /unavailable/)
  assert.throws(() => media.readForMember('memberA', file.id), /unavailable/)
  assert.equal((await read(file.id, 'HEAD')).status, 200)

  db.exec('BEGIN IMMEDIATE')
  db.exec("INSERT INTO messages VALUES ('rolling-back', 'main', 'human')")
  media.attach('human', 'rolling-back', ids)
  assert.deepEqual(media.list('rolling-back'), [image, file])
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK')
  assert.deepEqual(media.list('rolling-back'), [])
  assert.throws(() => media.readForMember('memberA', image.id), /unavailable/)

  inTransaction(db, () => media.attach('human', 'main-human', ids))
  expire(...ids)
  inTransaction(db, () => {
    media.attach('memberA', 'main-memberA', [file.id, image.id])
    media.attach('memberA', 'main-memberA', [image.id])
  })
  assert.deepEqual(media.list('main-memberA'), [file, image])
  assert.deepEqual(media.list('main-human'), [image, file])
  const received = media.readForMember('memberA', file.id)
  assert.deepEqual(received.meta, file)
  assert.ok(received.bytes instanceof Uint8Array)
  assert.equal(Buffer.from(received.bytes).toString(), '公开笔记')
  assert.throws(() => media.readForMember('visitor', image.id), /unavailable/)
  assert.throws(() => media.readForMember('unknown', image.id), /unavailable/)
})

test('invalid attachment batches leave no links even if the caller catches and commits', async t => {
  const { db, media, stage, read, seed, expire } = setup(t)
  const own = await stage(Buffer.from([1]))
  const expired = await stage(Buffer.from([2]))
  expire(expired.id)
  const otherOwner = seed({ owner: 'memberA' })
  const otherRoom = seed({ owner: 'visitor', room: 'other' })
  inTransaction(db, () => {
    for (const id of [randomUUID(), expired.id, otherOwner, otherRoom]) {
      assert.throws(() => media.attach('human', 'main-human', [own.id, id]), /unavailable/)
    }
    assert.throws(() => media.attach('human', 'main-human', [own.id, own.id]), /duplicate/)
    assert.throws(() => media.attach('human', 'main-memberA', [own.id]), /Message unavailable/)
    assert.throws(() => media.attach('human', 'other-message', [own.id]), /Message unavailable/)
    assert.throws(() => media.attach('visitor', 'other-message', [otherRoom]), /Message unavailable/)
  })
  assert.deepEqual(media.list('main-human'), [])
  for (const id of [expired.id, otherOwner, otherRoom]) assert.equal((await read(id, 'HEAD')).status, 404)
  assert.throws(() => media.readForMember('memberA', own.id), /unavailable/)
  inTransaction(db, () => media.attach('memberA', 'main-memberA', [otherOwner]))
  assert.equal(media.readForMember('human', otherOwner).meta.id, otherOwner)
  assert.equal((await read(otherOwner, 'HEAD')).status, 200)
})

test('published PNG, JPEG, WebP and GIF are read with their byte-verified image MIME', async t => {
  const { db, media, stage, read } = setup(t)
  for (const [mime, bytes] of Object.entries(pictures)) {
    const meta = await stage(bytes, { name: 'image', headers: { 'content-type': 'text/plain' } })
    assert.deepEqual(meta, { id: meta.id, name: 'image', mime, size: bytes.length, kind: 'image' })
    inTransaction(db, () => media.attach('human', 'main-human', [meta.id]))
    const vision = media.readForMember('memberA', meta.id)
    assert.deepEqual(vision.meta, meta)
    assert.deepEqual(Buffer.from(vision.bytes), bytes)
    const preview = await read(meta.id)
    assert.equal(preview.headers.get('content-type'), mime)
    assert.match(preview.headers.get('content-disposition'), /^inline;/)
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), bytes)
    const downloaded = await read(meta.id, 'HEAD', '&download=1')
    assert.match(downloaded.headers.get('content-disposition'), /^attachment;/)
  }
})

test('spoofed MIME, truncated raster, invalid PNG payload and out-of-limit rasters stay download-only', async t => {
  const { upload, stage, read } = setup(t)
  const untrusted = [
    Buffer.from('<!doctype html><title>fixture</title>'),
    png(Buffer.from([7, 1, 2, 3])),
    png(Buffer.from([0, 1, 2])),
    png(Buffer.alloc(4), 10_000, 10_000),
    ...Object.values(pictures).map(bytes => bytes.subarray(0, -3)),
    ...Object.values(pictures).map(bytes => Buffer.concat([bytes, Buffer.from('extra')])),
  ]
  for (const bytes of untrusted) {
    const meta = await stage(bytes, { name: 'misnamed.png', headers: { 'content-type': 'image/png' } })
    assert.equal(meta.kind, 'file')
    assert.equal(meta.mime, BINARY)
    assert.match((await read(meta.id, 'HEAD')).headers.get('content-disposition'), /^attachment;/)
    assert.equal((await upload(bytes, { purpose: 'avatar', name: 'misnamed.png' })).status, 415)
  }
})

test('the configured DSH image policy can demote a raster to a regular file', async t => {
  let allowed = true
  const { upload, stage } = setup(t, { validateImage: async input => {
    assert.equal(input.mediaType, 'image/webp')
    assert.deepEqual(input.data, pictures['image/webp'])
    if (!allowed) throw new Error('fixture image policy')
  } })
  assert.equal((await stage(pictures['image/webp'])).mime, 'image/webp')
  allowed = false
  assert.equal((await stage(pictures['image/webp'])).kind, 'file')
  assert.equal((await upload(pictures['image/webp'], { purpose: 'avatar' })).status, 415)
})

test('avatars are owner-staged and scoped to a member without publishing them as attachments', async t => {
  const { db, media, stage, read, expire } = setup(t)
  const one = await stage(pictures['image/png'], { purpose: 'avatar' })
  const two = await stage(pictures['image/webp'], { purpose: 'avatar' })
  const publicImage = await stage(pictures['image/jpeg'])
  assert.equal(media.avatar('memberA'), null)
  assert.equal((await read(one.id, 'HEAD')).status, 200)
  inTransaction(db, () => {
    media.attach('human', 'main-human', [publicImage.id])
    assert.throws(() => media.attach('human', 'main-human', [one.id]), /unavailable/)
  })
  assert.throws(() => media.setAvatar('visitor', one.id), /Member unavailable/)
  assert.deepEqual(media.setAvatar('memberA', one.id), one)
  assert.deepEqual(media.avatar('memberA'), one)
  assert.throws(() => media.setAvatar('memberA', publicImage.id), /Avatar unavailable/)
  assert.throws(() => media.setAvatar('human', one.id), /Avatar unavailable/)
  assert.deepEqual(media.avatar('memberA'), one)
  assert.throws(() => media.readForMember('memberA', one.id), /unavailable/)

  db.exec('BEGIN IMMEDIATE')
  assert.deepEqual(media.setAvatar('memberA', two.id), two)
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK')
  assert.deepEqual(media.avatar('memberA'), one)
  expire(one.id)
  assert.deepEqual(media.setAvatar('memberA', one.id), one)
  assert.equal((await read(one.id, 'HEAD')).status, 200)
  assert.deepEqual(media.setAvatar('memberA', two.id), two)
  assert.equal((await read(one.id, 'HEAD')).status, 404)
  assert.equal(media.setAvatar('memberA', null), null)
  assert.equal(media.avatar('memberA'), null)
  assert.throws(() => media.readForMember('human', two.id), /unavailable/)
})

test('upload enforces size, query and raw-body contracts from both headers and actual bytes', async t => {
  const { upload, stage, dbCount } = setup(t)
  assert.equal((await upload(Buffer.from([1]), { room: 'other' })).status, 404)
  assert.equal((await upload(Buffer.from([1]), { purpose: 'session-receipt' })).status, 400)
  assert.equal((await upload(Buffer.from([1]), { name: 'x'.repeat(181) })).status, 400)
  assert.equal((await upload(Buffer.from([1]), { name: '报告'.repeat(31) })).status, 400)
  assert.equal((await upload(Buffer.from([1]), { query: 'room=main&purpose=attachment&name=x&path=unused' })).status, 400)
  assert.equal((await upload(Buffer.from([1]), { query: 'room=main&purpose=attachment&name=x&name=y' })).status, 400)
  assert.equal((await upload(Buffer.from([1]), { headers: { 'content-type': 'multipart/form-data; boundary=test' } })).status, 415)
  for (const length of ['x', '0', '2']) {
    assert.equal((await upload(Buffer.from([1]), { headers: { 'content-length': length } })).status, 400)
  }
  assert.equal((await upload(null, { headers: { 'content-length': String(12 * MiB + 1) } })).status, 413)
  assert.equal((await upload(null, { purpose: 'avatar', headers: { 'content-length': String(2 * MiB + 1) } })).status, 413)
  const over = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(12 * MiB))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    },
  })
  assert.equal((await upload(over)).status, 413)
  assert.equal(dbCount(), 0)
  assert.equal((await stage(new Uint8Array(12 * MiB))).size, 12 * MiB)
})

test('message attachment limits include links already attached to the message', t => {
  const { db, media, seed } = setup(t)
  const ids = Array.from({ length: 9 }, () => seed())
  const large = [seed({ size: 12 * MiB }), seed({ size: 12 * MiB })]
  inTransaction(db, () => {
    assert.throws(() => media.attach('human', 'main-human', ids), /at most 8/)
    media.attach('human', 'main-human', ids.slice(0, 8))
    assert.throws(() => media.attach('human', 'main-human', ids.slice(8)), /exceed/)
    db.exec("INSERT INTO messages VALUES ('large', 'main', 'human')")
    assert.throws(() => media.attach('human', 'large', [...large, ids[8]]), /24 MiB/)
    assert.deepEqual(media.list('large'), [])
    media.attach('human', 'large', large)
    assert.throws(() => media.attach('human', 'large', [ids[8]]), /24 MiB/)
  })
  assert.deepEqual(media.list('main-human').map(item => item.id), ids.slice(0, 8))
  assert.deepEqual(media.list('large').map(item => item.id), large)
})

test('expiry reclaims staged capacity while preserving published media and active avatars', async t => {
  const { db, media, stage, upload, read, seed, expire, dbCount } = setup(t)
  const shared = await stage(pictures['image/png'])
  inTransaction(db, () => media.attach('human', 'main-human', [shared.id]))
  const avatar = await stage(pictures['image/png'], { purpose: 'avatar' })
  media.setAvatar('memberA', avatar.id)
  const staged = Array.from({ length: 32 }, () => seed())
  assert.equal((await upload(Buffer.from([0]))).status, 429)
  assert.equal(dbCount(), 34)
  expire(shared.id, avatar.id, ...staged)
  assert.equal((await read(staged[0], 'HEAD')).status, 404)
  assert.equal((await read(shared.id, 'HEAD')).status, 200)
  assert.equal((await read(avatar.id, 'HEAD')).status, 200)
  assert.equal((await upload(Buffer.from([0]))).status, 200)
  assert.equal(dbCount(), 3)
  assert.deepEqual(media.avatar('memberA'), avatar)
  assert.deepEqual(media.list('main-human'), [shared])
  assert.equal(media.readForMember('memberA', shared.id).meta.id, shared.id)
  assert.deepEqual(createRoomMedia(db).list('main-human'), [shared])
})

test('staged byte quota counts file content and releases capacity after publication', async t => {
  const { db, media, upload, seed } = setup(t)
  const id = seed({ size: 12 * MiB })
  for (let i = 0; i < 4; i++) seed({ size: 12 * MiB })
  seed({ size: 4 * MiB })
  assert.equal((await upload(Buffer.from([0]))).status, 429)
  inTransaction(db, () => media.attach('human', 'main-human', [id]))
  assert.equal((await upload(Buffer.from([0]))).status, 200)
})

test('published media still consumes the room quota', async t => {
  const { db, upload } = setup(t)
  db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 4096)
    INSERT INTO room_media
      SELECT 'fixture-' || i, 'main', 'human', 'attachment', 'empty.bin',
        'application/octet-stream', 'file', 0, 0, x'' FROM n;
    INSERT INTO room_message_media(messageId, mediaId, position)
      SELECT 'main-human', id, rowid FROM room_media;
  `)
  assert.equal((await upload(Buffer.from([1]))).status, 507)
})

test('bounded concurrent streams release capacity when their requests are cancelled', async t => {
  const { upload, dbCount } = setup(t)
  const one = new AbortController(), two = new AbortController()
  const first = upload(new ReadableStream(), { signal: one.signal })
  const second = upload(new ReadableStream(), { signal: two.signal })
  try {
    assert.equal((await upload(Buffer.from([1]))).status, 429)
  } finally {
    one.abort()
    two.abort()
  }
  assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [408, 408])
  assert.equal(dbCount(), 0)
  assert.equal((await upload(Buffer.from([1]))).status, 200)
})
