import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../store.js';

function setup(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const human = store.humanId;
  const lan = store.bind({ sessionId: 'lan', nick: '兰', title: 'KVMem', cwd: 'H:/兰' });
  const ake = store.bind({ sessionId: 'ake', nick: '阿柯', title: 'KVMem', cwd: 'H:/阿柯' });
  return { store, human, lan, ake };
}

function post(store, author, requestId, extra = {}) {
  return store.send(author, { requestId, text: requestId, ...extra });
}

function useFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'meeting-store-'));
  const file = join(dir, 'room.sqlite');
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(file + suffix, { force: true });
    rmdirSync(dir);
  });
  const open = () => {
    const handle = openStore(file);
    handles.push(handle);
    return handle;
  };
  return Object.assign(open, { file });
}

test('upgrading existing member bindings preserves their numbers, messages and pending work', t => {
  const open = useFile(t);
  const original = open();
  const member = original.bind({ sessionId: 'old-lan', nick: '兰' });
  const message = post(original, original.humanId, 'existing', { mentions: [member.id] });
  original.close();
  const legacy = new DatabaseSync(open.file);
  try {
    legacy.exec('ALTER TABLE members DROP COLUMN bindingType; ALTER TABLE messages DROP COLUMN waitWarning;');
  } finally { legacy.close(); }
  const upgraded = open();
  const snapshot = upgraded.snapshot(upgraded.humanId);
  assert.deepEqual(snapshot.members.map(m => [m.number, m.bindingType]), [[1, 'local-user'], [2, 'dsh-session']]);
  assert.equal(upgraded.forSession('old-lan').id, member.id);
  assert.equal(snapshot.members[1].pending, 1);
  assert.equal(snapshot.messages[0].id, message.id);
});

test('seeds main and #01 大雀, then gives each session a stable member number', t => {
  const s = openStore(':memory:');
  t.after(() => s.close());
  const initial = s.snapshot(s.humanId);
  assert.deepEqual(initial, {
    roomId: 'main', title: '会议桌', revision: 0, latestSeq: 0, readSeq: 0, unread: 0, paused: false,
    budget: 4, budgetEnabled: true, budgetLimit: 4, executionAuto: true, executionRequests: [],
    members: [{
      id: s.humanId, number: 1, nick: '大雀', sessionId: null, bindingType: 'local-user', title: '', cwd: '', version: 0,
      mode: 'mention', paused: false, pending: 0, uncertain: 0, avatar: null,
    }],
    messages: [], reminders: [], hasMore: false,
  });
  const lan = s.bind({ sessionId: 'lan', nick: '兰', title: '窗口 A', cwd: 'H:/work' });
  assert.equal(lan.number, 2);
  assert.deepEqual(s.forSession('lan'), lan);
  assert.equal(s.forSession('missing'), null);
  assert.throws(() => s.bind({ sessionId: 'lan', nick: '重复' }), /already bound/);
  assert.throws(() => s.bind({ memberId: s.humanId, sessionId: 'new' }), /human/);
  assert.throws(() => s.snapshot('missing'), /unknown member/);
  const renamed = s.bind({ memberId: lan.id, sessionId: 'lan', nick: '小兰' });
  assert.equal(renamed.version, lan.version);
  assert.equal(renamed.title, lan.title);
  assert.equal(renamed.cwd, lan.cwd);
  assert.equal(s.bind({ sessionId: 'ake', nick: '阿柯' }).number, 3);
});

