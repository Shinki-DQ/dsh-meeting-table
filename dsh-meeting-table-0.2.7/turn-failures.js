const BATCH = 1
const PRIVATE = 2
const CONTEXT = 3

export const isTurn = value => Number.isSafeInteger(value) && value > 0

/**
 * Fold the rc.5 inbox and turn boundaries. An unmarked, pure removal inside
 * an open turn is a claim, even if pre-step fails before user/message.
 * Inherited entries occupy inbox positions but cannot prove our admission.
 * Keep only input classifications, never message content.
 */
export function meetingLogProof(observation, matches, expectedTurn) {
  const inbox = { 'next-turn': [], 'next-step': [] }
  const classify = (message, own) => {
    if (own && matches(message)) return BATCH
    return message?.source?.kind === 'runtime-context' ? CONTEXT : PRIVATE
  }
  let open
  let admitted = false
  let state = null
  let claimTurn
  let final

  function consume(kind) {
    if (kind === BATCH) {
      state = 'claimed'
      claimTurn = open?.turn
      if (open) open.claimed = true
    } else if (kind === PRIVATE && open) {
      open.mixed = true
    }
  }

  for (const [index, event] of observation.events.entries()) {
    const own = index >= observation.inheritedEventCount
    const { type, data } = event
    switch (type) {
      case 'turn/start':
        open = own && isTurn(data.turn) ? { turn: data.turn, claimed: false, mixed: false } : undefined
        break
      case 'turn/end':
        if (own && open && open.turn === data.turn) {
          const outcome = { end: event, claimed: open.claimed, mixed: open.mixed }
          if (data.turn === expectedTurn) return outcome
          if (open.claimed) final = outcome
        }
        open = undefined
        break
      case 'user/message':
        if (own) {
          const kind = classify(data, own)
          consume(kind)
          admitted ||= kind === BATCH
        }
        break
      case 'agent/inbox/spliced': {
        if (data.target !== 'next-turn' && data.target !== 'next-step') break
        const inserted = data.inserted.map(message => classify(message, own))
        const removed = inbox[data.target].splice(data.start, data.removedCount ?? 0, ...inserted)
        if (!own) break
        if (open && data.outcome === undefined && inserted.length === 0) {
          for (const kind of removed) consume(kind)
        } else if (!admitted && removed.includes(BATCH)) {
          state = 'discarded'
        }
        break
      }
    }
  }
  if (!admitted && (inbox['next-turn'].includes(BATCH) || inbox['next-step'].includes(BATCH))) state = 'queued'
  return state === 'claimed' ? {
    state, turn: claimTurn, final: final?.end.data.turn === claimTurn ? final : undefined,
  } : { state }
}

// rc.5 Chat's TurnErrorItem replaces these messages in the Chinese UI.
// The Host has no per-window renderer locale. This room uses Chinese notices.
const DISPLAY_MESSAGES = new Map([
  ['AUTH', 'API 密钥无效'],
  ['ACCOUNT_SIGN_IN_REQUIRED', '请先登录 DeepSeek，并确认请求地址支持账号认证。'],
  ['QUOTA', '当前请求的额度已用尽'],
  ['ACCOUNT_QUOTA', '当前请求的额度已用尽'],
])
const MASK = '[已遮盖]'
const MAX_DIAGNOSTIC = 32_768

