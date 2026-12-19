import { expect, it } from 'vitest'
import { MAX_CONTEXT_MODEL_ID_CHARS } from '../../../../shared/agent-session/conversation-context/agent-session-context-usage'
import { agentJournalItemKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { AGENT_SESSION_TURN_NOTICE_PRESENTATION } from '../../../../shared/agent-session/journal/agent-session-turn-notice'
import type {
  AgentJournalRowAttribution,
  AgentJournalStatusItem
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { structuredAgentSessionStatusBlock } from '../../../../shared/agent-session/view/structured-agent-session-status-block'
import {
  nativeChatTurnFold,
  nativeChatTurnFoldRow
} from '../../../../shared/native-chat/transcript/folding/native-chat-turn-fold'
import { nativeChatNoticeLook } from '../../../../shared/native-chat/transcript/notices/native-chat-notice'
import { CODEX_JOURNAL_ADMITTED } from './codex-structured-journal-contracts'
import { MAX_CODEX_GENERIC_ROWS_PER_TURN } from './codex-structured-journal-limits'
import { createCodexJournalTranslator } from './codex-structured-journal-translation'
import { CodexTurnFailures } from './codex-turn-failures'

it('keeps a reply whose item id a provider reuses in a later turn as its own row', () => {
  const rows = new Map<string, unknown>()
  const translator = createCodexJournalTranslator({
    sink: {
      appendItem: (identity, body) => rows.set(agentJournalItemKey(identity), body),
      appendTombstone: () => {},
      publish: () => {}
    }
  })
  const send = (method: string, params: Record<string, unknown>): void => {
    translator.handle({ type: 'notification', sessionId: 's', threadId: 't', method, params })
  }
  for (const [turnId, text] of [
    ['turn-a', 'first answer'],
    ['turn-b', 'second answer']
  ]) {
    const item = { type: 'agentMessage', id: 'msg_0', text: '' }
    const user = { type: 'userMessage', id: `user-${turnId}`, content: [] }
    send('turn/started', { threadId: 't', turn: { id: turnId } })
    send('item/completed', { threadId: 't', turnId, item: user })
    send('item/started', { threadId: 't', turnId, item })
    send('item/agentMessage/delta', { threadId: 't', turnId, itemId: 'msg_0', delta: text })
    send('item/completed', { threadId: 't', turnId, item: { ...item, text } })
    send('turn/completed', { threadId: 't', turn: { id: turnId, status: 'completed' } })
  }
  translator.flush()

  const bodyJson = (key: string): string | undefined => JSON.stringify(rows.get(key))
  // Ordinal 1 follows the user echo, matching how history import numbers each turn.
  expect([...rows.keys()]).toEqual(['codex:t:turn-a:1', 'codex:t:turn-b:1'])
  expect(bodyJson('codex:t:turn-a:1')).toContain('first answer')
  expect(bodyJson('codex:t:turn-b:1')).toContain('second answer')
})

it('journals Codex throttles as provider unavailability and quota errors as usage limits', () => {
  const rows: AgentJournalStatusItem[] = []
  const failures = new CodexTurnFailures({
    activeTurn: () => null,
    append: (_threadId, _payload, frame) => {
      rows.push(frame.body)
      return CODEX_JOURNAL_ADMITTED
    }
  })
  failures.observe('notification:account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      secondary: { usedPercent: 78, windowDurationMins: 10080, resetsAt: null }
    }
  })

  const errors = [
    {
      message: 'exceeded retry limit, last status: 429 Too Many Requests',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }
    },
    { message: 'Slow down', codexErrorInfo: 'rateLimitExceeded' },
    { message: 'You’ve hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' }
  ]
  const threadId = 'thread'
  for (const [index, error] of errors.entries()) {
    const payload = {
      threadId,
      turnId: `turn-${index}`,
      willRetry: false,
      error: { ...error, additionalDetails: null }
    }
    failures.appendTerminal('notification:error', payload, payload, threadId)
  }

  expect(rows.map((row) => row.failure?.kind)).toEqual([
    'providerUnavailable',
    'providerUnavailable',
    'usageLimitReached'
  ])
})