test('orders posts, dedupes by author/request and freezes all-mentions and quote metadata', t => {
  const { store: s, human, lan, ake } = setup(t);
  const first = post(s, human, 'one', { text: '  保留空格\n@兰', all: true, wait: { targetId: lan.id } });
  assert.equal(first.seq, 1);
  assert.equal(first.number, 1);
  assert.equal(first.text, '  保留空格\n@兰');
  assert.equal(first.authorId, human);
  assert.deepEqual(first.mentions, [lan.id, ake.id]);
  assert.equal(first.all, true);
  assert.equal(Number.isSafeInteger(first.createdAt), true);
  const revision = s.snapshot(human).revision;
  assert.deepEqual(s.send(human, { requestId: 'one', text: 'changed', mentions: ['invalid'] }), first);
  assert.equal(s.snapshot(human).revision, revision);
  assert.equal(s.phone(human, { action: 'reminders' }).length, 1);

  const reply = post(s, lan.id, 'one', { replyTo: first.id, mentions: [ake.id, ake.id] });
  assert.equal(reply.seq, 2);
  assert.notEqual(reply.id, first.id);
  assert.deepEqual(reply.mentions, [ake.id]);
  assert.deepEqual(reply.quote, { id: first.id, seq: 1, nick: '大雀', text: first.text });
  s.admin({ action: 'member', memberId: human, nick: '新昵称' });
  const newMember = s.bind({ sessionId: 'new', nick: '新成员' });
  const snap = s.snapshot(newMember.id);
  assert.deepEqual(snap.messages.map(message => message.nick), ['大雀', '兰']);
  assert.deepEqual(snap.messages[0].mentions, [lan.id, ake.id]);
  assert.equal(snap.messages[1].quote.nick, '大雀');
  assert.equal(newMember.pending, 0);
});

test('matches the three reception modes against structured mentions only', t => {
  const { store: s, human, lan, ake } = setup(t);
  const all = s.bind({ sessionId: 'all', nick: '全收' });
  s.phone(ake.id, { action: 'mode', mode: 'normal' });
  s.admin({ action: 'member', memberId: all.id, mode: 'all' });
  const ordinary = post(s, human, 'ordinary', { text: '正文中的 @兰' });
  const named = post(s, human, 'named', { mentions: [lan.id] });
  const everyone = post(s, human, 'everyone', { all: true });
  const quoted = post(s, ake.id, 'quoted', { replyTo: named.id });
  assert.deepEqual(ordinary.mentions, []);
  assert.deepEqual(quoted.mentions, []);
  assert.deepEqual(s.candidates().map(m => m.id), [ake.id, all.id, lan.id]);

  const toLan = s.prepare(lan.id, { requestId: 'lan-task' });
  const toAke = s.prepare(ake.id, { requestId: 'ake-task' });
  const toAll = s.prepare(all.id, { requestId: 'all-task' });
  assert.deepEqual(toLan.triggers.map(message => message.seq), [named.seq, everyone.seq]);
  assert.deepEqual(toAke.triggers.map(message => message.seq), [ordinary.seq, everyone.seq]);
  assert.deepEqual(toAll.triggers.map(message => message.seq), [ordinary.seq, named.seq, everyone.seq, quoted.seq]);
  assert.deepEqual(toLan.messages.map(message => message.seq), [1, 2, 3, 4]);
  assert.deepEqual(s.candidates(), []);
});

test('paginates without changing read state and joins out-of-order reads across gaps', t => {
  const { store: s, human, lan } = setup(t);
  for (let i = 1; i <= 6; i++) post(s, human, `m${i}`);
  const tail = s.snapshot(lan.id, { limit: 2 });
  assert.deepEqual(tail.messages.map(m => m.seq), [5, 6]);
  assert.equal(tail.hasMore, true);
  assert.deepEqual(s.snapshot(lan.id, { before: 5, limit: 2 }).messages.map(m => m.seq), [3, 4]);
  assert.deepEqual(s.snapshot(lan.id, { after: 1, before: 5, limit: 2 }).messages.map(m => m.seq), [2, 3]);
  assert.deepEqual(s.snapshot(lan.id, { after: 6 }).messages, []);
  assert.equal(s.snapshot(lan.id).revision, tail.revision);
  assert.equal(s.snapshot(lan.id).readSeq, 0);

  assert.equal(s.seen(lan.id, 6), 0);
  assert.equal(s.snapshot(lan.id).unread, 5);
  const partial = s.read(lan.id, { after: 2, limit: 2 });
  assert.deepEqual(partial.messages.map(m => m.seq), [3, 4]);
  assert.equal(partial.readSeq, 0);
  assert.equal(s.read(lan.id, { limit: 2 }).readSeq, 4);
  assert.equal(s.seen(lan.id, 5), 6);
  assert.equal(s.snapshot(lan.id).unread, 0);
  assert.throws(() => s.seen(lan.id, 7), /group tail/);

  post(s, human, 'unread');
  post(s, lan.id, 'my own message');
  assert.equal(s.snapshot(lan.id).readSeq, 6);
  assert.equal(s.snapshot(lan.id).unread, 1);
  assert.equal(s.seen(lan.id, 7), 8);
});

