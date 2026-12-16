import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStore } from '../store.js';

function setup(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const human = store.humanId;
  const memberA = store.bind({ sessionId: 'memberA', nick: '甲' });
  return { store, human, memberA };
}

function memberIn(room, memberId) {
  const found = room.members.find(member => member.id === memberId);
  assert.ok(found);
  return found;
}

function send(store, authorId, requestId, fields = {}) {
  return store.send(authorId, { text: requestId, requestId, ...fields });
}

test('adds external credentials to a legacy room and persists only the token hash', t => {
  const dir = mkdtempSync(join(tmpdir(), 'meeting-external-'));
  const file = join(dir, 'room.sqlite');
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const store = openStore(file);
    handles.push(store);
    return store;
  };
  const legacy = open();
  const human = legacy.humanId;
  const memberA = legacy.bind({ sessionId: 'legacy-memberA', nick: '甲' });
  const post = send(legacy, human, 'keep', { mentions: [memberA.id] });
  const baseline = legacy.snapshot(human);
  legacy.close();
  const legacyDb = new DatabaseSync(file);
  try { legacyDb.exec('DROP TABLE external_credentials'); } finally { legacyDb.close(); }

  const store = open();
  assert.deepEqual(store.snapshot(human), baseline);
  const { member, token } = store.createExternal({ nick: '外部成员' });
  assert.equal(member.number, memberA.number + 1);
  assert.equal(member.sessionId, null);
  assert.equal(member.bindingType, 'external-mcp');
  assert.equal(member.externalConnected, true);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(store.bind({ sessionId: 'next', nick: '下一位' }).number, member.number + 1);
  assert.equal(store.snapshot(human).messages[0].id, post.id);
  store.close();

  const reopened = open();
  assert.deepEqual(reopened.forExternalToken(token), member);
  assert.equal(reopened.forSession('legacy-memberA').pending, 1);
  const inspect = new DatabaseSync(file, { readOnly: true });
  try {
    const hash = createHash('sha256').update(token).digest('hex');
    const credential = inspect.prepare('SELECT * FROM external_credentials WHERE memberId = ?').get(member.id);
    assert.deepEqual({ ...credential }, { memberId: member.id, tokenHash: hash });
    const publicValues = [reopened.snapshot(human), reopened.read(member.id), reopened.forExternalToken(token), reopened.forSession('legacy-memberA')];
    for (const value of publicValues) {
      const json = JSON.stringify(value);
      assert.equal(json.includes(token), false);
      assert.equal(json.includes(hash), false);
    }
    assert.equal(reopened.forExternalToken(hash), null);
  } finally { inspect.close(); }
});

