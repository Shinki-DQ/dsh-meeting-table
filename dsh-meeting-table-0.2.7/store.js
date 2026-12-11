import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createRoomMedia } from './room-media.js';

const ROOM = 'main';
const HUMAN = 'human';
const EXTERNAL_BINDING = 'external-mcp';
const DEFAULT_BUDGET = 4;
const CONTEXT_LIMIT = 20;
const MODES = new Set(['mention', 'normal', 'all']);
const HELD = "('prepared', 'queued', 'uncertain')";
const READY_WORK = "memberId = ? AND version = ? AND state = 'pending'";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    latestSeq INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    budgetEnabled INTEGER NOT NULL DEFAULT 1 CHECK (budgetEnabled IN (0, 1)),
    budgetLimit INTEGER NOT NULL DEFAULT ${DEFAULT_BUDGET} CHECK (budgetLimit >= 1),
    budgetRemaining INTEGER NOT NULL DEFAULT ${DEFAULT_BUDGET} CHECK (budgetRemaining >= 0),
    budgetEpoch INTEGER NOT NULL DEFAULT 0,
    executionAuto INTEGER NOT NULL DEFAULT 1 CHECK (executionAuto IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    roomId TEXT NOT NULL REFERENCES rooms(id),
    number INTEGER NOT NULL,
    nick TEXT NOT NULL,
    sessionId TEXT,
    bindingType TEXT NOT NULL DEFAULT 'dsh-session',
    title TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL,
    mode TEXT NOT NULL DEFAULT 'mention' CHECK (mode IN ('mention', 'normal', 'all')),
    paused INTEGER NOT NULL DEFAULT 0,
    readSeq INTEGER NOT NULL DEFAULT 0,
    UNIQUE (roomId, number),
    UNIQUE (roomId, sessionId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS external_credentials (
    memberId TEXT PRIMARY KEY REFERENCES members(id),
    tokenHash TEXT NOT NULL UNIQUE
  ) STRICT;

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    roomId TEXT NOT NULL REFERENCES rooms(id),
    seq INTEGER NOT NULL,
    authorId TEXT NOT NULL REFERENCES members(id),
    nick TEXT NOT NULL,
    number INTEGER NOT NULL,
    text TEXT NOT NULL,
    mentions TEXT NOT NULL,
    isAll INTEGER NOT NULL,
    replyTo TEXT REFERENCES messages(id),
    createdAt INTEGER NOT NULL,
    requestId TEXT NOT NULL,
    waitWarning TEXT,
    UNIQUE (roomId, seq),
    UNIQUE (roomId, authorId, requestId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS messages_reply ON messages(replyTo, authorId, seq);

  CREATE TABLE IF NOT EXISTS execution_requests (
    id TEXT PRIMARY KEY,
    memberId TEXT NOT NULL REFERENCES members(id),
    memberVersion INTEGER NOT NULL,
    messageId TEXT NOT NULL REFERENCES messages(id),
    summary TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    createdAt INTEGER NOT NULL,
    decidedAt INTEGER,
    notified INTEGER NOT NULL DEFAULT 0,
    UNIQUE (memberId, memberVersion, messageId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_delegations (
    messageId TEXT PRIMARY KEY REFERENCES messages(id),
    parentId TEXT NOT NULL REFERENCES messages(id),
    senderId TEXT NOT NULL REFERENCES members(id),
    senderVersion INTEGER NOT NULL,
    targetId TEXT NOT NULL REFERENCES members(id),
    targetVersion INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS delegation_target ON task_delegations(targetId, messageId);

  CREATE TABLE IF NOT EXISTS external_connectors (
    memberId TEXT PRIMARY KEY REFERENCES members(id),
    afterSeq INTEGER NOT NULL CHECK (afterSeq >= 0)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS external_deliveries (
    id TEXT PRIMARY KEY,
    memberId TEXT NOT NULL REFERENCES members(id),
    messageId TEXT NOT NULL REFERENCES messages(id),
    phase TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('mention', 'delegation', 'approval', 'feedback')),
    resumeTaskId TEXT REFERENCES messages(id),
    status TEXT NOT NULL CHECK (status IN ('leased', 'retry', 'completed', 'failed')),
    leaseId TEXT NOT NULL,
    leaseUntil INTEGER NOT NULL,
    resultMessageId TEXT REFERENCES messages(id),
    UNIQUE(memberId, messageId, phase)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS delivery_member_status ON external_deliveries(memberId, status, leaseUntil);

  CREATE TABLE IF NOT EXISTS external_delivery_attempts (
    memberId TEXT NOT NULL REFERENCES members(id),
    leaseId TEXT NOT NULL,
    deliveryId TEXT NOT NULL REFERENCES external_deliveries(id),
    PRIMARY KEY(memberId, leaseId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS codex_wakes (
    memberId TEXT NOT NULL REFERENCES members(id),
    messageId TEXT NOT NULL REFERENCES messages(id),
    budgetEpoch INTEGER NOT NULL,
    charged INTEGER NOT NULL,
    status TEXT NOT NULL,
    PRIMARY KEY (memberId, messageId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS reactions (
    messageId TEXT NOT NULL REFERENCES messages(id),
    memberId TEXT NOT NULL REFERENCES members(id),
    PRIMARY KEY (messageId, memberId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS seen_ranges (
    memberId TEXT NOT NULL REFERENCES members(id),
    firstSeq INTEGER NOT NULL,
    lastSeq INTEGER NOT NULL,
    PRIMARY KEY (memberId, firstSeq)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    roomId TEXT NOT NULL REFERENCES rooms(id),
    ownerId TEXT NOT NULL REFERENCES members(id),
    ownerVersion INTEGER NOT NULL,
    acceptedOwnerVersion INTEGER NOT NULL,
    targetId TEXT REFERENCES members(id),
    targetVersion INTEGER,
    acceptedTargetVersion INTEGER,
    messageId TEXT REFERENCES messages(id),
    kind TEXT NOT NULL CHECK (kind IN ('wait', 'alarm')),
    note TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    dueAt INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'fired', 'cancelled')),
    finishedAt INTEGER,
    replyId TEXT REFERENCES messages(id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS reminders_active_wait
    ON reminders(ownerId, messageId, targetId) WHERE state = 'pending' AND kind = 'wait';
  CREATE INDEX IF NOT EXISTS reminders_owner ON reminders(ownerId);
  CREATE INDEX IF NOT EXISTS reminders_target ON reminders(targetId) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS reminders_due ON reminders(dueAt) WHERE state = 'pending';

  CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY,
    memberId TEXT NOT NULL REFERENCES members(id),
    sessionId TEXT NOT NULL,
    version INTEGER NOT NULL,
    requestId TEXT NOT NULL,
    status TEXT NOT NULL
      CHECK (status IN ('prepared', 'queued', 'uncertain', 'claimed', 'retry', 'dropped')),
    reason TEXT,
    preparedAt INTEGER NOT NULL,
    budgetEpoch INTEGER NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE (memberId, requestId)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS batches_session_lock ON batches(sessionId)
    WHERE status IN ${HELD};

  CREATE TABLE IF NOT EXISTS work (
    id INTEGER PRIMARY KEY,
    memberId TEXT NOT NULL REFERENCES members(id),
    version INTEGER NOT NULL,
    messageId TEXT REFERENCES messages(id),
    reminderId TEXT REFERENCES reminders(id),
    state TEXT NOT NULL DEFAULT 'pending'
      CHECK (state IN ('pending', 'batched', 'uncertain', 'done', 'discarded')),
    batchId TEXT REFERENCES batches(id),
    CHECK ((messageId IS NULL) <> (reminderId IS NULL)),
    UNIQUE (memberId, messageId),
    UNIQUE (reminderId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_member ON work(memberId, state, version, id);
  CREATE INDEX IF NOT EXISTS work_batch ON work(batchId);

  CREATE TABLE IF NOT EXISTS room_turns (
    batchId TEXT PRIMARY KEY REFERENCES batches(id), sessionId TEXT NOT NULL,
    turn INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
    UNIQUE(sessionId, turn)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS room_turns_open ON room_turns(finished) WHERE finished = 0;
  CREATE TABLE IF NOT EXISTS room_notices (
    id TEXT PRIMARY KEY, roomId TEXT NOT NULL REFERENCES rooms(id), seq INTEGER NOT NULL,
    batchId TEXT NOT NULL UNIQUE REFERENCES room_turns(batchId), turn INTEGER NOT NULL,
    memberId TEXT NOT NULL REFERENCES members(id), memberNick TEXT NOT NULL,
    triggerIds TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL,
    UNIQUE(roomId,seq)
  ) STRICT;
`;

const MEMBER_VIEW = `
  SELECT m.*,
    EXISTS (SELECT 1 FROM external_credentials c WHERE c.memberId = m.id) AS externalConnected,
    (SELECT count(*) FROM work w WHERE w.memberId = m.id AND w.state = 'pending') AS pending,
    (SELECT count(*) FROM work w WHERE w.memberId = m.id AND w.state = 'uncertain') +
    (SELECT count(*) FROM reminders r WHERE r.state = 'pending' AND (
      (r.ownerId = m.id AND r.acceptedOwnerVersion <> m.version) OR
      (r.targetId = m.id AND r.acceptedTargetVersion <> m.version)
    )) AS uncertain
  FROM members m
`;

const MESSAGE_VIEW = `
  SELECT m.*, q.seq AS quoteSeq, q.nick AS quoteNick, q.text AS quoteText,
    (SELECT count(*) FROM reactions r WHERE r.messageId = m.id) AS eyes,
    EXISTS (SELECT 1 FROM reactions r WHERE r.messageId = m.id AND r.memberId = ?) AS reacted
  FROM messages m LEFT JOIN messages q ON q.id = m.replyTo
`;

const STALE_REMINDER = `
  (r.acceptedOwnerVersion <> owner.version OR
    (r.targetId IS NOT NULL AND r.acceptedTargetVersion <> target.version))
`;
const REMINDER_VIEW = `
  SELECT r.*, CASE WHEN r.state = 'pending' AND ${STALE_REMINDER}
    THEN 'uncertain' ELSE r.state END AS status
  FROM reminders r JOIN members owner ON owner.id = r.ownerId
  LEFT JOIN members target ON target.id = r.targetId
`;

function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function optionalText(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  return value;
}

function boolean(value, name) {
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  return Number(value);
}

function integer(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be a safe integer >= ${min}`);
  }
  return value;
}

function reminderDueAt(now, minutes) {
  return now + Math.ceil(minutes * 60_000);
}

function receptionMode(value) {
  if (!MODES.has(value)) throw new RangeError('mode must be mention, normal or all');
  return value;
}

function toMember(row) {
  const { id, number, nick, sessionId, bindingType, title, cwd, version, mode, paused, pending, uncertain } = row;
  const dto = { id, number, nick, sessionId, bindingType, title, cwd, version, mode, paused: Boolean(paused), pending, uncertain };
  if (bindingType === EXTERNAL_BINDING) dto.externalConnected = Boolean(row.externalConnected);
  return dto;
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function toMessage(row) {
  const { id, seq, authorId, nick, number, text, replyTo, createdAt, eyes } = row;
  const quote = replyTo === null ? null : {
    id: replyTo, seq: row.quoteSeq, nick: row.quoteNick, text: row.quoteText,
  };
  return {
    id, seq, authorId, nick, number, text, mentions: JSON.parse(row.mentions), all: Boolean(row.isAll),
    replyTo, quote, createdAt, eyes, reacted: Boolean(row.reacted),
  };
}

function toReminder(row) {
  const {
    id, ownerId, ownerVersion, targetId, targetVersion, messageId,
    kind, note, createdAt, dueAt, status, finishedAt, replyId,
  } = row;
  return {
    id, ownerId, ownerVersion, targetId, targetVersion, messageId,
    kind, note, createdAt, dueAt, status, finishedAt, replyId,
  };
}

function toBatch(row) {
  const { id, memberId, sessionId, version, requestId, status, reason, preparedAt } = row;
  return { id, memberId, sessionId, version, requestId, status, reason, preparedAt, ...JSON.parse(row.payload) };
}

function sequenceRanges(seqs) {
  const ranges = [];
  for (const seq of [...new Set(seqs)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && last.lastSeq + 1 === seq) last.lastSeq = seq;
    else ranges.push({ firstSeq: seq, lastSeq: seq });
  }
  return ranges;
}

/**
 * 所有方法同步。Host 从可信的 sessionId 用 forSession() 取成员身份，bind/admin 仅给人类入口。
 * forExternalToken() 从外部凭据解析成员身份。createExternal/rotateExternal 的回执包含仅展示一次的
 * 明文凭据，房间记录只显示绑定状态。撤销或轮换凭据保留原号码、读水位和消息。
 * number 是整数，界面将 1 显示为 #01。snapshot 只读，消息页按序号升序，before/after
 * 都是开区间边界。read 默认从当前连续读水位向后补一页，并登记实际返回的消息。
 * seen(actorId, seq) 确认单条可见消息并返回连续读水位，跳读会保留缺口。
 * send/react 返回消息，bind 返回成员。phone(mode) 返回成员，phone(reminders) 返回
 * 自己的提醒列表，其他 phone 操作返回单条提醒。wait/alarm 默认 5 分钟。提醒状态为
 * pending/answered/fired/cancelled/uncertain。admin(pause/release) 返回大雀的快照，
 * admin(member/confirm) 返回被修改的成员。
 * pending 统计尚未锁入批次的通知。uncertain 统计待确认的通知和因换绑冻结的计时器。
 *
 * Dispatcher 使用约定
 * - candidates() 只列具备存储侧派送条件的成员，按最早积压排序。调用方核实会话空闲、
 *   普通输入优先和合并窗口，再调用 prepare(memberId, {requestId})。
 * - prepare 原子锁定当前通知，启用限额时占一轮预算，成功才返回 status=prepared 的批次。同成员
 *   重用 requestId 返回 null。messages 是固定的最新上下文，triggers 是本批唤醒消息，
 *   两者可重叠。latestSeq 是本批观察到的群尾，gaps 是仍未覆盖的闭区间
 *   {firstSeq,lastSeq}。reminders 是本批到期提醒。派送时带上 requestId 以便对账。
 * - 提交 followup 前紧接着核实 canDispatch(id) 和会话状态。若因暂停、群尾或预算代
 *   变化而放弃提交，markBatch(id, 'retry') 后用新 requestId 取批。
 * - markBatch(id, 'queued'|'claimed'|'uncertain'|'retry', reason?) 返回当前批次。
 *   queued 表示已进 inbox，claimed 表示确认认领并登记实际覆盖的消息。认领结束存储
 *   侧锁，下一轮仍须等会话空闲。只有确认没投出或已在启动前撤回才用 retry，且仅退还
 *   本预算代的占用。投递结果未知用 uncertain，由 inflight() 列出待对账批次。
 * - 每次打开数据库视为调度器启动，遗留 prepared/queued 进入 uncertain。对照 inbox/
 *   已提交记录后可标 queued/claimed，确认未投出可标 retry。换绑后的旧批次交给人类。
 *   admin({action:'confirm', memberId, decision:'retry'|'drop'}) 重排或丢弃该成员的
 *   待确认工作，也恢复或取消受该成员换绑影响的计时器。人工重排仍消耗新一轮额度。
 * - tick(now = Date.now()) 结算并返回这一次到期的提醒。到期提醒与待投递项同事务写入，
 *   房间暂停时仍记账。人类发言和 admin(release) 按配置补满额度，暂停由 admin(pause) 控制。
 *   admin(budget) 更新开关或上限，策略变更开启新一轮额度，关闭限制时不计次。
 */
export function openStore(path, mediaOptions) {
  const db = new DatabaseSync(path);
  const statements = new Map();
  let media;

  function sql(query) {
    if (!statements.has(query)) statements.set(query, db.prepare(query));
    return statements.get(query);
  }

  function transaction(fn, begin = 'BEGIN IMMEDIATE') {
    db.exec(begin);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function bump() {
    sql('UPDATE rooms SET revision = revision + 1 WHERE id = ?').run(ROOM);
  }

  function refill() {
    sql('UPDATE rooms SET budgetRemaining = budgetLimit, budgetEpoch = budgetEpoch + 1 WHERE id = ?').run(ROOM);
  }

  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    transaction(() => {
      db.exec(SCHEMA);
      media = createRoomMedia(db, mediaOptions);
      if (!db.prepare('PRAGMA table_info(members)').all().some(column => column.name === 'bindingType')) {
        db.exec("ALTER TABLE members ADD COLUMN bindingType TEXT NOT NULL DEFAULT 'dsh-session'");
        sql("UPDATE members SET bindingType = 'local-user' WHERE id = ?").run(HUMAN);
      }
      if (!db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'waitWarning')) {
        db.exec('ALTER TABLE messages ADD COLUMN waitWarning TEXT');
      }
      if (db.prepare('PRAGMA table_info(rooms)').all().some(column => column.name === 'budget')) {
        db.exec(`
          ALTER TABLE rooms ADD COLUMN budgetEnabled INTEGER NOT NULL DEFAULT 1 CHECK (budgetEnabled IN (0, 1));
          ALTER TABLE rooms ADD COLUMN budgetLimit INTEGER NOT NULL DEFAULT ${DEFAULT_BUDGET} CHECK (budgetLimit >= 1);
          ALTER TABLE rooms ADD COLUMN budgetRemaining INTEGER NOT NULL DEFAULT ${DEFAULT_BUDGET} CHECK (budgetRemaining >= 0);
          UPDATE rooms SET budgetRemaining = budget;
          ALTER TABLE rooms DROP COLUMN budget;
        `);
      }
      if (!db.prepare('PRAGMA table_info(rooms)').all().some(column => column.name === 'executionAuto')) {
        db.exec('ALTER TABLE rooms ADD COLUMN executionAuto INTEGER NOT NULL DEFAULT 1 CHECK (executionAuto IN (0, 1))');
      }
      sql('INSERT INTO rooms(id, title) VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run(ROOM, '会议桌');
      sql(`INSERT INTO members(id, roomId, number, nick, version, bindingType) VALUES (?, ?, 1, ?, 0, 'local-user')
        ON CONFLICT(id) DO NOTHING`).run(HUMAN, ROOM, '大雀');
      const recovered = sql(`UPDATE batches SET status = 'uncertain', reason = 'store reopened'
        WHERE status IN ('prepared', 'queued')`).run().changes;
      if (recovered) {
        sql(`UPDATE work SET state = 'uncertain' WHERE state = 'batched'
          AND batchId IN (SELECT id FROM batches WHERE status = 'uncertain')`).run();
        bump();
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function room() {
    return sql('SELECT * FROM rooms WHERE id = ?').get(ROOM);
  }

  function member(id) {
    const row = sql('SELECT * FROM members WHERE roomId = ? AND id = ?').get(ROOM, requiredText(id, 'memberId'));
    if (!row) throw new RangeError('unknown member');
    return row;
  }

  function memberDto(row) {
    return { ...toMember(row), avatar: media.avatar(row.id) ?? null };
  }

  function postDto(row) {
    const grant = delegationFor(row.id);
    return { ...toMessage(row), kind: 'message', attachments: media.list(row.id),
      ...(grant && { delegation: { parentId: grant.parentId, targetId: grant.targetId } }) };
  }

  function noticeDto(row) {
    return {
      kind: 'system', id: row.id, seq: row.seq, authorId: null, nick: '会议桌', number: null,
      text: row.text, mentions: [], all: false, replyTo: null, quote: null, attachments: [],
      createdAt: row.createdAt, eyes: 0, reacted: false,
      system: { batchId: row.batchId, turn: row.turn, memberId: row.memberId,
        memberNick: row.memberNick, triggerIds: JSON.parse(row.triggerIds) },
    };
  }

  function memberView(id) {
    return memberDto(sql(`${MEMBER_VIEW} WHERE m.id = ?`).get(id));
  }

  function message(id) {
    const row = sql('SELECT * FROM messages WHERE roomId = ? AND id = ?').get(ROOM, requiredText(id, 'messageId'));
    if (!row) throw new RangeError('unknown message');
    return row;
  }

  function messageView(actorId, id) {
    return postDto(sql(`${MESSAGE_VIEW} WHERE m.id = ?`).get(actorId, id));
  }

  function reminderView(id) {
    return toReminder(sql(`${REMINDER_VIEW} WHERE r.id = ?`).get(id));
  }

  function remindersFor(actorId) {
    return sql(`${REMINDER_VIEW} WHERE r.roomId = ? AND r.ownerId = ? ORDER BY r.createdAt, r.rowid`)
      .all(ROOM, actorId).map(toReminder);
  }

  function pageFor(actorId, { before, after, limit = 30 }) {
    const size = Math.min(integer(limit, 'limit', 1), 100);
    const lower = after === undefined ? 0 : integer(after, 'after');
    const upper = before === undefined ? [] : [integer(before, 'before')];
    const order = after === undefined ? 'DESC' : 'ASC';
    const rows = sql(`${MESSAGE_VIEW} WHERE m.roomId = ? AND m.seq > ? ${upper.length ? 'AND m.seq < ?' : ''}
      ORDER BY m.seq ${order} LIMIT ?`).all(actorId, ROOM, lower, ...upper, size + 1);
    const notices = sql(`SELECT * FROM room_notices WHERE roomId = ? AND seq > ? ${upper.length ? 'AND seq < ?' : ''}
      ORDER BY seq ${order} LIMIT ?`).all(ROOM, lower, ...upper, size + 1);
    const feed = [...rows.map(postDto), ...notices.map(noticeDto)].sort((a, b) => a.seq - b.seq);
    const hasMore = feed.length > size;
    const messages = order === 'DESC' ? feed.slice(-size) : feed.slice(0, size);
    return { messages, hasMore };
  }

  function snapshotFor(actor, { messages, hasMore }) {
    const { title, revision, latestSeq, paused, budgetEnabled, budgetLimit, budgetRemaining } = room();
    const { count } = sql(`SELECT coalesce(sum(lastSeq - firstSeq + 1), 0) AS count
      FROM seen_ranges WHERE memberId = ?`).get(actor.id);
    return {
      roomId: ROOM, title, revision, latestSeq, readSeq: actor.readSeq,
      unread: latestSeq - actor.readSeq - count, paused: Boolean(paused),
      budget: budgetRemaining, budgetEnabled: Boolean(budgetEnabled), budgetLimit,
      ...(actor.id === HUMAN && { executionAuto: Boolean(room().executionAuto), executionRequests: executionRequests() }),
      members: sql(`${MEMBER_VIEW} WHERE m.roomId = ? ORDER BY m.number`).all(ROOM).map(memberDto),
      messages, reminders: remindersFor(actor.id), hasMore,
    };
  }

  function snapshot(actorId, query = {}) {
    return transaction(() => snapshotFor(member(actorId), pageFor(actorId, query)), 'BEGIN');
  }

  // Keep disjoint spans beyond the contiguous cursor. Including a message in a later page or
  // batch never acknowledges the sequence gap before that page or batch.
  function rememberSeen(actor, seqs) {
    let changed = false;
    for (let { firstSeq, lastSeq } of sequenceRanges(seqs)) {
      if (lastSeq <= actor.readSeq) continue;
      const spans = sql(`SELECT firstSeq, lastSeq FROM seen_ranges
        WHERE memberId = ? AND firstSeq <= ? AND lastSeq >= ?`).all(actor.id, lastSeq + 1, firstSeq - 1);
      if (spans.some(span => span.firstSeq <= firstSeq && span.lastSeq >= lastSeq)) continue;
      sql(`DELETE FROM seen_ranges WHERE memberId = ? AND firstSeq <= ? AND lastSeq >= ?`)
        .run(actor.id, lastSeq + 1, firstSeq - 1);
      for (const span of spans) {
        firstSeq = Math.min(firstSeq, span.firstSeq);
        lastSeq = Math.max(lastSeq, span.lastSeq);
      }
      if (firstSeq <= actor.readSeq + 1) {
        actor.readSeq = lastSeq;
        sql('UPDATE members SET readSeq = ? WHERE id = ?').run(lastSeq, actor.id);
      } else {
        sql('INSERT INTO seen_ranges(memberId, firstSeq, lastSeq) VALUES (?, ?, ?)')
          .run(actor.id, firstSeq, lastSeq);
      }
      changed = true;
    }
    return changed;
  }

  function read(actorId, query = {}) {
    return transaction(() => {
      const actor = member(actorId);
      const page = pageFor(actorId, query.before === undefined && query.after === undefined
        ? { ...query, after: actor.readSeq } : query);
      if (rememberSeen(actor, page.messages.map(entry => entry.seq))) bump();
      return snapshotFor(actor, page);
    });
  }

  function seen(actorId, seq) {
    return transaction(() => {
      const actor = member(actorId);
      if (integer(seq, 'seq') > room().latestSeq) throw new RangeError('seq exceeds the group tail');
      if (rememberSeen(actor, [seq])) bump();
      return actor.readSeq;
    });
  }

  function react(actorId, { messageId, active }) {
    return transaction(() => {
      member(actorId);
      message(messageId);
      const result = boolean(active, 'active')
        ? sql('INSERT INTO reactions(messageId, memberId) VALUES (?, ?) ON CONFLICT DO NOTHING').run(messageId, actorId)
        : sql('DELETE FROM reactions WHERE messageId = ? AND memberId = ?').run(messageId, actorId);
      if (result.changes) bump();
      return messageView(actorId, messageId);
    });
  }

  function firstReply(messageId, targetId) {
    return sql('SELECT id FROM messages WHERE replyTo = ? AND authorId = ? ORDER BY seq LIMIT 1')
      .get(messageId, targetId);
  }

  function addReminder(actor, { kind, target, messageId = null, minutes = 5, note = '' }, now) {
    if (!Number.isFinite(minutes) || minutes < 0) throw new RangeError('minutes must be non-negative');
    const dueAt = integer(reminderDueAt(now, minutes), 'dueAt');
    optionalText(note, 'note');
    const id = randomUUID();
    const reply = target && firstReply(messageId, target.id);
    sql(`INSERT INTO reminders (
      id, roomId, ownerId, ownerVersion, acceptedOwnerVersion, targetId, targetVersion,
      acceptedTargetVersion, messageId, kind, note, createdAt, dueAt, state, finishedAt, replyId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, ROOM, actor.id, actor.version, actor.version, target?.id ?? null, target?.version ?? null,
      target?.version ?? null, messageId, kind, note, now, dueAt,
      reply ? 'answered' : 'pending', reply ? now : null, reply?.id ?? null,
    );
    return reminderView(id);
  }

  function waitTarget(actor, mentions, targetId) {
    const target = member(targetId);
    if (target.id === actor.id || !mentions.includes(target.id)) {
      throw new RangeError('wait target must be another member mentioned in the message');
    }
    return target;
  }

  function sendReceipt(actorId, id, waitWarning) {
    const sent = messageView(actorId, id);
    return waitWarning ? { ...sent, waitWarning } : sent;
  }

  function send(actorId, p, delegation) {
    return transaction(() => {
      const actor = member(actorId);
      const requestId = requiredText(p.requestId, 'requestId');
      const existing = sql('SELECT id, waitWarning FROM messages WHERE roomId = ? AND authorId = ? AND requestId = ?')
        .get(ROOM, actorId, requestId);
      if (existing) {
        const prior = delegationFor(existing.id);
        if (delegation && (prior?.parentId !== delegation.parentId || prior.targetId !== delegation.targetId)) {
          throw new RangeError('This request ID already belongs to a different post.');
        }
        return sendReceipt(actorId, existing.id, existing.waitWarning);
      }
      const grant = delegation && checkDelegation(actor, delegation);

      const attachmentIds = p.attachmentIds === undefined ? [] : p.attachmentIds;
      if (!Array.isArray(attachmentIds)) throw new TypeError('attachmentIds must be an array');
      const text = attachmentIds.length ? optionalText(p.text ?? '', 'text') : requiredText(p.text, 'text');
      const quoted = p.replyTo == null ? null : message(p.replyTo);
      const replyTo = quoted?.id ?? null;
      const isAll = boolean(p.all === undefined ? false : p.all, 'all');
      // A broadcast freezes its audience when sent. Only an actual recipient gets a suggested mention.
      const addressed = quoted && quoted.authorId !== actorId && JSON.parse(quoted.mentions).includes(actorId);
      const mentions = p.mentions === undefined ? (addressed && !isAll ? [quoted.authorId] : []) : p.mentions;
      if (!Array.isArray(mentions)) throw new TypeError('mentions must be an array of member IDs');
      const roster = sql('SELECT id, sessionId, version, mode FROM members WHERE roomId = ? ORDER BY number').all(ROOM);
      const ids = new Set(roster.map(entry => entry.id));
      const explicit = [...new Set(mentions)];
      if (explicit.some(id => !ids.has(id))) throw new RangeError('mentions contains an unknown member');
      const targets = isAll ? roster.map(entry => entry.id).filter(id => id !== actorId) : explicit;
      const createdAt = Date.now();
      let waitWarning;
      let waitReminder;
      if (p.wait != null) {
        const { targetId, minutes = 5 } = p.wait;
        const target = targetId !== actorId && targets.includes(targetId) && roster.find(entry => entry.id === targetId);
        if (!target) waitWarning = 'invalidWaitTarget';
        else if (!Number.isFinite(minutes) || minutes < 0 || !Number.isSafeInteger(reminderDueAt(createdAt, minutes))) {
          waitWarning = 'invalidWaitMinutes';
        } else {
          waitReminder = { target, minutes };
        }
      }

      const id = randomUUID();
      const seq = room().latestSeq + 1;
      sql(`INSERT INTO messages (
        id, roomId, seq, authorId, nick, number, text, mentions, isAll, replyTo, createdAt, requestId, waitWarning
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, ROOM, seq, actorId, actor.nick, actor.number, text, JSON.stringify(targets),
        isAll, replyTo, createdAt, requestId, waitWarning ?? null,
      );
      if (grant) {
        sql(`INSERT INTO task_delegations(messageId, parentId, senderId, senderVersion, targetId, targetVersion)
          VALUES (?, ?, ?, ?, ?, ?)`).run(id, grant.parentId, actor.id, actor.version, grant.targetId, grant.targetVersion);
      }
      media.attach(actorId, id, attachmentIds);
      sql('UPDATE rooms SET latestSeq = ? WHERE id = ?').run(seq, ROOM);
      for (const recipient of roster) {
        if (recipient.id === actorId || recipient.id === HUMAN || !recipient.sessionId) continue;
        if (targets.includes(recipient.id) || recipient.mode === 'all' ||
            (targets.length === 0 && !isAll && recipient.mode === 'normal')) {
          sql('INSERT INTO work(memberId, version, messageId) VALUES (?, ?, ?)').run(recipient.id, recipient.version, id);
        }
      }
      if (replyTo) {
        sql(`UPDATE reminders SET state = 'answered', finishedAt = ?, replyId = ?
          WHERE state = 'pending' AND messageId = ? AND targetId = ? AND acceptedTargetVersion = ?
            AND acceptedOwnerVersion = (SELECT version FROM members WHERE id = reminders.ownerId)`)
          .run(createdAt, id, replyTo, actorId, actor.version);
      }
      if (waitReminder) addReminder(actor, { kind: 'wait', messageId: id, ...waitReminder }, createdAt);
      rememberSeen(actor, [seq]);
      if (actorId === HUMAN) refill();
      bump();
      return sendReceipt(actorId, id, waitWarning);
    });
  }

  function updateMember(actor, { mode = actor.mode, nick = actor.nick, paused = Boolean(actor.paused) }) {
    receptionMode(mode);
    requiredText(nick, 'nick');
    const pauseFlag = boolean(paused, 'paused');
    if (mode !== actor.mode || nick !== actor.nick || pauseFlag !== actor.paused) {
      sql('UPDATE members SET mode = ?, nick = ?, paused = ? WHERE id = ?').run(mode, nick, pauseFlag, actor.id);
      bump();
    }
    return memberView(actor.id);
  }

  function phone(actorId, p) {
    return transaction(() => {
      const actor = member(actorId);
      switch (p.action) {
        case 'mode':
          return updateMember(actor, { mode: receptionMode(p.mode) });
        case 'reminders':
          return remindersFor(actorId);
        case 'alarm': {
          const reminder = addReminder(actor, { kind: 'alarm', minutes: p.minutes, note: p.note }, Date.now());
          bump();
          return reminder;
        }
        case 'wait': {
          const origin = message(p.messageId);
          if (origin.authorId !== actorId) throw new RangeError('can only wait on your own message');
          const target = waitTarget(actor, JSON.parse(origin.mentions), p.targetId);
          const existing = sql(`SELECT id FROM reminders
            WHERE ownerId = ? AND messageId = ? AND targetId = ? AND kind = 'wait'
              AND state IN ('pending', 'answered') ORDER BY rowid LIMIT 1`)
            .get(actorId, origin.id, target.id);
          if (existing) return reminderView(existing.id);
          const reminder = addReminder(actor, {
            kind: 'wait', target, messageId: origin.id, minutes: p.minutes, note: p.note,
          }, Date.now());
          bump();
          return reminder;
        }
        case 'cancel': {
          const id = requiredText(p.reminderId, 'reminderId');
          if (!sql('SELECT 1 FROM reminders WHERE id = ? AND ownerId = ?').get(id, actorId)) {
            throw new RangeError('unknown reminder for this member');
          }
          if (sql(`UPDATE reminders SET state = 'cancelled', finishedAt = ?
            WHERE id = ? AND state = 'pending'`).run(Date.now(), id).changes) bump();
          return reminderView(id);
        }
        default:
          throw new RangeError('unknown phone action');
      }
    }, p.action === 'reminders' ? 'BEGIN' : 'BEGIN IMMEDIATE');
  }

  function tick(now = Date.now()) {
    integer(now, 'now');
    return transaction(() => {
      const due = sql(`SELECT r.id, r.ownerId, r.acceptedOwnerVersion, owner.sessionId
        FROM reminders r JOIN members owner ON owner.id = r.ownerId
        LEFT JOIN members target ON target.id = r.targetId
        WHERE r.roomId = ? AND r.state = 'pending' AND r.dueAt <= ? AND NOT ${STALE_REMINDER}
        ORDER BY r.dueAt, r.rowid`).all(ROOM, now);
      for (const { id, ownerId, acceptedOwnerVersion, sessionId } of due) {
        sql("UPDATE reminders SET state = 'fired', finishedAt = ? WHERE id = ?").run(now, id);
        if (ownerId !== HUMAN && sessionId) {
          sql('INSERT INTO work(memberId, version, reminderId) VALUES (?, ?, ?)').run(ownerId, acceptedOwnerVersion, id);
        }
      }
      const cleared = sql(`SELECT r.id, r.memberId, r.memberVersion, r.messageId
        FROM execution_requests r JOIN members a ON a.id=r.memberId AND a.version=r.memberVersion
        LEFT JOIN work w ON w.memberId=r.memberId AND w.messageId=r.messageId
        WHERE a.roomId=? AND a.sessionId IS NOT NULL AND r.status='approved' AND r.notified=0
          AND (w.id IS NULL OR w.state IN ('pending', 'done', 'discarded'))`).all(ROOM);
      for (const task of cleared) {
        sql(`INSERT INTO work(memberId, version, messageId) VALUES (?, ?, ?)
          ON CONFLICT(memberId, messageId) DO UPDATE SET state='pending', batchId=NULL, version=excluded.version`)
          .run(task.memberId, task.memberVersion, task.messageId);
        sql('UPDATE execution_requests SET notified=1 WHERE id=?').run(task.id);
      }
      if (due.length || cleared.length) bump();
      return due.map(({ id }) => reminderView(id));
    });
  }

  function forSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const row = sql(`${MEMBER_VIEW} WHERE m.roomId = ? AND m.sessionId = ?`).get(ROOM, sessionId);
    return row ? memberDto(row) : null;
  }

  function forExternalToken(token) {
    if (typeof token !== 'string' || token.length !== 43 || /[^A-Za-z0-9_-]/.test(token)) return null;
    const row = sql(`${MEMBER_VIEW} JOIN external_credentials c ON c.memberId = m.id
      WHERE m.roomId = ? AND m.bindingType = ? AND m.sessionId IS NULL AND c.tokenHash = ?`)
      .get(ROOM, EXTERNAL_BINDING, tokenHash(token));
    return row ? memberDto(row) : null;
  }

  function nextMemberNumber() {
    return sql('SELECT max(number) + 1 AS number FROM members WHERE roomId = ?').get(ROOM).number;
  }

  function issueExternalToken(memberId) {
    const token = randomBytes(32).toString('base64url');
    sql(`INSERT INTO external_credentials(memberId, tokenHash) VALUES (?, ?)
      ON CONFLICT(memberId) DO UPDATE SET tokenHash = excluded.tokenHash`).run(memberId, tokenHash(token));
    bump();
    return { member: memberView(memberId), token };
  }

  function createExternal({ nick }) {
    requiredText(nick, 'nick');
    return transaction(() => {
      const id = randomUUID();
      sql(`INSERT INTO members(id, roomId, number, nick, bindingType, version)
        VALUES (?, ?, ?, ?, ?, 1)`).run(id, ROOM, nextMemberNumber(), nick, EXTERNAL_BINDING);
      return issueExternalToken(id);
    });
  }

  function externalMember(memberId) {
    const actor = member(memberId);
    if (actor.bindingType !== EXTERNAL_BINDING || actor.sessionId !== null) {
      throw new RangeError('member is not an external member');
    }
    return actor;
  }

  function rotateExternal({ memberId }) {
    return transaction(() => issueExternalToken(externalMember(memberId).id));
  }

  function revokeExternal({ memberId }) {
    return transaction(() => {
      const actor = externalMember(memberId);
      if (sql('DELETE FROM external_credentials WHERE memberId = ?').run(actor.id).changes) {
        sql('DELETE FROM external_connectors WHERE memberId=?').run(actor.id);
        sql("UPDATE external_deliveries SET status='failed' WHERE memberId=? AND status IN ('leased','retry')").run(actor.id);
        sql('UPDATE task_delegations SET revoked=1 WHERE senderId=? OR targetId=?').run(actor.id, actor.id);
        bump();
      }
      return { member: memberView(actor.id) };
    });
  }

  function bind({ sessionId, nick, title, cwd, memberId }) {
    requiredText(sessionId, 'sessionId');
    return transaction(() => {
      const prior = memberId === undefined ? null : member(memberId);
      if (prior?.id === HUMAN) throw new RangeError('the human member cannot bind a session');
      if (prior?.bindingType === EXTERNAL_BINDING) throw new RangeError('an external member cannot bind a session');
      const bound = forSession(sessionId);
      if (bound && bound.id !== prior?.id) throw new RangeError('session is already bound to a member');

      const sameSession = prior?.sessionId === sessionId;
      const nextNick = requiredText(nick === undefined ? prior?.nick : nick, 'nick');
      const nextTitle = optionalText(title === undefined ? (sameSession ? prior.title : '') : title, 'title');
      const nextCwd = optionalText(cwd === undefined ? (sameSession ? prior.cwd : '') : cwd, 'cwd');

      if (!prior) {
        const id = randomUUID();
        const number = nextMemberNumber();
        sql(`INSERT INTO members(id, roomId, number, nick, sessionId, title, cwd, version)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(id, ROOM, number, nextNick, sessionId, nextTitle, nextCwd);
        bump();
        return memberView(id);
      }

      if (!sameSession) {
        sql(`UPDATE batches SET status = 'uncertain', reason = 'binding changed'
          WHERE memberId = ? AND version = ? AND status IN ${HELD}`).run(prior.id, prior.version);
        sql(`UPDATE work SET state = 'uncertain' WHERE memberId = ? AND version = ?
          AND state IN ('pending', 'batched')`).run(prior.id, prior.version);
      }
      if (!sameSession || prior.nick !== nextNick || prior.title !== nextTitle || prior.cwd !== nextCwd) {
        sql('UPDATE members SET sessionId = ?, nick = ?, title = ?, cwd = ?, version = ? WHERE id = ?')
          .run(sessionId, nextNick, nextTitle, nextCwd, prior.version + Number(!sameSession), prior.id);
        bump();
      }
      return memberView(prior.id);
    });
  }

  function confirm(actor, decision) {
    if (decision !== 'retry' && decision !== 'drop') throw new RangeError('decision must be retry or drop');
    const retry = decision === 'retry';
    const now = Date.now();
    let changed = sql(`UPDATE batches SET status = ?, reason = ? WHERE memberId = ? AND status = 'uncertain'`)
      .run(retry ? 'retry' : 'dropped', `confirmed by human: ${decision}`, actor.id).changes;
    changed += retry
      ? sql(`UPDATE work SET state = 'pending', batchId = NULL, version = ?
          WHERE memberId = ? AND state = 'uncertain'`).run(actor.version, actor.id).changes
      : sql("UPDATE work SET state = 'discarded' WHERE memberId = ? AND state = 'uncertain'").run(actor.id).changes;

    const affected = sql(`SELECT id FROM reminders WHERE state = 'pending' AND (
      (ownerId = ? AND acceptedOwnerVersion <> ?) OR (targetId = ? AND acceptedTargetVersion <> ?)
    )`).all(actor.id, actor.version, actor.id, actor.version);
    for (const { id } of affected) {
      if (!retry) {
        sql("UPDATE reminders SET state = 'cancelled', finishedAt = ? WHERE id = ?").run(now, id);
        continue;
      }
      sql(`UPDATE reminders SET
        acceptedOwnerVersion = CASE WHEN ownerId = ? THEN ? ELSE acceptedOwnerVersion END,
        acceptedTargetVersion = CASE WHEN targetId = ? THEN ? ELSE acceptedTargetVersion END
        WHERE id = ?`).run(actor.id, actor.version, actor.id, actor.version, id);
      const reminder = reminderView(id);
      if (reminder.kind === 'wait' && reminder.status === 'pending') {
        const reply = firstReply(reminder.messageId, reminder.targetId);
        if (reply) {
          sql("UPDATE reminders SET state = 'answered', finishedAt = ?, replyId = ? WHERE id = ?")
            .run(now, reply.id, id);
        }
      }
    }
    if (changed || affected.length) bump();
    return memberView(actor.id);
  }

  function executionRequests() {
    return sql(`SELECT r.id, r.memberId, a.nick AS memberNick, r.messageId, m.seq, substr(m.text, 1, 240) AS sourceText, r.summary, r.status, r.createdAt, r.decidedAt
      FROM execution_requests r JOIN messages m ON m.id=r.messageId JOIN members a ON a.id=r.memberId
      WHERE a.roomId=? AND (r.status<>'pending' OR (a.version=r.memberVersion AND
        (a.bindingType<>'external-mcp' OR EXISTS (SELECT 1 FROM external_credentials c WHERE c.memberId=a.id))))
      ORDER BY (r.status='pending') DESC, r.createdAt DESC, r.id LIMIT 100`).all(ROOM);
  }

  function delegationFor(messageId) {
    return sql('SELECT * FROM task_delegations WHERE messageId=?').get(messageId);
  }

  function connected(actor) {
    return Boolean(actor.sessionId || (actor.bindingType === EXTERNAL_BINDING &&
      sql('SELECT 1 FROM external_credentials WHERE memberId=?').get(actor.id)));
  }

  function connectorConfig(actor, adapter) {
    if (actor.bindingType !== EXTERNAL_BINDING || !connected(actor)) return { mode: 'manual', after: 0 };
    if (adapter?.memberId === actor.id) return { mode: 'adapter', after: adapter.after };
    const config = sql('SELECT afterSeq FROM external_connectors WHERE memberId=?').get(actor.id);
    return config ? { mode: 'poll', after: config.afterSeq } : { mode: 'manual', after: 0 };
  }

  function connectorCapabilities(actorId, adapter) {
    const actor = externalMember(actorId);
    const { mode } = connectorConfig(actor, adapter);
    return { version: '1.0', memberId: actor.id,
      capabilities: { messages: true, attachments: true, delegation: mode !== 'manual', inbox: mode === 'poll' },
      delivery: mode };
  }

  function setConnectorMode(actorId, mode, adapter) {
    if (!['manual', 'poll'].includes(mode)) throw new RangeError('Choose manual or poll delivery.');
    return transaction(() => {
      const actor = externalMember(actorId);
      if (!connected(actor)) throw new RangeError('External member credential unavailable.');
      const current = connectorConfig(actor, adapter);
      if (current.mode === 'adapter') throw new RangeError('This member already uses a desktop adapter.');
      if (current.mode !== mode) {
        if (mode === 'poll') {
          sql('INSERT INTO external_connectors(memberId, afterSeq) VALUES (?, ?)').run(actorId, room().latestSeq);
        } else {
          sql('DELETE FROM external_connectors WHERE memberId=?').run(actorId);
          sql('UPDATE task_delegations SET revoked=1 WHERE senderId=? OR targetId=?').run(actorId, actorId);
          sql("UPDATE external_deliveries SET status='failed' WHERE memberId=? AND status IN ('leased','retry')").run(actorId);
        }
        bump();
      }
      return { ...memberView(actorId), connectorMode: mode };
    });
  }

  function checkDelegation(actor, { parentId, targetId, codexBinding: adapter }) {
    const target = member(targetId);
    const source = connectorConfig(actor, adapter);
    const destination = connectorConfig(target, adapter);
    const eligible = actor.id !== target.id && connected(actor) && connected(target) &&
      (actor.sessionId || source.mode !== 'manual') && (target.sessionId || destination.mode !== 'manual') &&
      (source.mode !== 'manual' || destination.mode !== 'manual');
    if (!eligible) {
      throw new RangeError('Delegation requires a connected member with task delivery enabled.');
    }
    const parent = message(parentId);
    const state = executionState(actor, parent);
    const currentRootBinding = parent.authorId !== HUMAN || !actor.sessionId || sql(
      'SELECT 1 FROM work WHERE memberId=? AND messageId=? AND version=?',
    ).get(actor.id, parent.id, actor.version);
    if (!['authorized', 'approved'].includes(state.status) || !currentRootBinding ||
        (source.mode !== 'manual' && parent.seq <= source.after)) {
      throw new RangeError('Delegation requires an authorized task addressed to you.');
    }
    return { parentId, targetId, targetVersion: target.version };
  }

  function delegate(actorId, { messageId, targetId, text, requestId, attachmentIds }, codexBinding) {
    requiredText(messageId, 'messageId');
    requiredText(targetId, 'targetId');
    if (requiredText(text, 'task').length > 8000) throw new RangeError('The delegated task exceeds 8000 characters.');
    return send(actorId, { text, requestId, attachmentIds, replyTo: messageId, mentions: [targetId] },
      { parentId: messageId, targetId, codexBinding });
  }

  function executionState(actor, task) {
    const messageId = task.id;
    let inherited = false;
    while (task.authorId !== HUMAN) {
      const grant = delegationFor(task.id);
      if (!grant || grant.revoked || grant.targetId !== actor.id || grant.targetVersion !== actor.version || !connected(actor)) {
        return { status: 'outside-scope' };
      }
      actor = member(grant.senderId);
      if (actor.version !== grant.senderVersion || !connected(actor)) return { status: 'outside-scope' };
      task = message(grant.parentId);
      inherited = true;
    }
    if (actor.id === HUMAN || task.isAll || !JSON.parse(task.mentions).includes(actor.id)) {
      return { status: 'outside-scope' };
    }
    // DSH work records carry the binding version at the time of the owner's post.
    if (inherited && actor.sessionId && !sql('SELECT 1 FROM work WHERE memberId=? AND messageId=? AND version=?')
      .get(actor.id, task.id, actor.version)) return { status: 'outside-scope' };
    const request = sql('SELECT id, status, summary FROM execution_requests WHERE memberId=? AND memberVersion=? AND messageId=?')
      .get(actor.id, actor.version, task.id);
    const state = request ?? { status: room().executionAuto ? 'authorized' : 'approval-required' };
    if (!inherited) return { ...state, messageId };
    if (!['authorized', 'approved'].includes(state.status)) return { status: 'outside-scope' };
    return { status: state.status, messageId, rootMessageId: task.id, rootSeq: task.seq,
      ...(request && { summary: request.summary }) };
  }

  function execution(actorId, { messageId, summary }) {
    return transaction(() => {
      const actor = member(actorId);
      const task = message(messageId);
      const state = executionState(actor, task);
      if (summary === undefined || state.status !== 'approval-required') return state;
      const detail = requiredText(summary, 'approval summary').trim();
      if (detail.length > 400) throw new RangeError('Approval summary exceeds 400 characters.');
      const id = randomUUID();
      sql(`INSERT INTO execution_requests(id, memberId, memberVersion, messageId, summary, status, createdAt)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).run(id, actor.id, actor.version, messageId, detail, Date.now());
      bump();
      return { id, messageId, summary: detail, status: 'pending' };
    });
  }

  function admin(p) {
    return transaction(() => {
      switch (p.action) {
        case 'execution-policy': {
          const enabled = boolean(p.enabled, 'enabled');
          if (sql('UPDATE rooms SET executionAuto=? WHERE id=? AND executionAuto<>?').run(enabled, ROOM, enabled).changes) bump();
          break;
        }
        case 'execution-decision': {
          if (!['approve', 'deny'].includes(p.decision)) throw new RangeError('Invalid execution decision.');
          const id = requiredText(p.executionId, 'executionId');
          const row = sql('SELECT * FROM execution_requests WHERE id=?').get(id);
          if (!row || row.status !== 'pending' || member(row.memberId).version !== row.memberVersion) throw new RangeError('Approval is no longer pending.');
          const actor = memberView(row.memberId);
          if (actor.bindingType === EXTERNAL_BINDING && !actor.externalConnected) throw new RangeError('External access has been revoked.');
          sql('UPDATE execution_requests SET status=?, decidedAt=? WHERE id=?').run(
            p.decision === 'approve' ? 'approved' : 'denied', Date.now(), id);
          if (p.decision === 'approve') refill();
          bump();
          break;
        }
        case 'pause': {
          const paused = boolean(p.paused, 'paused');
          if (sql('UPDATE rooms SET paused = ? WHERE id = ? AND paused <> ?').run(paused, ROOM, paused).changes) bump();
          break;
        }
        case 'budget': {
          if (p.enabled === undefined && p.limit === undefined) throw new TypeError('enabled or limit is required');
          const current = room();
          const enabled = p.enabled === undefined ? current.budgetEnabled : boolean(p.enabled, 'enabled');
          const limit = p.limit === undefined ? current.budgetLimit : integer(p.limit, 'limit', 1);
          if (enabled !== current.budgetEnabled || limit !== current.budgetLimit) {
            sql('UPDATE rooms SET budgetEnabled = ?, budgetLimit = ? WHERE id = ?').run(enabled, limit, ROOM);
            refill();
            bump();
          }
          break;
        }
        case 'release':
          refill();
          bump();
          break;
        case 'avatar': {
          const who = member(p.memberId);
          if (!Object.hasOwn(p, 'attachmentId')) throw new TypeError('attachmentId is required');
          media.setAvatar(who.id, p.attachmentId);
          bump();
          return memberView(who.id);
        }
        case 'member':
          return updateMember(member(p.memberId), p);
        case 'confirm':
          return confirm(member(p.memberId), p.decision);
        default:
          throw new RangeError('unknown admin action');
      }
      return snapshotFor(member(HUMAN), pageFor(HUMAN, {}));
    });
  }

  function candidates() {
    return sql(`${MEMBER_VIEW} JOIN rooms room ON room.id = m.roomId
      WHERE m.roomId = ? AND room.paused = 0 AND (room.budgetEnabled = 0 OR room.budgetRemaining > 0) AND m.paused = 0
        AND m.sessionId IS NOT NULL
        AND EXISTS (SELECT 1 FROM work w WHERE w.memberId = m.id AND w.version = m.version AND w.state = 'pending')
        AND NOT EXISTS (SELECT 1 FROM batches b WHERE b.sessionId = m.sessionId AND b.status IN ${HELD})
      ORDER BY (SELECT min(w.id) FROM work w WHERE w.memberId = m.id
        AND w.version = m.version AND w.state = 'pending'), m.number`).all(ROOM).map(memberDto);
  }

  function gapsFor(actor, latestSeq, seqs) {
    const spans = sql('SELECT firstSeq, lastSeq FROM seen_ranges WHERE memberId = ?').all(actor.id);
    spans.push(...sequenceRanges(seqs));
    spans.sort((a, b) => a.firstSeq - b.firstSeq);
    const gaps = [];
    let firstSeq = actor.readSeq + 1;
    for (const span of spans) {
      if (span.firstSeq > firstSeq) gaps.push({ firstSeq, lastSeq: span.firstSeq - 1 });
      firstSeq = Math.max(firstSeq, span.lastSeq + 1);
    }
    if (firstSeq <= latestSeq) gaps.push({ firstSeq, lastSeq: latestSeq });
    return gaps;
  }

  function prepare(memberId, { requestId }) {
    requiredText(requestId, 'requestId');
    return transaction(() => {
      const actor = member(memberId);
      const current = room();
      if (!actor.sessionId || actor.paused || current.paused || (current.budgetEnabled && current.budgetRemaining === 0)) return null;
      if (sql('SELECT 1 FROM batches WHERE memberId = ? AND requestId = ?').get(actor.id, requestId)) return null;
      if (sql(`SELECT 1 FROM batches WHERE sessionId = ? AND status IN ${HELD}`).get(actor.sessionId)) return null;

      const triggers = sql(`${MESSAGE_VIEW} WHERE m.id IN (SELECT messageId FROM work WHERE ${READY_WORK})
        ORDER BY m.seq`).all(actor.id, actor.id, actor.version).map(postDto);
      const reminders = sql(`${REMINDER_VIEW} WHERE r.id IN (SELECT reminderId FROM work WHERE ${READY_WORK})
        ORDER BY r.dueAt, r.rowid`).all(actor.id, actor.version).map(toReminder);
      if (!triggers.length && !reminders.length) return null;

      const { messages } = pageFor(actor.id, { limit: CONTEXT_LIMIT });
      const { latestSeq, budgetEpoch } = current;
      const readSeq = actor.readSeq;
      const gaps = gapsFor(actor, latestSeq, [...messages, ...triggers].map(message => message.seq));
      const execution = triggers.map(task => ({ messageId: task.id, ...executionState(actor, {
        ...task, isAll: task.all, mentions: JSON.stringify(task.mentions),
      }) })).filter(task => task.status !== 'outside-scope');
      const feedback = triggers.flatMap(task => {
        if (!task.replyTo || !task.mentions.includes(actor.id)) return [];
        const grant = delegationFor(task.replyTo);
        if (!grant || grant.revoked || grant.senderId !== actor.id || grant.senderVersion !== actor.version ||
            grant.targetId !== task.authorId || member(grant.targetId).version !== grant.targetVersion) return [];
        return [{ messageId: task.id, delegationId: grant.messageId, resumeTaskId: grant.parentId }];
      });
      const payload = { roomId: ROOM, messages, triggers, reminders, latestSeq, readSeq, gaps, execution,
        ...(feedback.length && { feedback }) };
      const id = randomUUID();
      sql(`INSERT INTO batches (id, memberId, sessionId, version, requestId, status, preparedAt, budgetEpoch, payload)
        VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?, ?)`).run(
        id, actor.id, actor.sessionId, actor.version, requestId, Date.now(), budgetEpoch, JSON.stringify(payload),
      );
      sql(`UPDATE work SET batchId = ?, state = 'batched' WHERE ${READY_WORK}`).run(id, actor.id, actor.version);
      if (current.budgetEnabled) sql('UPDATE rooms SET budgetRemaining = budgetRemaining - 1 WHERE id = ?').run(ROOM);
      bump();
      return toBatch(sql('SELECT * FROM batches WHERE id = ?').get(id));
    });
  }

  function canDispatch(id) {
    return transaction(() => {
      const batch = sql('SELECT * FROM batches WHERE id = ?').get(requiredText(id, 'batchId'));
      if (!batch || batch.status !== 'prepared') return false;
      const actor = member(batch.memberId);
      const current = room();
      const cut = JSON.parse(batch.payload).latestSeq;
      const laterPost = current.latestSeq !== cut && sql('SELECT 1 FROM messages WHERE roomId = ? AND seq > ? LIMIT 1').get(ROOM, cut);
      return !current.paused && !actor.paused && actor.sessionId === batch.sessionId && actor.version === batch.version &&
        current.budgetEpoch === batch.budgetEpoch && !laterPost;
    }, 'BEGIN');
  }

  function markBatch(id, status, reason) {
    requiredText(id, 'batchId');
    if (!['queued', 'claimed', 'uncertain', 'retry'].includes(status)) throw new RangeError('unknown batch status');
    if (reason !== undefined) optionalText(reason, 'reason');
    return transaction(() => {
      const batch = sql('SELECT * FROM batches WHERE id = ?').get(id);
      if (!batch) return null;
      if (!['prepared', 'queued', 'uncertain'].includes(batch.status)) return toBatch(batch);
      const actor = member(batch.memberId);
      if (actor.sessionId !== batch.sessionId || actor.version !== batch.version) return toBatch(batch);

      const detail = reason ?? (status === batch.status ? batch.reason : null);
      if (status === batch.status && detail === batch.reason) return toBatch(batch);
      if (status === 'claimed') {
        const { messages, triggers } = JSON.parse(batch.payload);
        rememberSeen(actor, [...messages, ...triggers].map(entry => entry.seq));
        sql("UPDATE work SET state = 'done' WHERE batchId = ?").run(id);
      } else if (status === 'retry') {
        sql("UPDATE work SET state = 'pending', batchId = NULL WHERE batchId = ?").run(id);
        sql('UPDATE rooms SET budgetRemaining = budgetRemaining + 1 WHERE id = ? AND budgetEpoch = ? AND budgetEnabled = 1')
          .run(ROOM, batch.budgetEpoch);
      } else {
        sql('UPDATE work SET state = ? WHERE batchId = ?').run(status === 'queued' ? 'batched' : 'uncertain', id);
      }
      sql('UPDATE batches SET status = ?, reason = ? WHERE id = ?').run(status, detail, id);
      bump();
      return toBatch({ ...batch, status, reason: detail });
    });
  }

  function inflight() {
    return sql(`SELECT * FROM batches WHERE status IN ${HELD} ORDER BY rowid`).all().map(toBatch);
  }

  let closed = false;
  function close() {
    if (closed) return;
    db.close();
    statements.clear();
    closed = true;
  }

  // The dispatcher supplies a proven claim. A retried observation must never associate
  // the same turn with a different batch, even across reloads or a session rebind.
  function trackTurn(batchId, sessionId, turn) {
    integer(turn, 'turn', 1);
    return transaction(() => {
      const eligible = sql(`SELECT 1 FROM batches b JOIN members m ON m.id = b.memberId
        WHERE b.id = ? AND b.sessionId = ? AND b.sessionId = m.sessionId AND b.version = m.version
          AND b.status IN ('prepared','queued','uncertain','claimed')`).get(batchId, sessionId);
      if (!eligible) return false;
      sql('INSERT INTO room_turns(batchId,sessionId,turn) VALUES(?,?,?) ON CONFLICT DO NOTHING')
        .run(batchId, sessionId, turn);
      return Boolean(sql('SELECT 1 FROM room_turns WHERE batchId=? AND sessionId=? AND turn=? AND finished=0')
        .get(batchId, sessionId, turn));
    });
  }

  function pendingTurns() {
    return sql('SELECT batchId,sessionId,turn FROM room_turns WHERE finished=0 ORDER BY rowid').all();
  }

  function finishTurn(sessionId, turn, safeVisibleText) {
    return transaction(() => {
      const batch = sql(`SELECT b.* FROM room_turns t JOIN batches b ON b.id=t.batchId
        WHERE t.sessionId=? AND t.turn=? AND t.finished=0`).get(sessionId, integer(turn, 'turn', 1));
      if (!batch) return null;
      sql('UPDATE room_turns SET finished=1 WHERE batchId=?').run(batch.id);
      const actor = member(batch.memberId);
      if (actor.sessionId !== sessionId || actor.version !== batch.version || !safeVisibleText) return null;
      requiredText(safeVisibleText, 'visible turn error');
      const payload = JSON.parse(batch.payload);
      const triggerIds = [...new Set([...payload.triggers.map(item => item.id ?? item),
        ...payload.reminders.map(item => item.messageId)].filter(Boolean))];
      const id = randomUUID();
      const seq = room().latestSeq + 1;
      sql(`INSERT INTO room_notices(id,roomId,seq,batchId,turn,memberId,memberNick,triggerIds,text,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, ROOM, seq, batch.id, turn, actor.id, actor.nick,
        JSON.stringify(triggerIds), safeVisibleText, Date.now());
      sql('UPDATE rooms SET latestSeq=?, revision=revision+1 WHERE id=?').run(seq, ROOM);
      // System records have a sequence for paging and seen ranges, but no recipient work or wait.
      return noticeDto(sql('SELECT * FROM room_notices WHERE id=?').get(id));
    });
  }

  function findExternalDelivery(recipient, after) {
      const { id: memberId } = recipient;
      const approved = sql(`SELECT m.id, m.seq, r.id AS executionId FROM execution_requests r JOIN messages m ON m.id=r.messageId
        WHERE r.memberId=? AND r.memberVersion=? AND r.status='approved' AND r.notified=0 AND m.seq>?
        ORDER BY r.decidedAt, m.seq LIMIT 1`).get(memberId, recipient.version, after);
      const queued = sql(`SELECT m.id, m.seq, m.authorId, m.replyTo, d.messageId AS delegated,
        r.messageId AS resultOf, r.parentId AS resumeTaskId
        FROM messages m
        LEFT JOIN task_delegations d ON d.messageId = m.id AND d.targetId = ? AND d.targetVersion = ? AND d.revoked = 0
        LEFT JOIN task_delegations r ON r.messageId = m.replyTo AND r.senderId = ? AND r.senderVersion = ?
          AND r.targetId = m.authorId AND r.revoked = 0 AND r.targetVersion = (SELECT version FROM members WHERE id=m.authorId)
        WHERE m.roomId = ? AND m.seq > ? AND m.isAll = 0
          AND (m.authorId = ? OR d.messageId IS NOT NULL OR r.messageId IS NOT NULL)
          AND EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value = ?)
          AND NOT EXISTS (SELECT 1 FROM external_deliveries e WHERE e.memberId=? AND e.messageId=m.id AND e.phase='initial')
          AND NOT EXISTS (SELECT 1 FROM codex_wakes w WHERE w.memberId=? AND w.messageId=m.id)
          AND NOT EXISTS (SELECT 1 FROM messages prior WHERE prior.replyTo = m.id AND prior.authorId = ?)
        ORDER BY m.seq`).iterate(memberId, recipient.version, memberId, recipient.version,
          ROOM, after, HUMAN, memberId, memberId, memberId, memberId);
      if (approved) return approved;
      for (const candidate of queued) {
        const taskId = candidate.delegated ?? candidate.resumeTaskId;
        if (taskId && !['authorized', 'approved'].includes(executionState(recipient, message(taskId)).status)) continue;
        return candidate;
      }
      return null;
  }

  function leaseKey(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw new TypeError('Invalid lease ID.');
    return value;
  }

  function deliveryDto(row) {
    const { id, messageId, kind, resumeTaskId, leaseId, leaseUntil } = row;
    return { delivery: { id, messageId, seq: message(messageId).seq, kind, leaseId, leaseUntil,
      ...(resumeTaskId && { resumeTaskId }) } };
  }

  function claimInbox(actorId, { leaseId }, adapter, now = Date.now()) {
    leaseKey(leaseId);
    return transaction(() => {
      const actor = externalMember(actorId);
      const config = connectorConfig(actor, adapter);
      if (config.mode !== 'poll') throw new RangeError('Polling is unavailable for this member.');
      const prior = sql(`SELECT d.* FROM external_delivery_attempts a JOIN external_deliveries d ON d.id=a.deliveryId
        WHERE a.memberId=? AND a.leaseId=?`).get(actorId, leaseId);
      const current = room();
      if (prior) return prior.leaseId === leaseId && prior.status === 'leased' && prior.leaseUntil > now
        ? deliveryDto(prior) : { delivery: null };
      if (current.paused || actor.paused) return { delivery: null };
      if (sql("SELECT 1 FROM external_deliveries WHERE memberId=? AND status='leased' AND leaseUntil>?").get(actorId, now)) {
        return { delivery: null };
      }
      let delivery;
      for (const retry of sql(`SELECT * FROM external_deliveries WHERE memberId=?
        AND (status='retry' OR (status='leased' AND leaseUntil<=?)) ORDER BY rowid`).iterate(actorId, now)) {
        const taskId = retry.resumeTaskId ?? (retry.kind === 'delegation' ? retry.messageId : null);
        if (taskId && !['authorized','approved'].includes(executionState(actor, message(taskId)).status)) continue;
        delivery = retry;
        break;
      }
      if (delivery) {
        delivery = sql(`UPDATE external_deliveries SET status='leased', leaseId=?, leaseUntil=? WHERE id=? RETURNING *`)
          .get(leaseId, now + 300000, delivery.id);
      } else {
        if (current.budgetEnabled && current.budgetRemaining === 0) return { delivery: null };
        const candidate = findExternalDelivery(actor, config.after);
        if (!candidate) return { delivery: null };
        const kind = candidate.executionId ? 'approval' : candidate.delegated ? 'delegation' : candidate.resultOf ? 'feedback' : 'mention';
        delivery = sql(`INSERT INTO external_deliveries(id, memberId, messageId, phase, kind, resumeTaskId, status, leaseId, leaseUntil)
          VALUES (?,?,?,?,?,?,'leased',?,?) RETURNING *`).get(randomUUID(), actorId, candidate.id,
          candidate.executionId ?? 'initial', kind, kind === 'feedback' ? candidate.resumeTaskId : null, leaseId, now + 300000);
        if (candidate.executionId) sql('UPDATE execution_requests SET notified=1 WHERE id=?').run(candidate.executionId);
        if (current.budgetEnabled) sql('UPDATE rooms SET budgetRemaining=budgetRemaining-1 WHERE id=?').run(ROOM);
      }
      sql('INSERT INTO external_delivery_attempts VALUES (?,?,?)').run(actorId, leaseId, delivery.id);
      bump();
      return deliveryDto(delivery);
    });
  }

  function finishInbox(actorId, { id, leaseId, status, resultMessageId }, adapter, now = Date.now()) {
    leaseKey(leaseId);
    if (!['completed','retry','failed'].includes(status)) throw new TypeError('Invalid delivery status.');
    if (resultMessageId !== undefined && status !== 'completed') throw new TypeError('Only completed deliveries can reference a result.');
    return transaction(() => {
      if (connectorConfig(externalMember(actorId), adapter).mode !== 'poll') throw new RangeError('Polling is unavailable for this member.');
      const row = sql('SELECT * FROM external_deliveries WHERE id=? AND memberId=?').get(requiredText(id, 'id'), actorId);
      if (!row || row.leaseId !== leaseId) throw new RangeError('Delivery lease unavailable.');
      if (row.status === status && row.resultMessageId === (resultMessageId ?? null)) return { id, status };
      if (row.status !== 'leased' || row.leaseUntil <= now) throw new RangeError('Delivery lease expired or settled.');
      if (resultMessageId !== undefined) {
        const result = message(resultMessageId);
        if (result.authorId !== actorId || result.replyTo !== row.messageId) throw new RangeError('Result must be your reply to this task.');
      }
      sql('UPDATE external_deliveries SET status=?, resultMessageId=? WHERE id=?').run(status, resultMessageId ?? null, id);
      bump();
      return { id, status };
    });
  }

  function reserveCodexWake({ memberId, after }) {
    return transaction(() => {
      const current = room();
      if (current.paused || (current.budgetEnabled && current.budgetRemaining === 0)) return null;
      const recipient = sql(`${MEMBER_VIEW} WHERE m.id = ? AND m.roomId = ?`).get(memberId, ROOM);
      if (!recipient || recipient.bindingType !== EXTERNAL_BINDING || !recipient.externalConnected || recipient.paused) return null;
      const post = findExternalDelivery(recipient, after);
      if (!post) return null;
      sql(`INSERT INTO codex_wakes(memberId, messageId, budgetEpoch, charged, status) VALUES(?, ?, ?, ?, 'reserved')
        ON CONFLICT(memberId, messageId) DO UPDATE SET budgetEpoch=excluded.budgetEpoch, charged=excluded.charged, status='reserved'`)
        .run(memberId, post.id, current.budgetEpoch, current.budgetEnabled);
      if (post.executionId) sql('UPDATE execution_requests SET notified=1 WHERE id=?').run(post.executionId);
      if (current.budgetEnabled) sql('UPDATE rooms SET budgetRemaining = budgetRemaining - 1 WHERE id = ?').run(ROOM);
      bump();
      return post;
    });
  }

  function finishCodexWake(memberId, messageId, status) {
    if (!['queued', 'uncertain', 'unavailable', 'queued-wake-unavailable'].includes(status)) throw new RangeError('Unknown Codex wake status');
    transaction(() => {
      const claim = sql(`UPDATE codex_wakes SET status = ? WHERE memberId = ? AND messageId = ? AND status = 'reserved'
        RETURNING budgetEpoch, charged`).get(status, memberId, messageId);
      if (!claim) return;
      if (status === 'unavailable' && claim.charged) {
        sql('UPDATE rooms SET budgetRemaining = budgetRemaining + 1 WHERE id = ? AND budgetEpoch = ? AND budgetEnabled = 1')
          .run(ROOM, claim.budgetEpoch);
      }
      bump();
    });
  }

  return {
    humanId: HUMAN, media, snapshot, forSession, send, delegate, phone, bind, admin, read, seen, react, execution,
    createExternal, rotateExternal, revokeExternal, forExternalToken, reserveCodexWake, finishCodexWake,
    connectorCapabilities, setConnectorMode, claimInbox, finishInbox,
    trackTurn, pendingTurns, finishTurn, candidates, prepare, canDispatch, markBatch, inflight, tick, close,
  };
}