test('reserves a frozen batch at the latest group tail and claim preserves skipped gaps', t => {
  const { store: s, human, lan } = setup(t);
  const first = post(s, human, 'trigger 1', { mentions: [lan.id] });
  for (let i = 2; i <= 25; i++) post(s, human, `context ${i}`);
  const last = post(s, human, 'trigger 2', { mentions: [lan.id] });
  const interruption = post(s, human, 'one more thing');
  const batch = s.prepare(lan.id, { requestId: 'one' });
  assert.equal(batch.status, 'prepared');
  assert.equal(batch.roomId, 'main');
  assert.equal(batch.sessionId, lan.sessionId);
  assert.equal(batch.version, lan.version);
  assert.deepEqual(batch.triggers.map(m => m.id), [first.id, last.id]);
  assert.equal(batch.messages.at(-1).id, interruption.id);
  assert.equal(batch.messages[0].seq, 8);
  assert.deepEqual(batch.gaps, [{ firstSeq: 2, lastSeq: 7 }]);
  assert.equal(batch.latestSeq, 27);
  assert.equal(s.canDispatch(batch.id), true);
  assert.equal(s.prepare(lan.id, { requestId: 'one' }), null);
  assert.equal(s.prepare(lan.id, { requestId: 'two' }), null);
  assert.equal(s.snapshot(lan.id).readSeq, 0);
  assert.deepEqual(s.inflight(), [batch]);

  assert.equal(s.markBatch(batch.id, 'queued').status, 'queued');
  const next = post(s, human, 'a new wake', { mentions: [lan.id] });
  assert.equal(s.inflight()[0].latestSeq, 27);
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.markBatch(batch.id, 'claimed').status, 'claimed');
  const claimed = s.snapshot(lan.id);
  assert.equal(claimed.readSeq, 1);
  assert.equal(claimed.unread, 7);
  assert.equal(s.markBatch(batch.id, 'queued').status, 'claimed');
  assert.equal(s.snapshot(lan.id).revision, claimed.revision);
  assert.deepEqual(s.inflight(), []);
  assert.equal(s.read(lan.id, { limit: 6 }).readSeq, 27);
  assert.deepEqual(s.prepare(lan.id, { requestId: 'two' }).triggers.map(m => m.id), [next.id]);
});

