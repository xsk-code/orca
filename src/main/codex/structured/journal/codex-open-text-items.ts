import type { AgentJournalItemIdentity } from '../../../../shared/agent-session/journal/agent-session-journal-identity'
import type { StructuredAgentSessionEventSink } from '../../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-event-sink'
import {
  CODEX_TEXT_ITEM_TYPES,
  codexRelayContinuedItemId
} from '../../app-server/codex-relay-item-continuation'
import { readCodexTurnId } from '../../app-server/codex-structured-thread-facts'
import { readCodexNotificationThreadItem } from '../background-work/codex-subagent-activity'
import { codexStructuredItemKey } from '../items/codex-structured-item-stream-bounds'
import type { CodexStructuredItemStreams } from '../items/codex-structured-item-stream-contracts'
import {
  readCodexItemStreamRecord,
  readCodexItemStreamString
} from '../items/codex-structured-item-stream-events'
import {
  codexTurnItemKey,
  readCodexThreadItem,
  type CodexThreadItem
} from '../items/codex-thread-item-identity'
import type { CodexStructuredSessionEvent } from '../session-lifecycle/codex-structured-session-state'
import { isCodexProviderRetryFrame } from './codex-provider-retry-row'
import {
  CODEX_JOURNAL_ADMITTED,
  type CodexActiveJournalItem,
  type CodexJournalTranslationAdmission
} from './codex-structured-journal-contracts'
import {
  appendCodexLifecycleTombstone,
  publishCodexLifecycle
} from './codex-structured-journal-sink'
import type { CodexTurnOrdinals } from './codex-turn-ordinals'

type OpenCodexTextItem = {
  key: string
  threadId: string
  turnId: string | null
  itemId: string
  type: string
  identity: AgentJournalItemIdentity
  persisted: boolean
}

type NotificationEvent = Extract<CodexStructuredSessionEvent, { type: 'notification' }>

export type CodexOpenTextItemsStore = {
  streams: Pick<CodexStructuredItemStreams, 'forget' | 'handle'>
  activeItems: Map<string, CodexActiveJournalItem>
  identities: Map<string, AgentJournalItemIdentity>
  ordinals: CodexTurnOrdinals
}

/** Tracks uncompleted live model text items so retried or superseded drafts are discarded. */
export class CodexOpenTextItems {
  private readonly entries = new Map<string, OpenCodexTextItem>()

  constructor(
    private readonly store: CodexOpenTextItemsStore,
    private readonly sink: StructuredAgentSessionEventSink,
    private readonly activeTurn: (threadId: string) => string | null,
    private readonly historyImport?: true
  ) {}

  note(
    threadId: string,
    turnId: string | null,
    item: CodexThreadItem,
    identity: AgentJournalItemIdentity,
    persisted: boolean
  ): AgentJournalItemIdentity {
    if (this.historyImport || !CODEX_TEXT_ITEM_TYPES.has(item.type)) {
      return identity
    }
    const key = codexStructuredItemKey(threadId, item.id)
    const existing = this.entries.get(key)
    this.entries.set(key, {
      key,
      threadId,
      turnId,
      itemId: item.id,
      type: item.type,
      identity,
      persisted: Boolean(existing?.persisted || persisted)
    })
    return identity
  }

  markPersisted(key: string): void {
    const entry = this.entries.get(key)
    if (entry) {
      entry.persisted = true
    }
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  finish(threadId: string, itemId: string, key: string): void {
    this.store.streams.forget(threadId, itemId)
    this.store.activeItems.delete(key)
    this.entries.delete(key)
  }

  forgetTurn(threadId: string, turnId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.threadId === threadId && entry.turnId === turnId) {
        this.entries.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
  }

  handleStream(event: NotificationEvent): {
    handled: boolean
    admission: CodexJournalTranslationAdmission
  } {
    if (event.method === 'item/agentMessage/delta' || event.method === 'item/plan/delta') {
      const itemId = readCodexItemStreamString(readCodexItemStreamRecord(event.params), 'itemId')
      if (itemId) {
        const turnId = readCodexTurnId(event.params) ?? this.activeTurn(event.threadId)
        const itemType = event.method === 'item/agentMessage/delta' ? 'agentMessage' : 'plan'
        const admission = this.discardSuperseded(event.threadId, turnId, itemType, itemId)
        if (!admission.accepted) {
          return { handled: true, admission }
        }
      }
    }
    return this.store.streams.handle(event.threadId, event.method, event.params)
  }

  discardBeforeFlush(event: NotificationEvent): CodexJournalTranslationAdmission {
    if (isCodexProviderRetryFrame(event)) {
      const turnId = readCodexTurnId(event.params) ?? this.activeTurn(event.threadId)
      return this.discardRetry(event.threadId, turnId)
    }
    if (event.method === 'item/started' || event.method === 'item/completed') {
      const item = readCodexNotificationThreadItem(event.params, readCodexThreadItem)
      if (item && (item.type === 'agentMessage' || item.type === 'plan')) {
        const turnId = readCodexTurnId(event.params) ?? this.activeTurn(event.threadId)
        return this.discardSuperseded(event.threadId, turnId, item.type, item.id)
      }
    }
    return CODEX_JOURNAL_ADMITTED
  }

  private discardRetry(threadId: string, turnId: string | null): CodexJournalTranslationAdmission {
    const matches: OpenCodexTextItem[] = []
    for (const entry of this.entries.values()) {
      if (entry.threadId === threadId && entry.turnId === turnId) {
        matches.push(entry)
      }
    }
    return this.discard(matches)
  }

  private discardSuperseded(
    threadId: string,
    turnId: string | null,
    itemType: string,
    itemId: string
  ): CodexJournalTranslationAdmission {
    if (turnId === null) {
      return CODEX_JOURNAL_ADMITTED
    }
    const matches: OpenCodexTextItem[] = []
    for (const entry of this.entries.values()) {
      if (
        entry.threadId === threadId &&
        entry.turnId === turnId &&
        entry.type === itemType &&
        entry.itemId !== itemId &&
        codexRelayContinuedItemId(entry.itemId) !== itemId &&
        codexRelayContinuedItemId(itemId) !== entry.itemId
      ) {
        matches.push(entry)
      }
    }
    return this.discard(matches)
  }

  private discard(matches: readonly OpenCodexTextItem[]): CodexJournalTranslationAdmission {
    if (matches.length === 0) {
      return CODEX_JOURNAL_ADMITTED
    }
    let tombstoned = false
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      const entry = matches[i]!
      if (entry.persisted) {
        const admission = appendCodexLifecycleTombstone(this.sink, entry.identity)
        if (!admission.accepted) {
          return admission
        }
        tombstoned = true
      }
      this.store.streams.forget(entry.threadId, entry.itemId)
      this.store.activeItems.delete(entry.key)
      this.store.identities.delete(entry.key)
      this.store.identities.delete(codexTurnItemKey(entry.threadId, entry.turnId, entry.itemId))
      this.entries.delete(entry.key)
      if (entry.identity.provider === 'codex' && entry.turnId !== null) {
        this.store.ordinals.release(entry.threadId, entry.turnId, entry.itemId)
      }
    }
    return tombstoned ? publishCodexLifecycle(this.sink) : CODEX_JOURNAL_ADMITTED
  }
}