test('rotates and revokes credentials while preserving actor identity, history and read position', t => {
  const { store, human, memberA } = setup(t);
  const issued = store.createExternal({ nick: '外部成员' });
  const other = store.createExternal({ nick: '另一个客户端' });
  const { id, number, version } = issued.member;
  assert.equal(store.forExternalToken(other.token).id, other.member.id);
  for (const malformed of [null, 1, '', 'x'.repeat(43), `${issued.token}\n`, issued.token + '=']) {
    assert.equal(store.forExternalToken(malformed), null);
  }

  const origin = send(store, human, 'invite', { mentions: [id] });
  const read = store.read(store.forExternalToken(issued.token).id, { limit: 1 });
  assert.equal(read.readSeq, origin.seq);
  assert.equal(read.messages[0].id, origin.id);
  const response = send(store, store.forExternalToken(issued.token).id, 'same-key', {
    authorId: human, memberId: memberA.id, nick: '伪造昵称', replyTo: origin.id,
  });
  assert.equal(response.authorId, id);
  assert.equal(response.number, number);
  assert.equal(response.nick, '外部成员');
  assert.deepEqual(response.mentions, [human]);
  assert.deepEqual(send(store, id, 'same-key', { text: 'replayed' }), response);
  const separate = send(store, store.forExternalToken(other.token).id, 'same-key');
  assert.notEqual(separate.id, response.id);
  assert.equal(separate.authorId, other.member.id);

  const rotated = store.rotateExternal({ memberId: id });
  assert.notEqual(rotated.token, issued.token);
  assert.deepEqual(rotated.member, issued.member);
  assert.equal(store.forExternalToken(issued.token), null);
  assert.equal(store.read(store.forExternalToken(rotated.token).id).messages[0].id, separate.id);
  assert.deepEqual(send(store, store.forExternalToken(rotated.token).id, 'same-key'), response);

  const revoked = store.revokeExternal({ memberId: id });
  assert.deepEqual(revoked, { member: { ...issued.member, externalConnected: false } });
  assert.equal(store.forExternalToken(rotated.token), null);
  assert.equal(store.forExternalToken(other.token).id, other.member.id);
  const snapshot = store.snapshot(human);
  assert.equal(memberIn(snapshot, id).externalConnected, false);
  assert.equal(snapshot.messages.find(message => message.id === response.id).authorId, id);
  assert.deepEqual(store.revokeExternal({ memberId: id }), revoked);
  assert.equal(store.snapshot(human).revision, snapshot.revision);
  assert.throws(() => store.bind({ memberId: id, sessionId: 'foreign', nick: '别名' }), /external member/);
  for (const memberId of [human, memberA.id]) {
    assert.throws(() => store.rotateExternal({ memberId }), /not an external member/);
    assert.throws(() => store.revokeExternal({ memberId }), /not an external member/);
  }

  const reissued = store.rotateExternal({ memberId: id });
  assert.notEqual(reissued.token, rotated.token);
  assert.deepEqual(store.forExternalToken(reissued.token), reissued.member);
  assert.equal(reissued.member.id, id);
  assert.equal(reissued.member.number, number);
  assert.equal(reissued.member.version, version);
  assert.equal(store.read(id).readSeq, separate.seq);
  assert.deepEqual(store.read(id).messages, []);
});

test('external mentions and replies stay visible without creating work for sessionless members', t => {
  const { store, human, memberA } = setup(t);
  const { member, token } = store.createExternal({ nick: '外部成员' });
  const externalId = store.forExternalToken(token).id;
  store.admin({ action: 'member', memberId: externalId, mode: 'all' });

  const addressed = send(store, externalId, '问甲', { mentions: [memberA.id] });
  assert.deepEqual(store.candidates().map(row => row.id), [memberA.id]);
  const batch = store.prepare(memberA.id, { requestId: 'receive-peer' });
  assert.deepEqual(batch.triggers.map(message => message.id), [addressed.id]);
  store.markBatch(batch.id, 'claimed');

  const manualReply = send(store, memberA.id, '答Hy', { replyTo: addressed.id });
  assert.deepEqual(manualReply.mentions, [externalId]);
  const quietReply = send(store, memberA.id, '取消点名', { replyTo: addressed.id, mentions: [] });
  assert.deepEqual(quietReply.mentions, []);
  const unrelatedQuote = send(store, human, '普通引用', { replyTo: addressed.id });
  assert.deepEqual(unrelatedQuote.mentions, []);
  const broadcast = send(store, memberA.id, '广播', { all: true });
  assert.ok(broadcast.mentions.includes(externalId));
  const alarm = store.phone(externalId, { action: 'alarm', minutes: 0 });
  assert.equal(store.tick(alarm.dueAt).find(reminder => reminder.id === alarm.id).status, 'fired');

  store.revokeExternal({ memberId: externalId });
  const explicit = send(store, human, '继续点名', { mentions: [externalId] });
  assert.deepEqual(explicit.mentions, [externalId]);
  const auto = send(store, memberA.id, '继续回原话', { replyTo: addressed.id });
  assert.deepEqual(auto.mentions, [externalId]);
  assert.equal(memberIn(store.snapshot(human), externalId).pending, 0);
  assert.equal(store.prepare(externalId, { requestId: 'no-dispatch' }), null);
  assert.deepEqual(store.candidates(), []);
});