test('persists room and member pauses and stops after four automatic starts', t => {
  const open = useFile(t);
  let s = open();
  const human = s.humanId;
  const a = s.bind({ sessionId: 'a', nick: 'A' });
  const b = s.bind({ sessionId: 'b', nick: 'B' });
  const kickoff = post(s, human, 'kickoff', { mentions: [a.id] });
  s.admin({ action: 'pause', paused: true });
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.prepare(a.id, { requestId: 'paused' }), null);
  assert.equal(s.snapshot(human).members[1].pending, 1);
  s.close();

  s = open();
  assert.equal(s.snapshot(human).paused, true);
  s.admin({ action: 'release' });
  assert.equal(s.snapshot(human).paused, true);
  s.admin({ action: 'pause', paused: false });
  s.admin({ action: 'member', memberId: a.id, paused: true });
  assert.deepEqual(s.candidates(), []);
  s.admin({ action: 'member', memberId: a.id, paused: false });
  for (let i = 0; i < 4; i++) {
    const [recipient, other] = i % 2 === 0 ? [a, b] : [b, a];
    assert.deepEqual(s.candidates().map(m => m.id), [recipient.id]);
    const batch = s.prepare(recipient.id, { requestId: `run-${i}` });
    s.markBatch(batch.id, 'claimed');
    post(s, recipient.id, `pass-${i}`, { mentions: [other.id] });
  }
  assert.equal(s.snapshot(human).budget, 0);
  assert.equal(post(s, human, 'kickoff').id, kickoff.id);
  assert.equal(s.snapshot(human).budget, 0);
  s.close();
  s = open();
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.prepare(a.id, { requestId: 'fifth' }), null);
  s.admin({ action: 'release' });
  assert.equal(s.snapshot(human).budget, 4);
  assert.ok(s.prepare(a.id, { requestId: 'fifth' }));
  post(s, human, 'new human turn');
  assert.equal(s.snapshot(human).budget, 4);
});

test('migrates the fixed limit without reopening an exhausted queue', t => {
  const open = useFile(t);
  const original = open();
  const member = original.bind({ sessionId: 'lan', nick: '兰' });
  const pending = post(original, original.humanId, 'keep this', { mentions: [member.id] });
  original.close();
  const legacy = new DatabaseSync(open.file);
  try {
    legacy.exec(`ALTER TABLE rooms DROP COLUMN budgetEnabled;
      ALTER TABLE rooms DROP COLUMN budgetLimit;
      ALTER TABLE rooms DROP COLUMN budgetRemaining;
      ALTER TABLE rooms ADD COLUMN budget INTEGER NOT NULL DEFAULT 0 CHECK (budget BETWEEN 0 AND 4);`);
  } finally { legacy.close(); }
  const s = open();
  const room = s.snapshot(s.humanId);
  assert.equal(room.budgetEnabled, true);
  assert.equal(room.budgetLimit, 4);
  assert.equal(room.budget, 0);
  assert.equal(room.messages[0].id, pending.id);
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.forSession(member.sessionId).pending, 1);
});

test('switching restrictions and applying a larger limit persists across reopen and respects pause', t => {
  const open = useFile(t);
  let s = open();
  const member = s.bind({ sessionId: 'a', nick: 'A' });
  const human = s.humanId;
  const state = () => {
    const { budget, budgetEnabled, budgetLimit, paused } = s.snapshot(human);
    return [budget, budgetEnabled, budgetLimit, paused];
  };
  s.admin({ action: 'budget', limit: 9 });
  assert.deepEqual(state(), [9, true, 9, false]);
  post(s, human, 'kickoff', { mentions: [member.id] });
  const old = s.prepare(member.id, { requestId: 'old' });
  assert.deepEqual(state(), [8, true, 9, false]);
  s.admin({ action: 'budget', enabled: false });
  assert.equal(s.canDispatch(old.id), false);
  s.markBatch(old.id, 'retry');
  assert.deepEqual(state(), [9, false, 9, false]);
  const free = s.prepare(member.id, { requestId: 'free' });
  assert.equal(s.canDispatch(free.id), true);
  s.markBatch(free.id, 'retry');
  assert.deepEqual(state(), [9, false, 9, false]);
  s.admin({ action: 'pause', paused: true });
  s.admin({ action: 'budget', limit: 12 });
  s.close();
  s = open();
  assert.deepEqual(state(), [12, false, 12, true]);
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.prepare(member.id, { requestId: 'paused' }), null);
  s.admin({ action: 'budget', enabled: true });
  assert.deepEqual(state(), [12, true, 12, true]);
  s.admin({ action: 'pause', paused: false });
  const resumed = s.prepare(member.id, { requestId: 'resumed' });
  assert.equal(s.canDispatch(resumed.id), true);
  assert.deepEqual(state(), [11, true, 12, false]);
  assert.throws(() => s.admin({ action: 'budget', enabled: false, limit: 0 }), /limit/);
  assert.deepEqual(state(), [11, true, 12, false]);
  assert.equal(s.admin({ action: 'release' }).budget, 12);
  assert.equal(s.canDispatch(resumed.id), false);
  s.markBatch(resumed.id, 'retry');
  assert.equal(s.prepare(member.id, { requestId: 'after-release' }).status, 'prepared');
  post(s, human, 'new human turn');
  assert.deepEqual(state(), [12, true, 12, false]);
});