it('journals a Codex model switch in its turn, recognizes it as a notice, and keeps it unfolded', () => {
  const rows: { body: AgentJournalStatusItem; attribution?: AgentJournalRowAttribution }[] = []
  const statusTexts: string[] = []
  const translator = createCodexJournalTranslator({
    sessionId: 'session',
    primaryThreadId: () => 'thread',
    sink: {
      appendItem: (_identity, body, options) => {
        if (body.kind !== 'status') {
          return
        }
        statusTexts.push(body.text)
        if (body.providerFrame?.kind === 'notification:model/rerouted') {
          rows.push({ body, attribution: options })
        }
      },
      appendTombstone: () => {},
      publish: () => {}
    }
  })
  translator.handle({
    type: 'notification',
    sessionId: 'session',
    threadId: 'thread',
    method: 'turn/started',
    params: { threadId: 'thread', turn: { id: 'turn-1' } }
  })
  // Fill the per-turn generic row counter first so reroute notices prove they bypass the cap.
  for (let index = 0; index < MAX_CODEX_GENERIC_ROWS_PER_TURN; index += 1) {
    translator.handle({
      type: 'notification',
      sessionId: 'session',
      threadId: 'thread',
      method: 'warning',
      params: { threadId: 'thread', turnId: 'turn-1', message: `Warning ${index + 1}` }
    })
  }
  for (const params of [
    {
      threadId: 'thread',
      turnId: 'turn-1',
      fromModel: 'gpt-6.2-astra',
      toModel: 'gpt-6.2-sol',
      reason: 'highRiskCyberActivity'
    },
    {
      threadId: 'thread',
      turnId: 'turn-1',
      fromModel: 'gpt-6.2-astra',
      toModel: '',
      reason: 'highRiskCyberActivity'
    },
    {
      threadId: 'thread',
      turnId: 'turn-1',
      fromModel: 'gpt-6.2-astra',
      toModel: 'gpt-6.2-astra',
      reason: 'highRiskCyberActivity'
    },
    {
      threadId: 'thread',
      turnId: 'turn-1',
      fromModel: 'gpt-6.2-astra',
      toModel: 'x'.repeat(MAX_CONTEXT_MODEL_ID_CHARS + 1),
      reason: 'highRiskCyberActivity'
    }
  ]) {
    translator.handle({
      type: 'notification',
      sessionId: 'session',
      threadId: 'thread',
      method: 'model/rerouted',
      params
    })
  }
  translator.handle({
    type: 'notification',
    sessionId: 'session',
    threadId: 'thread',
    method: 'custom/fallback',
    params: { threadId: 'thread', turnId: 'turn-1', message: 'Fallback notice' }
  })
  translator.flush()

  expect(rows).toHaveLength(1)
  expect(statusTexts).not.toContain('Fallback notice')
  expect(statusTexts).toContain('1 more provider notification not shown for this turn')
  const [{ body, attribution }] = rows
  expect(body).toEqual(
    expect.objectContaining({
      text: 'Codex switched models: GPT 6.2 Astra → GPT 6.2 Sol.',
      tone: 'notice',
      presentation: AGENT_SESSION_TURN_NOTICE_PRESENTATION
    })
  )
  expect(attribution?.turnScope).toEqual({
    kind: 'turn',
    turnItemId: 'legacy:codex:session:turn-lifecycle%3Aturn-1'
  })

  const block = structuredAgentSessionStatusBlock(body, attribution?.turnScope)
  expect(nativeChatNoticeLook(block)).toEqual({
    kind: 'model-fallback',
    provider: 'codex',
    from: 'gpt-6.2-astra',
    to: 'gpt-6.2-sol'
  })

  const fold = nativeChatTurnFold({
    rows: [
      nativeChatTurnFoldRow(
        {
          id: 'u1',
          role: 'user',
          blocks: [{ type: 'text', text: 'check this' }],
          timestamp: null,
          source: 'transcript'
        },
        'turn-1',
        undefined
      ),
      nativeChatTurnFoldRow(
        { id: 's1', role: 'system', blocks: [block], timestamp: null, source: 'transcript' },
        'turn-1',
        undefined
      ),
      nativeChatTurnFoldRow(
        {
          id: 'a1',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Done.' }],
          timestamp: null,
          source: 'transcript'
        },
        'turn-1',
        undefined
      )
    ],
    settledTurnKeys: new Set(['turn-1']),
    expandedTurnKeys: new Set()
  })
  expect(fold.foldedRows.has(1)).toBe(false)
})