const SECRET_KEYS = new Set([
  'key', 'auth', 'bearer', 'basic', 'pwd', 'pass', 'sig', 'sas', 'jwt', 'token', 'secret', 'signature',
  'sessionid', 'samlresponse', 'clientassertion', '密钥', '密码', '口令', '令牌', '凭据',
])
const SECRET_SUFFIX = /(?:api(?:keys?|tokens?)|(?:access|refresh|auth|oauth|bearer|id|session|security|csrf|xsrf|secret)token|password|passwd|passphrase|credentials?|(?:private|signing|access|secret|subscription)key|accesskeyid|clientsecret|(?:amz|goog)signature)(?:id|value|[0-9]+)?$/
const SECRET_HEADER = /^(?:(?:proxy)?authorization|cookie|setcookie)$/
const PRIVATE_FIELDS = new Set([
  'messages', 'choices', 'content', 'payload', 'body', 'raw', 'rawbody', 'rawpayload', 'rawdata',
  'usermessage', 'usercontent', 'reasoningcontent', 'chainofthought', 'thought', 'thoughts',
  'stack', 'stacktrace', 'traceback', '请求体', '响应体', '原始响应', '堆栈', '私聊输入', '思考',
])
const PRIVATE_FIELD = /^(?:(?:user|private|request|system)?(?:input|prompt)(?:text|data)?|(?:model)?(?:reasoning|thinking)(?:content|text)?|(?:raw)?(?:http)?(?:request|response)(?:body|text|payload|data|raw|headers)?|debug(?:info|payload|dump))$/
const FIELD = /(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|(?<![\p{L}\p{N}_.%$-])[\p{L}\p{N}_.%$-]{1,128}(?:[ \t]+(?:key|token|secret|password|passphrase|input|prompt|message|response|request|body|text|trace|data|chain|payload)){0,3})[ \t]*[:=：＝]/giu
// Provider prose can echo a credential that has no recognizable token prefix.
// Parse these labels alongside structured fields so an enclosing private value wins.
const CREDENTIAL_LABEL = /(?:\b(?:(?:[a-z][a-z\d]{0,31}[-_])?api[-_ \t]*(?:key|token)s?|(?:(?:access|refresh|auth|session|security|bearer)[-_ \t]*)?tokens?|(?:private|signing|access|secret|subscription)[-_ \t]*keys?|(?:client[-_ \t]*)?secret|passwords?|passphrases?|credentials?)\b|密钥|密鑰|秘钥|密码|口令|令牌|凭据)/
const PRIVATE_LABEL = /(?:\b(?:(?:raw|original)[ \t]+(?:(?:provider|upstream|server|http)[ \t]+)?(?:request|response)(?:[ \t]+(?:body|payload|data|text))?(?:[ \t]+from[ \t]+(?:the[ \t]+)?(?:provider|upstream|server|backend))?|(?:request|response)[ \t]+(?:body|payload)|private[ \t]+(?:chat|input|message)(?:[ \t]+(?:input|content|message|transcript))?)\b|(?:私聊(?:输入|内容|消息|记录)?|原始(?:请求|响应|回包)(?:体|内容)?|请求体|响应体)(?:如下)?)/
const ASSIGNMENT = /[ \t]*[:=：＝]/
const COPULA = /(?:[ \t]+(?:is|was|are|were)\b|[ \t]*[为是])[ \t]*[:=：＝]?/
const QUOTED_VALUE = /(?=[ \t]+["'\x60]|[ \t]*[“‘「『]|(?<=[\p{Script=Han}])["'\x60])/
const ECHOED = /[ \t]+(?:(?:you|we)[ \t]+)?(?:provided|supplied|sent|used)\b/
const BARE_ECHO = /(?=[ \t]+(?!(?:is|was|are|were|by|for|to|in|via|with|and|or)\b|[为是])[^\s.?!,;:。？！；，：])/
const quotedLabel = ({ source }) => '(?:' + source + '|"' + source + '"|' + "'" + source + "'|“" + source + '”)'
const DIAGNOSTIC_FIELD = new RegExp([
  `(?<private>${quotedLabel(PRIVATE_LABEL)})(?:${ASSIGNMENT.source}|${COPULA.source}|${QUOTED_VALUE.source})`,
  `(?<credential>${quotedLabel(CREDENTIAL_LABEL)})(?<echoed>${ECHOED.source})?(?:${ASSIGNMENT.source}|(?<copula>${COPULA.source})|${QUOTED_VALUE.source})`,
  `(?<rejected>\\b(?:incorrect|invalid|wrong|rejected)[ \\t]+${CREDENTIAL_LABEL.source}${ECHOED.source})${BARE_ECHO.source}`,
  FIELD.source,
].join('|'), 'iu')
const CREDENTIAL_STATUS = /^(?:invalid|incorrect|missing|required|expired|revoked|disabled|malformed|(?:invalid|missing) or (?:invalid|missing)|not (?:provided|configured|set|found|valid|recognized|authorized)|(?:无效|不正确|错误)(?:的)?|缺失|未(?:设置|配置|提供)|已(?:过期|撤销))$/iu
const URL = /(?:\b[a-z][a-z\d+.-]*:)?\/\/[^\s<>"\x60\\]+/gi
const TOKEN = /\b(?:sk-(?:proj-)?[\w-]{8,}|gh[pousr]_[\w]{8,}|github_pat_[\w]{8,}|glpat-[\w-]{12,}|(?:npm|hf)_[\w-]{12,}|xox[baprs]-[\w-]{8,}|(?:[sr]k_(?:test|live)|whsec)_[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g
const AUTH_VALUE = /\b(?:Bearer|Basic)[ \t\r\n]+[\w.~+/=-]+/i

function decodeComponent(text) {
  for (let depth = 0; depth < 3 && text.includes('%'); depth++) {
    try {
      const decoded = decodeURIComponent(text.replace(/\+/g, ' '))
      if (decoded === text) break
      text = decoded
    } catch {
      break
    }
  }
  return text
}

function keyName(label) {
  if (label.startsWith('"')) {
    try { label = JSON.parse(label) } catch { label = label.slice(1, -1) }
  } else if (label.startsWith("'")) {
    label = label.slice(1, -1)
  }
  return decodeComponent(label).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
}

function isSecret(key) {
  return SECRET_KEYS.has(key) || SECRET_SUFFIX.test(key) || SECRET_HEADER.test(key)
}

function isPrivateField(key) {
  return PRIVATE_FIELDS.has(key) || PRIVATE_FIELD.test(key)
}

function redactUrls(text) {
  return text.replace(URL, url => {
    const suffix = /[),}\]']+$/.exec(url)?.[0] ?? ''
    if (suffix) url = url.slice(0, -suffix.length)
    const authority = url.indexOf('//') + 2
    const path = url.slice(authority).search(/[/?#]/)
    const limit = path < 0 ? url.length : authority + path
    const at = url.lastIndexOf('@', limit - 1)
    if (at >= authority) url = url.slice(0, authority) + MASK + url.slice(at)
    const safe = url.replace(/([?&#;])([^?&#;=]+)=([^&#;]*)/g, (entry, separator, key, value) => {
      const name = keyName(key)
      const decoded = decodeComponent(value)
      if (isSecret(name) || isPrivateField(name)
        || (decoded !== value && (AUTH_VALUE.test(decoded) || redactFields(decoded) !== decoded
          || decoded.replace(TOKEN, MASK) !== decoded || /\/\/[^/?#]*@/.test(decoded)))) {
        return separator + key + '=' + MASK
      }
      return entry
    })
    return safe + suffix
  })
}

const QUOTES = new Map([['"', '"'], ["'", "'"], ['\x60', '\x60'], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']])
const quoteOpener = (text, start) => text[start] === '\x60' ? /^\x60+/.exec(text.slice(start))[0] : text[start]

function quoteEnd(text, start) {
  const opener = quoteOpener(text, start)
  const closer = opener[0] === '\x60' ? opener : QUOTES.get(opener)
  for (let i = start + opener.length; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text.startsWith(closer, i)) return i + closer.length
  }
  return -1
}

function containerEnd(text, start) {
  const nesting = []
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (QUOTES.has(char)) {
      const end = quoteEnd(text, i)
      if (end < 0) return -1
      i = end - 1
    } else if (char === '{' || char === '[') {
      nesting.push(char === '{' ? '}' : ']')
    } else if (char === '}' || char === ']') {
      if (nesting.pop() !== char) return -1
      if (!nesting.length) return i + 1
    }
  }
  return -1
}

function plainValueEnd(text, labelStart, start, multiline, wholeLine, prose = false) {
  const lineStart = text.lastIndexOf('\n', labelStart - 1) + 1
  const indent = text.slice(lineStart).match(/^[ \t]*/)[0].length
  const rest = text.slice(start)
  const firstLine = rest.match(/^[^\r\n]*/)[0]
  const block = multiline || /^[|>][+-]?[ \t]*$/u.test(firstLine)
  let end = start + firstLine.length

  if (!block && !wholeLine) {
    const separator = (prose
      ? /[}\]](?=$|[ \t,}\]])|[ \t]+(?=(?:status(?:[ -]?code)?|request[-_]?id|state|api[-_]?key|token|password|secret)\s*[:=])/i
      : /[}\]](?=$|[ \t,}\]])|[&,;][ \t]*(?=[\w.-]+\s*[:=])|[ \t]+(?=[\w.-]+\s*=)/).exec(firstLine)
    const punctuation = prose && /[。！？；，]|[.!?](?=$|[ \t]+\S)|[,;](?=[ \t]+\S)/.exec(firstLine)
    const boundary = Math.min(separator?.index ?? Infinity, punctuation?.index ?? Infinity)
    if (boundary < Infinity) return start + boundary
  }
  // YAML block scalars, folded headers, and indented continuations.
  for (const line of text.slice(end).matchAll(/\r?\n([ \t]*)([^\r\n]*)/g)) {
    if (line[2] && line[1].length <= indent) {
      if (!block || /^[\w."'%-]+\s*[:=]/u.test(line[2])) break
    }
    if (line[2]) end = start + firstLine.length + line.index + line[0].length
  }
  return end
}

function redactFields(text) {
  let result = ''
  let cursor = 0
  const pattern = new RegExp(DIAGNOSTIC_FIELD, 'giu')
  for (let match; (match = pattern.exec(text));) {
    const { private: privateLabel, credential, rejected, echoed, copula } = match.groups
    const prose = Boolean(rejected || echoed || copula)
    const key = privateLabel || credential || rejected ? '' : keyName(match[0].slice(0, -1).trim())
    const privateField = Boolean(privateLabel) || isPrivateField(key)
    if (!privateField && !credential && !rejected && !isSecret(key)) continue
    const afterLabel = match.index + match[0].length
    const space = text.slice(afterLabel).match(/^\s*/u)[0]
    const start = afterLabel + space.length
    if (start === text.length) continue

    const opener = text[start]
    let end
    let mask = MASK
    if (QUOTES.has(opener)) {
      const quotedEnd = quoteEnd(text, start)
      end = quotedEnd < 0 ? text.length : quotedEnd
      if (quotedEnd >= 0) {
        const delimiter = quoteOpener(text, start)
        mask = delimiter + MASK + text.slice(end - delimiter.length, end)
      }
    } else if (opener === '{' || opener === '[') {
      const closed = containerEnd(text, start)
      end = closed < 0 ? text.length : closed
      // A bare credential can contain braces or brackets. Treat a closing
      // delimiter followed immediately by more value text as part of it.
      if (end < text.length && !/[\s,;#&)'"`}\]。！？；，]/u.test(text[end])
        && !/^[.!?](?=\s|$)/.test(text.slice(end))) {
        end = Math.max(end, plainValueEnd(text, match.index, start, false, true))
      }
    } else if (privateField) {
      end = text.length // No clear boundary around an unstructured diagnostic dump.
    } else {
      end = plainValueEnd(text, match.index, start, /[\r\n]/.test(space), SECRET_HEADER.test(key), prose)
      if (end === start
        || (copula && !/[:=：＝]$/.test(copula) && CREDENTIAL_STATUS.test(text.slice(start, end).trim()))) continue
    }
    result += text.slice(cursor, start) + mask
    cursor = end
    pattern.lastIndex = end
  }
  return result + text.slice(cursor)
}

function hideIncompleteFragment(text) {
  const fragments = /[{["\x60“‘「『]|(?<![\p{L}\p{N}])'|[:=：＝][ \t]*[|>][+-]?[ \t]*(?=\r?$)/gmu
  for (let match; (match = fragments.exec(text));) {
    const opener = match[0][0]
    const start = match.index
    if (opener === '{' || opener === '[' || QUOTES.has(opener)) {
      const end = QUOTES.has(opener) ? quoteEnd(text, start) : containerEnd(text, start)
      // The size boundary is not proof that an opaque multiline value ended.
      if (end < 0) return text.slice(0, start) + MASK
      fragments.lastIndex = end
    } else {
      const body = start + match[0].length
      const end = plainValueEnd(text, start, body, true, true)
      if (!text.slice(end).trim()) return text.slice(0, body) + '\n' + MASK
      fragments.lastIndex = end
    }
  }
  return text
}

function redactDiagnostic(text, depth = 0) {
  if (depth > 4) return MASK
  const rawSuffix = /(?:^|(?<=\n))[ \t]*(?:at[ \t]+[^\r\n]+:\d+:\d+\)?[ \t]*(?=\r?\n|$)|traceback \(most recent call last\)|stack trace\b|data:[ \t]*\{)|<(?:!doctype[ \t]+html|html\b|think\b|analysis\b)/im.exec(text)
  if (rawSuffix) text = text.slice(0, rawSuffix.index) + MASK
  const responseBody = /\b(?:HTTP\/[\d.]+[ \t]+)?[45]\d\d(?:[ \t]+[A-Za-z][A-Za-z \t]{0,64})?[: -]?\s*(?=[{\[]\s*["{\[])/i.exec(text)
  if (responseBody) text = text.slice(0, responseBody.index + responseBody[0].length) + MASK
  // Sanitize diagnostic strings independently of the surrounding JSON fields.
  if (text.includes('"')) {
    text = text.replace(/"(?:[^"\\]|\\[\s\S])*"/g, literal => {
      if (!literal.includes('\\') && !DIAGNOSTIC_FIELD.test(literal.slice(1, -1))) return literal
      try {
        const decoded = JSON.parse(literal)
        const safe = redactDiagnostic(decoded, depth + 1)
        return safe === decoded ? literal : JSON.stringify(safe)
      } catch {
        return MASK
      }
    })
  }
  text = text.replace(/-----BEGIN [\w -]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [\w -]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, MASK)
  return redactFields(redactUrls(text))
    .replace(/\b(Bearer|Basic)([ \t\r\n]+)[\w.~+/=-]+(?:\r?\n[ \t]+[\w.~+/=-]+(?=\r?\n|$))*/gi, '$1$2' + MASK)
    .replace(TOKEN, MASK)
}

/** Read only Chat's terminal diagnostic, never its event's other properties. */
export function visibleTurnFailure(end) {
  const reason = end?.type === 'turn/end' ? end.data?.reason : undefined
  // User/parent/sign-out cancellations and repaired interruptions are stops.
  if (reason?.kind !== 'error') return null
  const { code, message } = reason.error ?? {}
  if (code === 'ABORTED' || code === 'ACCOUNT_SIGNED_OUT' || code === 'INTERRUPTED') return null
  if (DISPLAY_MESSAGES.has(code)) return DISPLAY_MESSAGES.get(code)
  // A confirmed failure still gets a notice if the visible detail cannot safely be projected.
  if (typeof message !== 'string' || !message.trim()) return '此轮最终失败，详细信息请在成员会话中查看。'
  if (message.length > MAX_DIAGNOSTIC) {
    const cut = message.lastIndexOf('\n', MAX_DIAGNOSTIC)
    const prefix = cut > 0 ? redactDiagnostic(hideIncompleteFragment(message.slice(0, cut))) + '\n' : ''
    return prefix + '［报错原文较长，完整内容请在成员会话中查看。］'
  }
  return redactDiagnostic(message)
}