test('rechecks pause, group tail and budget before submission and refunds a definite retry only once', t => {
  const { store: s, human, lan, ake } = setup(t);
  post(s, human, 'wake', { mentions: [lan.id] });
  const first = s.prepare(lan.id, { requestId: 'first' });
  s.admin({ action: 'pause', paused: true });
  assert.equal(s.canDispatch(first.id), false);
  assert.equal(s.markBatch(first.id, 'retry', 'never submitted').status, 'retry');
  assert.equal(s.markBatch(first.id, 'retry').status, 'retry');
  assert.equal(s.snapshot(human).budget, 4);
  s.admin({ action: 'pause', paused: false });

  const second = s.prepare(lan.id, { requestId: 'second' });
  post(s, ake.id, 'context changed');
  assert.equal(s.canDispatch(second.id), false);
  s.markBatch(second.id, 'retry');
  assert.equal(s.snapshot(human).budget, 4);
  const third = s.prepare(lan.id, { requestId: 'third' });
  s.admin({ action: 'release' });
  assert.equal(s.canDispatch(third.id), false);
  s.markBatch(third.id, 'retry');
  assert.equal(s.snapshot(human).budget, 4);
  assert.equal(s.forSession(lan.sessionId).pending, 1);
});

test('sends despite invalid optional waits and only a matching quote settles a valid wait', t => {
  const { store: s, human, lan, ake } = setup(t);
  const invalid = [
    [{ targetId: '', minutes: 0 }, 'invalidWaitTarget'],
    [{}, 'invalidWaitTarget'],
    ['bad shape', 'invalidWaitTarget'],
    [{ targetId: 'unknown' }, 'invalidWaitTarget'],
    [{ targetId: ake.id }, 'invalidWaitTarget'],
    [{ targetId: lan.id, minutes: -1 }, 'invalidWaitMinutes'],
    [{ targetId: lan.id, minutes: '5' }, 'invalidWaitMinutes'],
    [{ targetId: lan.id, minutes: Number.MAX_SAFE_INTEGER }, 'invalidWaitMinutes'],
  ];
  for (const [index, [wait, warning]] of invalid.entries()) {
    const requestId = `bad-wait-${index}`;
    const sent = post(s, human, requestId, { mentions: [lan.id], wait });
    assert.equal(sent.seq, index + 1);
    assert.equal(sent.waitWarning, warning);
    const retry = post(s, human, requestId, { mentions: [lan.id], wait });
    assert.equal(retry.id, sent.id);
    assert.equal(retry.waitWarning, warning);
  }
  const before = s.snapshot(human);
  assert.equal(before.messages.length, invalid.length);
  assert.deepEqual(before.reminders, []);
  assert.equal(s.forSession(lan.sessionId).pending, invalid.length);
  assert.ok(before.messages.every(message => !Object.hasOwn(message, 'waitWarning')));
  assert.throws(() => post(s, human, 'bad-quote', { replyTo: 'missing', wait: {} }), /unknown message/);
  assert.deepEqual(s.snapshot(human), before);
  const m = post(s, human, 'valid-wait', { mentions: [lan.id], wait: { targetId: lan.id, minutes: 0 } });
  assert.equal(m.seq, invalid.length + 1);
  assert.equal(m.waitWarning, undefined);
  const [wait] = s.phone(human, { action: 'reminders' });
  assert.equal(wait.status, 'pending');
  assert.equal(wait.dueAt, m.createdAt);
  const receipt = s.react(lan.id, { messageId: m.id, active: true });
  assert.equal(receipt.eyes, 1);
  assert.equal(receipt.reacted, true);
  const afterReaction = s.snapshot(human);
  assert.equal(afterReaction.messages[0].reacted, false);
  assert.equal(afterReaction.reminders[0].status, 'pending');
  s.react(lan.id, { messageId: m.id, active: true });
  assert.equal(s.snapshot(human).revision, afterReaction.revision);
  assert.equal(s.react(lan.id, { messageId: m.id, active: false }).eyes, 0);

  post(s, lan.id, 'ordinary response');
  post(s, ake.id, 'wrong author quotes', { replyTo: m.id });
  assert.equal(s.snapshot(human).reminders[0].status, 'pending');
  assert.throws(() => s.phone(lan.id, { action: 'wait', messageId: m.id, targetId: lan.id }), /own message/);
  const reply = post(s, lan.id, 'matching quote', { replyTo: m.id });
  assert.deepEqual(s.tick(wait.dueAt), []);
  assert.equal(s.snapshot(human).reminders[0].replyId, reply.id);
  const again = s.phone(human, { action: 'wait', messageId: m.id, targetId: lan.id });
  assert.equal(again.status, 'answered');
  assert.equal(again.id, wait.id);
  assert.deepEqual(s.phone(lan.id, { action: 'reminders' }), []);
});