function retryRecorder() {
  const rows = new Map<string, unknown>()
  const tombstones: string[] = []
  let rejectTombstone = false
  const translator = createCodexJournalTranslator({
    primaryThreadId: () => 't',
    sink: {
      appendItem: (identity, body) => rows.set(agentJournalItemKey(identity), body),
      appendTombstone: (identity) => {
        const key = agentJournalItemKey(identity)
        tombstones.push(key)
        rows.delete(key)
      },
      tryAppendTombstone: (identity) => {
        if (rejectTombstone) {
          return { accepted: false, reason: 'backpressure' }
        }
        const key = agentJournalItemKey(identity)
        tombstones.push(key)
        rows.delete(key)
        return { accepted: true }
      },
      publish: () => {}
    }
  })
  const send = (method: string, params: Record<string, unknown>, threadId = 't') =>
    translator.handle({ type: 'notification', sessionId: 's', threadId, method, params })
  const assistantKeys = () => [...rows.keys()].filter((key) => key.startsWith('codex:'))
  const rowText = (key: string) => {
    const body = rows.get(key)
    return typeof body === 'object' && body !== null ? JSON.stringify(body) : ''
  }
  return {
    rows,
    tombstones,
    translator,
    send,
    assistantKeys,
    rowText,
    setRejectTombstone: (value: boolean) => {
      rejectTombstone = value
    }
  }
}

const RETRY_ERROR = {
  turnId: 'turn-1',
  willRetry: true,
  error: {
    message: 'Reconnecting... 1/5',
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    additionalDetails: 'stream disconnected before completion'
  }
}

it('discards persisted and buffered partial drafts across explicit Codex retries and reuses ordinals', () => {
  const rec = retryRecorder()
  rec.send('turn/started', { threadId: 't', turn: { id: 'turn-1' } })
  rec.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'userMessage', id: 'user-1', content: [] }
  })
  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'commentary', text: '' }
  })
  rec.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'commentary', text: 'Checking files.' }
  })
  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-retry-1', text: '' }
  })
  rec.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-1',
    itemId: 'msg-retry-1',
    delta: 'Partial persisted draft'
  })
  rec.translator.flush()
  rec.send('error', RETRY_ERROR)
  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-retry-2', text: '' }
  })
  rec.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-1',
    itemId: 'msg-retry-2',
    delta: 'Partial buffered draft'
  })
  rec.send('error', RETRY_ERROR)
  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-final', text: '' }
  })
  rec.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-1',
    itemId: 'msg-final',
    delta: 'Final answer'
  })
  rec.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-final', text: 'Final answer' }
  })
  rec.send('turn/completed', { threadId: 't', turn: { id: 'turn-1', status: 'completed' } })
  rec.translator.flush()

  expect(rec.assistantKeys()).toEqual(['codex:t:turn-1:1', 'codex:t:turn-1:2'])
  expect(rec.rowText('codex:t:turn-1:1')).toContain('Checking files.')
  expect(rec.rowText('codex:t:turn-1:2')).toContain('Final answer')
  expect(rec.rowText('codex:t:turn-1:2')).not.toContain('Partial')
  expect(rec.tombstones).toEqual(['codex:t:turn-1:2'])
})

it('discards an uncompleted draft when a silent retry starts via item/started or delta only', () => {
  for (const mode of ['started', 'delta-only'] as const) {
    const rec = retryRecorder()
    rec.send('turn/started', { threadId: 't', turn: { id: 'turn-1' } })
    rec.send('item/completed', {
      threadId: 't',
      turnId: 'turn-1',
      item: { type: 'userMessage', id: 'user-1', content: [] }
    })
    rec.send('item/started', {
      threadId: 't',
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg-a', text: '' }
    })
    rec.send('item/agentMessage/delta', {
      threadId: 't',
      turnId: 'turn-1',
      itemId: 'msg-a',
      delta: 'Abandoned draft'
    })
    rec.translator.flush()
    if (mode === 'started') {
      rec.send('item/started', {
        threadId: 't',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-b', text: '' }
      })
    }
    rec.send('item/agentMessage/delta', {
      threadId: 't',
      turnId: 'turn-1',
      itemId: 'msg-b',
      delta: 'Replacement answer'
    })
    rec.send('item/completed', {
      threadId: 't',
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg-b', text: 'Replacement answer' }
    })
    rec.send('turn/completed', { threadId: 't', turn: { id: 'turn-1', status: 'completed' } })
    rec.translator.flush()

    expect(rec.assistantKeys()).toEqual(['codex:t:turn-1:1'])
    expect(rec.rowText('codex:t:turn-1:1')).toContain('Replacement answer')
    expect(rec.tombstones).toEqual(['codex:t:turn-1:1'])
  }
})

