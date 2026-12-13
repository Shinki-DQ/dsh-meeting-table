// These tools are offered only to an ordinary DSH conversation that owns a
// current room binding. execute() also checks the binding again at invocation.
const text = description => ({ type: 'string', description })
const id = description => text(description)
const integer = description => ({ type: 'integer', description })
const output = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
}

export function registerPhones(ctx, operations) {
  const definitions = new Map()
  const register = (name, description, properties, run, resultOutput = output) => definitions.set(name, {
    name, description,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(Object.entries(properties).map(([key, { needed, ...schema }]) => [key, schema])),
      required: Object.keys(properties).filter(key => properties[key].needed),
    },
    output: resultOutput,
    async execute(input, exec) {
      exec.signal?.throwIfAborted()
      return run(input ?? {}, exec)
    },
  })

  register('meeting_read', 'Read the public meeting table from this session’s bound phone. Returns member and message IDs for mentions, quotes and paging.', {
    after: integer('Read the next page strictly after this room sequence number.'),
    before: integer('Read older messages strictly before this sequence, instead of using after.'),
    limit: integer('Maximum messages to retrieve in one page.'),
  }, (p, { agent }) => operations.session(agent, 'read', p))

  register('meeting_send', 'Publish a public message as this room member. You can leave a mention unanswered.', {
    text: { ...text('Public text. Use an empty string for an attachment-only post.'), needed: true },
    mentions: { type: 'array', items: { type: 'string' }, description: 'If quoting a message that mentioned you, omission mentions its author. Use [] to quote quietly or supply other member IDs to redirect.' },
    attachmentIds: { type: 'array', items: { type: 'string' }, description: 'Optional IDs of attachments already shared in this room.' },
    all: { type: 'boolean', description: 'Mention everyone else currently in the room.' },
    replyTo: id('Room message ID to quote.'),
    requestId: id('For safe retries, supply this ID on the first attempt and reuse it if the outcome is uncertain.'),
    // Let the store handle malformed optional reminders without blocking the message.
    wait: { description: 'Optional reply reminder: {targetId, minutes}. Use the ID of another member mentioned in the message. Minutes defaults to 5. Invalid settings are ignored and reported in waitWarning. Omit for ordinary messages.' },
  }, (p, { agent, callId }) => {
    const { waitWarning, ...message } = operations.session(agent, 'send', { ...p, requestId: p.requestId ?? callId })
    return waitWarning ? { message, waitWarning } : { message }
  })

  register('meeting_delegate', 'Assign part of your authorized meeting task to an external member with task delivery enabled. The delegation quotes your task. Use only for work within the owner’s request.', {
    messageId: { ...id('The authorized task message addressed to you.'), needed: true },
    targetId: { ...id('The meeting member who should do this part.'), needed: true },
    text: { ...text('Public description of the part to delegate and how to return the result.'), needed: true },
    requestId: id('Reuse this ID when retrying the same delegation.'),
    attachmentIds: { type: 'array', items: { type: 'string' }, description: 'Optional IDs of attachments already shared in the room.' },
  }, (p, { agent, callId }) => ({ message: operations.session(agent, 'delegate', { ...p, requestId: p.requestId ?? callId }) }))

  register('meeting_execution', 'Check the execution permission of an owner task or delegated task addressed to this member. Supply a public summary to request approval of an owner task. Only the owner can decide.', {
    messageId: { ...id('ID of the room owner’s task message.'), needed: true },
    summary: text('Optional public description of the exact action to approve. Omit to check existing status.'),
  }, (p, { agent }) => operations.session(agent, 'execution', p))

  register('meeting_attachment', 'Open an image or file explicitly shared in a meeting message. A vision-capable model receives the image.', {
    id: { ...id('Attachment ID from a room message.'), needed: true },
  }, async (p, { agent, signal }) => {
    const { meta, bytes, verifyBinding } = operations.session(agent, 'attachment', p)
    const attachments = ctx.attachments
    const input = { name: meta.name, data: bytes }
    const attachment = meta.kind === 'image'
      ? await attachments.saveImage({ ...input, mediaType: meta.mime })
      : await attachments.saveFile(input)
    signal?.throwIfAborted()
    verifyBinding()
    return { kind: meta.kind, attachment }
  }, {
    schema: output.schema,
    render: (_args, value) => [{ type: value.kind, attachment: value.attachment }],
  })

  register('meeting_phone', 'Manage your own meeting notifications, one-time reminders and seen-by-eyes reactions.', {
    action: { type: 'string', needed: true, enum: ['mode', 'wait', 'alarm', 'cancel', 'reminders', 'eyes'] },
    mode: { type: 'string', enum: ['mention', 'normal', 'all'], description: 'mention: named or everyone; normal: also unaddressed messages; all: every other member’s posts.' },
    messageId: id('For wait: your published message. For eyes: message to react to.'),
    targetId: id('For wait: member mentioned on the original message.'),
    minutes: integer('For wait or alarm: minutes from now.'),
    note: text('Private note for your one-time alarm.'),
    reminderId: id('For cancel: your own reminder ID.'),
    active: { type: 'boolean', description: 'For eyes: true to add or false to remove.' },
  }, (p, { agent }) => ({ result: p.action === 'eyes'
    ? operations.session(agent, 'react', { messageId: p.messageId, active: p.active ?? true })
    : operations.session(agent, 'phone', p) }))

  // DSH 0.3 resolves registry entries for the viewing Agent on each lookup.
  // Reading the binding here keeps add, remove and rebind visible immediately.
  if (typeof ctx.tools.setRoot === 'function') {
    ctx.tools.include({
      get: (name, scope) => operations.isMember(scope) ? definitions.get(name) : undefined,
      getAll: scope => operations.isMember(scope) ? [...definitions.values()] : [],
    })
  } else {
    const options = { when: ({ agent }) => operations.isMember(agent) }
    for (const definition of definitions.values()) ctx.tools.register(definition, options)
  }
}