test('tick settles once across restart and queues nonhuman alarms through the normal pause and budget rules', t => {
  const open = useFile(t);
  let s = open();
  const human = s.humanId;
  const lan = s.bind({ sessionId: 'lan', nick: '兰' });
  const m = post(s, human, 'question', { mentions: [lan.id], wait: { targetId: lan.id, minutes: 0 } });
  const [wait] = s.snapshot(human).reminders;
  const alarm = s.phone(lan.id, { action: 'alarm', minutes: 1, note: '私有提醒' });
  const cancelled = s.phone(lan.id, { action: 'alarm', minutes: 0 });
  assert.throws(() => s.phone(human, { action: 'cancel', reminderId: alarm.id }), /unknown reminder/);
  assert.equal(s.phone(lan.id, { action: 'cancel', reminderId: cancelled.id }).status, 'cancelled');
  s.admin({ action: 'pause', paused: true });
  assert.deepEqual(s.tick(wait.dueAt - 1), []);
  assert.deepEqual(s.tick(wait.dueAt).map(r => r.id), [wait.id]);
  post(s, lan.id, 'arrived after timeout', { replyTo: m.id });
  assert.equal(s.snapshot(human).reminders[0].status, 'fired');
  assert.deepEqual(s.tick(alarm.dueAt).map(r => r.id), [alarm.id]);
  assert.deepEqual(s.candidates(), []);
  s.close();

  s = open();
  assert.deepEqual(s.tick(alarm.dueAt + 500), []);
  assert.deepEqual(s.snapshot(human).reminders.map(r => r.id), [wait.id]);
  s.admin({ action: 'pause', paused: false });
  const batch = s.prepare(lan.id, { requestId: 'deliver alarm' });
  assert.deepEqual(batch.reminders.map(r => [r.id, r.note]), [[alarm.id, '私有提醒']]);
  assert.equal(s.snapshot(human).budget, 3);
  s.markBatch(batch.id, 'claimed');
  assert.equal(s.prepare(lan.id, { requestId: 'again' }), null);
});