it('preserves interrupted partial replies, running commands, and other threads on retry', () => {
  const stopped = retryRecorder()
  stopped.send('turn/started', { threadId: 't', turn: { id: 'turn-stop' } })
  stopped.send('item/completed', {
    threadId: 't',
    turnId: 'turn-stop',
    item: { type: 'userMessage', id: 'u-stop', content: [] }
  })
  stopped.send('item/started', {
    threadId: 't',
    turnId: 'turn-stop',
    item: { type: 'agentMessage', id: 'msg-stop', text: '' }
  })
  stopped.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-stop',
    itemId: 'msg-stop',
    delta: 'Stopped partial reply'
  })
  stopped.translator.flush()
  stopped.send('turn/completed', {
    threadId: 't',
    turn: { id: 'turn-stop', status: 'interrupted' }
  })
  stopped.translator.flush()

  expect(stopped.assistantKeys()).toEqual(['codex:t:turn-stop:1'])
  expect(stopped.rowText('codex:t:turn-stop:1')).toContain('Stopped partial reply')
  expect(stopped.tombstones).toEqual([])

  const scoped = retryRecorder()
  scoped.send('turn/started', { threadId: 't', turn: { id: 'turn-1' } })
  scoped.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'userMessage', id: 'u-1', content: [] }
  })
  scoped.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'commandExecution', id: 'cmd-1', command: 'echo hi', status: 'inProgress' }
  })
  scoped.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'root-draft', text: '' }
  })
  scoped.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-1',
    itemId: 'root-draft',
    delta: 'Root draft'
  })
  scoped.send('turn/started', { threadId: 'child', turn: { id: 'turn-c' } }, 'child')
  scoped.send(
    'item/started',
    {
      threadId: 'child',
      turnId: 'turn-c',
      item: { type: 'agentMessage', id: 'child-msg', text: '' }
    },
    'child'
  )
  scoped.send(
    'item/agentMessage/delta',
    { threadId: 'child', turnId: 'turn-c', itemId: 'child-msg', delta: 'Child reply' },
    'child'
  )
  scoped.translator.flush()
  scoped.send('error', RETRY_ERROR)

  expect(scoped.tombstones).toEqual(['codex:t:turn-1:1'])
  expect(scoped.rows.has('orca:codex-item%3At%3Acmd-1')).toBe(true)
  expect(scoped.rowText('codex:child:turn-c:0')).toContain('Child reply')
})

it('keeps the draft intact when retry tombstoning hits backpressure and retries cleanly', () => {
  const rec = retryRecorder()
  rec.send('turn/started', { threadId: 't', turn: { id: 'turn-1' } })
  rec.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'userMessage', id: 'user-1', content: [] }
  })
  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-a', text: '' }
  })
  rec.send('item/agentMessage/delta', {
    threadId: 't',
    turnId: 'turn-1',
    itemId: 'msg-a',
    delta: 'Draft before backpressure'
  })
  rec.translator.flush()

  rec.setRejectTombstone(true)
  expect(rec.send('error', RETRY_ERROR)).toEqual({ accepted: false, reason: 'backpressure' })
  expect(rec.rowText('codex:t:turn-1:1')).toContain('Draft before backpressure')
  expect(rec.tombstones).toEqual([])

  rec.setRejectTombstone(false)
  expect(rec.send('error', RETRY_ERROR)).toEqual({ accepted: true })
  expect(rec.tombstones).toEqual(['codex:t:turn-1:1'])

  rec.send('item/started', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-b', text: '' }
  })
  rec.send('item/completed', {
    threadId: 't',
    turnId: 'turn-1',
    item: { type: 'agentMessage', id: 'msg-b', text: 'Retry succeeded' }
  })
  rec.send('turn/completed', { threadId: 't', turn: { id: 'turn-1', status: 'completed' } })

  expect(rec.assistantKeys()).toEqual(['codex:t:turn-1:1'])
  expect(rec.rowText('codex:t:turn-1:1')).toContain('Retry succeeded')
})