test('rebind quarantines old work and affected timers without handing them to the new session', t => {
  const { store: s, human, lan, ake } = setup(t);
  const oldMessage = post(s, human, 'old', { mentions: [lan.id], wait: { targetId: lan.id, minutes: 1 } });
  const oldBatch = s.prepare(lan.id, { requestId: 'old-batch' });
  s.markBatch(oldBatch.id, 'queued');
  const alarm = s.phone(lan.id, { action: 'alarm', minutes: 1 });
  const backlog = post(s, ake.id, 'another old wake', { mentions: [lan.id] });
  const replacement = s.bind({ memberId: lan.id, sessionId: 'new-lan', nick: '小兰' });
  assert.equal(replacement.id, lan.id);
  assert.equal(replacement.number, lan.number);
  assert.equal(replacement.version, lan.version + 1);
  assert.equal(replacement.pending, 0);
  assert.equal(replacement.uncertain, 4);
  assert.equal(s.forSession(lan.sessionId), null);
  assert.deepEqual(s.inflight().map(b => [b.sessionId, b.version, b.status]), [['lan', lan.version, 'uncertain']]);
  assert.equal(s.markBatch(oldBatch.id, 'claimed').status, 'uncertain');
  assert.equal(s.snapshot(lan.id).readSeq, 0);
  assert.equal(s.snapshot(human).reminders[0].status, 'uncertain');
  assert.deepEqual(s.tick(alarm.dueAt + 1), []);
  assert.deepEqual(s.candidates(), []);

  const fresh = post(s, human, 'new binding wake', { mentions: [lan.id] });
  const rejoin = s.prepare(lan.id, { requestId: 'new-batch' });
  assert.equal(rejoin.sessionId, replacement.sessionId);
  assert.deepEqual(rejoin.triggers.map(m => m.id), [fresh.id]);
  s.markBatch(rejoin.id, 'claimed');
  const approved = s.admin({ action: 'confirm', memberId: lan.id, decision: 'retry' });
  assert.equal(approved.pending, 2);
  assert.equal(approved.uncertain, 0);
  assert.equal(s.snapshot(human).reminders[0].targetVersion, lan.version);
  assert.equal(s.snapshot(lan.id).reminders[0].ownerVersion, lan.version);
  assert.equal(s.snapshot(human).reminders[0].status, 'pending');
  const timed = s.tick(alarm.dueAt + 1);
  assert.equal(timed.length, 2);
  const replay = s.prepare(lan.id, { requestId: 'confirmed-batch' });
  assert.deepEqual(replay.triggers.map(m => m.id), [oldMessage.id, backlog.id]);
  assert.deepEqual(replay.reminders.map(r => r.id), [alarm.id]);
  assert.equal(s.snapshot(human).budget, 2);
});

test('a wait frozen for two changed bindings requires confirmation for both', t => {
  const { store: s, lan, ake } = setup(t);
  const question = post(s, lan.id, 'a question', {
    mentions: [ake.id], wait: { targetId: ake.id, minutes: 0 },
  });
  const [wait] = s.snapshot(lan.id).reminders;
  s.bind({ memberId: lan.id, sessionId: 'new-lan' });
  s.bind({ memberId: ake.id, sessionId: 'new-ake' });
  const answer = post(s, ake.id, 'a reply from the new binding', { replyTo: question.id });
  s.admin({ action: 'confirm', memberId: lan.id, decision: 'retry' });
  assert.equal(s.snapshot(lan.id).reminders[0].status, 'uncertain');
  assert.deepEqual(s.tick(wait.dueAt), []);
  s.admin({ action: 'confirm', memberId: ake.id, decision: 'retry' });
  assert.equal(s.snapshot(lan.id).reminders[0].replyId, answer.id);
  assert.deepEqual(s.tick(wait.dueAt), []);
});

test('reassigning a session keeps its old inbox lock until the old batch is confirmed', t => {
  const { store: s, human, lan } = setup(t);
  const old = post(s, human, 'old destination', { mentions: [lan.id] });
  const batch = s.prepare(lan.id, { requestId: 'old' });
  s.markBatch(batch.id, 'queued');
  s.bind({ memberId: lan.id, sessionId: 'lan-replacement' });
  const reassigned = s.bind({ sessionId: lan.sessionId, nick: '新成员' });
  const fresh = post(s, human, 'new member', { mentions: [reassigned.id] });
  assert.deepEqual(s.candidates(), []);
  assert.equal(s.prepare(reassigned.id, { requestId: 'new' }), null);
  const result = s.admin({ action: 'confirm', memberId: lan.id, decision: 'drop' });
  assert.equal(result.uncertain, 0);
  assert.equal(s.snapshot(lan.id).messages[0].id, old.id);
  assert.deepEqual(s.prepare(reassigned.id, { requestId: 'new' }).triggers.map(m => m.id), [fresh.id]);
});

test('recovery exposes prepared and queued batches as uncertain and never replays known claims', t => {
  const open = useFile(t);
  let s = open();
  const human = s.humanId;
  const a = s.bind({ sessionId: 'a', nick: 'A' });
  const b = s.bind({ sessionId: 'b', nick: 'B' });
  const c = s.bind({ sessionId: 'c', nick: 'C' });
  const d = s.bind({ sessionId: 'd', nick: 'D' });
  const first = post(s, human, 'all', { all: true });
  const known = s.prepare(a.id, { requestId: 'known' });
  s.markBatch(known.id, 'claimed');
  const queued = s.prepare(b.id, { requestId: 'queued' });
  s.markBatch(queued.id, 'queued');
  const prepared = s.prepare(c.id, { requestId: 'prepared' });
  const ambiguous = s.prepare(d.id, { requestId: 'ambiguous' });
  s.markBatch(ambiguous.id, 'uncertain', 'inbox response lost');
  s.close();

  s = open();
  assert.deepEqual(s.inflight().map(b => [b.id, b.status]), [
    [queued.id, 'uncertain'], [prepared.id, 'uncertain'], [ambiguous.id, 'uncertain'],
  ]);
  assert.equal(s.snapshot(a.id).readSeq, first.seq);
  assert.equal(s.snapshot(b.id).readSeq, 0);
  assert.equal(s.forSession(b.sessionId).uncertain, 1);
  assert.equal(s.prepare(c.id, { requestId: 'prepared' }), null);
  assert.equal(s.inflight()[1].requestId, prepared.requestId);
  assert.deepEqual(s.candidates(), []);

  assert.equal(s.markBatch(queued.id, 'queued').status, 'queued');
  assert.equal(s.markBatch(queued.id, 'claimed').status, 'claimed');
  assert.equal(s.markBatch(prepared.id, 'retry', 'no inbox item was created').status, 'retry');
  const cleared = s.admin({ action: 'confirm', memberId: d.id, decision: 'drop' });
  assert.equal(cleared.uncertain, 0);
  assert.deepEqual(s.inflight(), []);
  assert.equal(s.snapshot(b.id).readSeq, first.seq);
  assert.equal(s.snapshot(d.id).readSeq, 0);
  assert.equal(s.snapshot(human).budget, 1);
  assert.deepEqual(s.candidates().map(m => m.id), [c.id]);
  assert.deepEqual(s.prepare(c.id, { requestId: 'definite-retry' }).triggers.map(m => m.id), [first.id]);
});

test('reservations and message deduplication are shared between SQLite connections', t => {
  const open = useFile(t);
  const one = open();
  const two = open();
  const lan = one.bind({ sessionId: 'lan', nick: '兰' });
  const first = post(one, one.humanId, 'message', { mentions: [lan.id] });
  assert.deepEqual(post(two, two.humanId, 'message'), first);
  const batch = one.prepare(lan.id, { requestId: 'a' });
  assert.ok(batch);
  assert.equal(two.prepare(lan.id, { requestId: 'b' }), null);
  assert.deepEqual(two.inflight(), [batch]);
  assert.equal(two.snapshot(two.humanId).budget, 3);
  two.markBatch(batch.id, 'claimed');
  assert.equal(one.snapshot(lan.id).readSeq, first.seq);
});
