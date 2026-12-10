'use client'

import * as React from 'react'
import {
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessageChunk,
} from 'ai'
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  ListPlus,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button, EmptyState, Input, UiLink, cn } from '@braedonsaunders/appkit-ui'

export type AgentMessage = {
  id: string
  role: 'user' | 'assistant' | 'system'
  parts: unknown[]
  /** ISO timestamp from the host's durable message ledger. */
  createdAt?: string
}

const AGENT_MESSAGE_TIMESTAMP_STYLES = `
  .appkit-agent-message-timestamp {
    opacity: 1;
    transition: opacity var(--duration-fast) var(--ease-out);
  }
  @media (min-width: 640px) {
    .appkit-agent-message-timestamp { opacity: 0; }
    .appkit-agent-message-row:hover .appkit-agent-message-timestamp,
    .appkit-agent-message-row:focus-within .appkit-agent-message-timestamp,
    .appkit-agent-message-timestamp:focus { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .appkit-agent-message-timestamp { transition: none; }
  }
`

/**
 * Whether two transcripts say the same thing.
 *
 * A host maps its own records into `AgentMessage[]` on every render, so the array
 * is a new reference each time and reference equality would make reconciliation
 * fire forever. Deep equality is the other extreme: these carry whole tool
 * inputs and outputs. This is the middle — enough to notice a new message, a new
 * part, a call moving from running to returned, or prose growing, which is every
 * way a transcript moves forward.
 */
function partSignature(part: unknown): string {
  if (part === null || typeof part !== 'object') return String(part)
  const shape = part as {
    type?: unknown
    state?: unknown
    status?: unknown
    toolCallId?: unknown
    text?: unknown
  }
  return [
    String(shape.type ?? ''),
    // A tool card completing, and a secret/approval request being decided.
    String(shape.state ?? ''),
    String(shape.status ?? ''),
    String(shape.toolCallId ?? ''),
    typeof shape.text === 'string' ? String(shape.text.length) : '',
    // A separator no value can carry: hosts mint their own ids and statuses,
    // and one holding a space could absorb a space separator, making two
    // different parts produce one signature — and a real change read as "the
    // transcript did not move".
  ].join('\u0000')
}

function sameTranscript(left: AgentMessage[], right: AgentMessage[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const before = left[index]
    const after = right[index]
    if (!before || !after) return false
    if (before.id !== after.id || before.role !== after.role || before.createdAt !== after.createdAt) return false
    if (before.parts.length !== after.parts.length) return false
    for (let part = 0; part < before.parts.length; part += 1) {
      if (partSignature(before.parts[part]) !== partSignature(after.parts[part])) return false
    }
  }
  return true
}

/**
 * The comparison, reachable from the suite. It is the part with judgement in it
 * — what counts as "the transcript moved" — and the underscore says plainly that
 * nothing outside this module should call it.
 */
export const __sameTranscriptForTests = sameTranscript

/**
 * Adopt turns the PERSON has added while this panel is streaming its own.
 *
 * The reconciliation below stands down entirely during a stream, because the
 * parts this panel is receiving are richer than anything the host has persisted
 * and replacing them mid-answer loses detail. That is right about the assistant
 * and wrong about the person: a reader can speak while a turn is in flight —
 * steering it, or releasing a queued message into it — and the host appends that
 * to the transcript immediately. Standing down meant their own words never
 * appeared anywhere. They had sent a message, it was recorded, the agent was
 * already acting on it, and the screen showed no trace of it at all.
 *
 * Only `user` messages the panel does not already have, and only ever inserted
 * BEFORE a trailing in-flight assistant message — which is where they land once
 * the run finishes and the whole transcript is adopted, so nothing jumps around
 * when it does. Assistant messages are never taken from the host here, so this
 * cannot duplicate or truncate the answer being streamed.
 */
/** A submit's optimistic turn: `user-<Date.now()>` — panel-owned, never a host id. */
function isOptimisticUserTurn(message: AgentMessage): boolean {
  return message.role === 'user' && /^user-\d+$/.test(message.id)
}

/** The match key for adoption: the turn's prose plus its attachment count, so
 *  the same sentence sent once bare and once with a file are different turns. */
function userTextSignature(message: AgentMessage): string {
  const prose = message.parts
    .filter((part): part is { type: 'text'; text: string } =>
      typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text',
    )
    .map((part) => part.text)
    .join('\u0000')
  const attachments = message.parts.filter((part) =>
    typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'file',
  ).length
  return `${prose}\u0000${attachments}`
}

function sameUserText(left: AgentMessage, right: AgentMessage): boolean {
  return userTextSignature(left) === userTextSignature(right)
}

function withHostUserTurns(
  current: AgentMessage[],
  host: AgentMessage[],
  /**
   * Host ids from the previous reconciliation.
   *
   * Needed to tell a turn the host has WITHDRAWN from one this panel owns. A host
   * may show a message provisionally and then replace it — a queued message is
   * rendered from the queue until it is delivered, at which point it becomes a
   * real turn under a real id. Without this the panel would hold both and the
   * same sentence would appear twice. Panel-owned turns (the optimistic message a
   * submit adds under its own id) were never host ids, so they are never dropped.
   */
  hostIdsBefore: ReadonlySet<string>,
): AgentMessage[] {
  const hostIds = new Set(host.map((message) => message.id))
  const withdrawn = (id: string): boolean => hostIdsBefore.has(id) && !hostIds.has(id)
  const kept = current.some((message) => withdrawn(message.id))
    ? current.filter((message) => !withdrawn(message.id))
    : current
  // The panel's own optimistic turns (`user-<stamp>`, appended by a submit the
  // host has not persisted yet) meet their persisted twins here. The host
  // reports the same sentence under its durable id, and matching by id alone
  // would read it as a second, steered turn — printing the message twice until
  // the run ends. So an optimistic turn whose exact text the host now carries
  // is adopted in place: the durable turn takes the optimistic seat, and the
  // seat keeps its position. Anything the host carries that matches nothing is
  // still a genuinely new turn and appends as before.
  let adopted = kept
  if (kept.some(isOptimisticUserTurn)) {
    const claimed = new Set<string>()
    let changed = false
    adopted = kept.map((message) => {
      if (!isOptimisticUserTurn(message)) return message
      const twin = host.find(
        (candidate) =>
          candidate.role === 'user' && !claimed.has(candidate.id) && sameUserText(candidate, message),
      )
      if (!twin) return message
      claimed.add(twin.id)
      changed = true
      return twin
    })
    if (!changed) adopted = kept
  }
  const present = new Set(adopted.map((message) => message.id))
  const added = host.filter((message) => message.role === 'user' && !present.has(message.id))
  if (added.length === 0) return adopted
  const last = adopted[adopted.length - 1]
  if (last && last.role === 'assistant') {
    return [...adopted.slice(0, -1), ...added, last]
  }
  return [...adopted, ...added]
}

/** Exported for the suite: the streaming case is the one that was broken. */
export const __withHostUserTurnsForTests = withHostUserTurns

function assistantTurnCount(messages: AgentMessage[]): number {
  return messages.reduce((count, message) => count + (message.role === 'assistant' ? 1 : 0), 0)
}

function prependedAssistantCount(previousFirstId: string | undefined, messages: AgentMessage[]): number {
  if (previousFirstId === undefined) return 0
  const previousStart = messages.findIndex((message) => message.id === previousFirstId)
  return previousStart > 0 ? assistantTurnCount(messages.slice(0, previousStart)) : 0
}

export const __prependedAssistantCountForTests = prependedAssistantCount

/**
 * Reconcile a settled panel with its host without crossing a persistence gap.
 *
 * A response stream can finish before the host's durable transcript is visible
 * to its next read. Adopting that briefly older snapshot removes the completed
 * answer, then puts it back on a later poll. Each successfully streamed answer
 * raises the minimum number of assistant turns this mounted panel has already
 * witnessed. Until the host reaches that floor, keep the richer local transcript
 * and take only additive user turns. The host remains authoritative as soon as
 * it catches up, including for durable ids, tool state, and later corrections.
 */
function reconcileHostTranscript(
  current: AgentMessage[],
  host: AgentMessage[],
  hostIdsBefore: ReadonlySet<string>,
  completedAssistantFloor: number,
): AgentMessage[] {
  if (assistantTurnCount(host) < completedAssistantFloor) {
    return withHostUserTurns(current, host, hostIdsBefore)
  }
  return sameTranscript(current, host) ? current : host
}

/** Exported for the suite: this is the stream-finished persistence seam. */
export const __reconcileHostTranscriptForTests = reconcileHostTranscript

export type AgentQueuedMessage = {
  id: string
  text: string
  position: number
  status: 'queued' | 'dispatching' | 'retrying' | 'failed'
  statusLabel?: string
  editable?: boolean
  removable?: boolean
  retryable?: boolean
  /**
   * Whether this one can be sent ahead of its turn. Defaults to true where the
   * host provides `onSendNow`; a host that knows it cannot — something already
   * running, or a failure in front that has to be dealt with first — says so.
   */
  sendable?: boolean
}

export type AgentSecretRequestStatus = 'pending' | 'stored' | 'expired'

/**
 * `failed` is deliberately distinct from `rejected`: the decision was made and
 * the action was attempted, and it is CARRYING IT OUT that did not work.
 *
 * Without it, a decided approval whose execution died has nowhere truthful to
 * sit. It stays `approved` — the card keeps saying the work will continue
 * automatically, indefinitely, while nothing is happening — and the reader is
 * left to conclude the agent simply forgot. A surface that cannot say "this
 * did not happen" will always eventually say something untrue.
 */
export type AgentApprovalRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'failed'

/** Transcript-safe metadata for an inline governed-action decision. */
export type AgentApprovalRequestPart = {
  type: 'approval-request'
  approvalId: string
  categoryLabel: string
  description: string
  details?: Array<{ label: string; value: string }>
  status: AgentApprovalRequestStatus
  decisionNote?: string
  /**
   * Why carrying the decision out failed, in the operator's words. Shown
   * verbatim beside a `failed` status — a failure the reader cannot see the
   * reason for is only marginally better than one they cannot see at all.
   */
  failureReason?: string
}

export type AgentApprovalRequestLabels = {
  title: string
  note: string
  approve: string
  reject: string
  deciding: string
  approved: string
  rejected: string
  expired: string
  /** The decision itself could not be saved — the reader should press again. */
  failed: string
  /** The decision saved, and acting on it failed. Nothing to press again. */
  carryOutFailed: string
}

const DEFAULT_APPROVAL_REQUEST_LABELS: AgentApprovalRequestLabels = {
  title: 'Approval needed',
  note: 'Add a note (optional)',
  approve: 'Approve',
  reject: 'Decline',
  deciding: 'Saving decision',
  approved: 'Approved. The agent will continue automatically.',
  rejected: 'Declined. The agent will receive your decision.',
  expired: 'This approval request has expired.',
  failed: 'The decision could not be saved. Please retry.',
  carryOutFailed: 'Approved, but the action could not be carried out. The agent has not continued.',
}

/** Transcript-safe metadata for an inline credential request. */
export type AgentSecretRequestPart = {
  type: 'secret-request'
  requestId: string
  providerLabel: string
  credentialLabel: string
  purpose: string
  helpUrl?: string
  status: AgentSecretRequestStatus
}

export type AgentSecretRequestLabels = {
  show: string
  hide: string
  submit: string
  cancel: string
  help: string
  submitting: string
  stored: string
  expired: string
  required: string
  failed: string
  cancelFailed: string
}

const DEFAULT_SECRET_REQUEST_LABELS: AgentSecretRequestLabels = {
  show: 'Show credential',
  hide: 'Hide credential',
  submit: 'Submit securely',
  cancel: 'Cancel',
  help: 'Open setup instructions',
  submitting: 'Submitting securely',
  stored: 'Credential stored securely.',
  expired: 'This credential request has expired.',
  required: 'Enter the credential before submitting.',
  failed: 'The credential could not be submitted. Enter it again and retry.',
  cancelFailed: 'The credential request could not be canceled. Please retry.',
}

export type AgentDispatchState = 'idle' | 'running' | 'recovering'

export type AgentPanelLabels = {
  title: string
  welcomeTitle: string
  welcomeDescription: string
  disabledTitle: string
  disabledDescription: string
  placeholder: string
  send: string
  stop: string
  failed: string
  input: string
  result: string
  working: string
  step: string
  steps: string
  queue: string
  queueTitle: string
  queuePosition: string
  queued: string
  dispatching: string
  retrying: string
  queueFailed: string
  editQueued: string
  removeQueued: string
  retryQueued: string
  sendQueuedNow: string
  responding: string
  loadEarlier: string
  loadingEarlier: string
  loadEarlierFailed: string
}

const DEFAULT_LABELS: AgentPanelLabels = {
  title: 'Assistant',
  welcomeTitle: 'How can I help?',
  welcomeDescription: 'Ask about your workspace or let the assistant use an approved tool.',
  disabledTitle: 'Connect an AI provider',
  disabledDescription: 'Connect an AI provider to enable agent conversations. No provider credentials are included in the demo.',
  placeholder: 'Ask the assistant…',
  send: 'Send',
  stop: 'Stop generating',
  failed: 'The assistant could not complete that turn. Please try again.',
  input: 'Input',
  result: 'Result',
  working: 'Working',
  step: 'step',
  steps: 'steps',
  queue: 'Add to queue',
  queueTitle: 'Up next',
  queuePosition: 'Position',
  queued: 'Queued',
  dispatching: 'Starting',
  retrying: 'Retrying',
  queueFailed: 'This queued message needs attention.',
  editQueued: 'Edit queued message',
  removeQueued: 'Remove queued message',
  retryQueued: 'Retry queued message',
  sendQueuedNow: 'Send now',
  responding: 'Assistant is responding',
  loadEarlier: 'Load earlier messages',
  loadingEarlier: 'Loading earlier messages',
  loadEarlierFailed: 'Earlier messages could not be loaded. Please retry.',
}

export type AgentPanelProps = {
  enabled: boolean
  initialMessages?: AgentMessage[]
  suggestions?: string[]
  labels?: Partial<AgentPanelLabels>
  headerActions?: React.ReactNode
  /** Application-owned identity rendered beside assistant messages. */
  assistantAvatar?: React.ReactNode
  /** Replaces the stock empty-state card while preserving the panel header and composer. */
  emptyContent?: React.ReactNode
  /** Application-owned draft UI rendered immediately above the composer row. */
  composerContent?: React.ReactNode
  /** Application-owned controls rendered before the text input. */
  composerActions?: React.ReactNode
  /**
   * Non-text content currently attached to the draft. `fallbackPrompt` makes
   * a file-only draft sendable; `parts` are included in the optimistic user
   * turn so the attachment does not disappear while the response streams.
   */
  composerDraft?: { fallbackPrompt?: string; parts?: readonly unknown[] }
  send?: (prompt: string, signal: AbortSignal) => Promise<Response>
  /** Durable dispatch state supplied by the application after reload or handoff. */
  dispatchState?: AgentDispatchState
  /** Application-owned queue, already ordered by its durable dispatch position. */
  queuedMessages?: readonly AgentQueuedMessage[]
  /** Persists a turn behind the active or previously queued work. */
  enqueue?: (prompt: string) => Promise<void>
  onEditQueuedMessage?: (message: AgentQueuedMessage) => void
  onRemoveQueuedMessage?: (message: AgentQueuedMessage) => void
  onRetryQueuedMessage?: (message: AgentQueuedMessage) => void
  /** Send a waiting message ahead of its turn. Absent, the queue only waits. */
  onSendQueuedMessageNow?: (message: AgentQueuedMessage) => void
  /**
   * A turn is in flight that this panel is NOT streaming — one running in a
   * worker, or the turn a reader has just reloaded into the middle of.
   *
   * The thinking indicator keyed off `streaming` alone, so work the host could
   * see but this panel was not producing had no sign of life in the transcript
   * at all. That left the host explaining in a banner beside the conversation
   * that something was happening elsewhere, which is not where anyone looks and
   * reads as an apology rather than progress. With this it reads as an ordinary
   * turn in progress, because that is exactly what it is.
   */
  working?: boolean
  /** Receives the transient input value after AppKit clears the field. */
  onSubmitSecretRequest?: (requestId: string, secret: string) => void | Promise<void>
  onCancelSecretRequest?: (requestId: string) => void | Promise<void>
  secretRequestLabels?: Partial<AgentSecretRequestLabels>
  onDecideApprovalRequest?: (approvalId: string, decision: 'approved' | 'rejected', note?: string) => void | Promise<void>
  approvalRequestLabels?: Partial<AgentApprovalRequestLabels>
  maxPromptCharacters?: number
  toolLabels?: Record<string, string>
  /** Whether the host has a page before `initialMessages`. */
  hasOlderMessages?: boolean
  /**
   * Loads the next older page into `initialMessages`. The panel keeps the
   * reader's current message anchored while the new rows are prepended.
   */
  onLoadOlderMessages?: () => Promise<void>
}

/**
 * The streaming thread/composer. The app
 * owns persistence and the HTTP transport; appkit owns UI-message decoding,
 * cancellation, ordered part rendering, and tool cards.
 */
/**
 * The composer owns the draft input, so typing only re-renders this subtree.
 * Before, the input lived in AgentPanel state: every keystroke re-rendered the
 * whole panel, including every transcript row. On a long thread that meant
 * re-rendering hundreds of markdown/tool-card subtrees per keystroke — typing
 * lag that grew with the conversation. Rows are memoed too, so while a turn
 * streams only the tail row re-renders.
 */
const AgentComposer = React.memo(function AgentComposer({
  composerContent,
  composerActions,
  composerDraft,
  queueMode,
  enqueueing,
  canSend,
  canEnqueue,
  streaming,
  stopLabel,
  sendLabel,
  queueLabel,
  placeholder,
  maxPromptCharacters,
  onSubmit,
  onAbort,
}: {
  composerContent?: React.ReactNode
  composerActions?: React.ReactNode
  composerDraft?: { fallbackPrompt?: string; parts?: readonly unknown[] }
  queueMode: boolean
  enqueueing: boolean
  canSend: boolean
  canEnqueue: boolean
  streaming: boolean
  stopLabel: string
  sendLabel: string
  queueLabel: string
  placeholder: string
  maxPromptCharacters: number
  onSubmit: (raw: string) => void
  onAbort: () => void
}) {
  const [input, setInput] = React.useState('')
  const fallback = composerDraft?.fallbackPrompt
  const sendable = Boolean(input.trim() || fallback?.trim())
  return (
    <div className="shrink-0 border-t border-border bg-surface px-4 py-3"><div className="mx-auto w-full max-w-3xl">{composerContent != null ? <div className="mb-2">{composerContent}</div> : null}<div className="flex items-end gap-2 rounded-2xl border border-border-strong bg-surface p-2 shadow-sm focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/20">{composerActions}<textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSubmit(input); setInput('') } }} maxLength={maxPromptCharacters} rows={1} placeholder={placeholder} className="h-10 max-h-40 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-2 py-2 text-base leading-6 text-fg outline-none placeholder:text-fg-subtle sm:text-sm" />{streaming ? <Button type="button" variant="outline" size="icon" onClick={onAbort} aria-label={stopLabel}><Square size={16} /></Button> : null}<Button type="button" size="icon" onClick={() => { onSubmit(input); setInput('') }} disabled={!sendable || (queueMode ? !canEnqueue || enqueueing : !canSend)} aria-label={queueMode ? queueLabel : sendLabel}>{enqueueing ? <Loader2 size={16} className="animate-spin" /> : queueMode ? <ListPlus size={16} /> : <Send size={16} />}</Button></div></div></div>
  )
})

export function AgentPanel({
  enabled,
  initialMessages = [],
  suggestions = [],
  labels: labelOverrides,
  headerActions,
  assistantAvatar,
  emptyContent,
  composerContent,
  composerActions,
  composerDraft,
  send,
  dispatchState = 'idle',
  queuedMessages = [],
  enqueue,
  onEditQueuedMessage,
  onRemoveQueuedMessage,
  onRetryQueuedMessage,
  onSendQueuedMessageNow,
  working = false,
  onSubmitSecretRequest,
  onCancelSecretRequest,
  secretRequestLabels,
  onDecideApprovalRequest,
  approvalRequestLabels,
  maxPromptCharacters = 32_000,
  toolLabels,
  hasOlderMessages = false,
  onLoadOlderMessages,
}: AgentPanelProps) {
  const labels = React.useMemo(() => ({ ...DEFAULT_LABELS, ...labelOverrides }), [labelOverrides])
  const [messages, setMessages] = React.useState(initialMessages)
  const [streaming, setStreaming] = React.useState(false)
  const [enqueueing, setEnqueueing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const abortRef = React.useRef<AbortController | null>(null)
  const messageViewportRef = React.useRef<HTMLDivElement>(null)
  const prependAnchorRef = React.useRef<{
    firstMessageId: string | undefined
    scrollHeight: number
    scrollTop: number
  } | null>(null)
  const hostFirstMessageIdRef = React.useRef(initialMessages[0]?.id)
  /** Whether the reader is pinned to the live edge. Streaming output follows
   *  them down only while they are — someone scrolled up reading history is
   *  never yanked back by the next token. */
  const nearBottomRef = React.useRef(true)
  const loadOlder = React.useCallback(() => {
    const viewport = messageViewportRef.current
    if (!viewport || streaming || loadingOlder || prependAnchorRef.current || !hasOlderMessages || !onLoadOlderMessages) return
    prependAnchorRef.current = {
      firstMessageId: messages[0]?.id,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
    }
    setLoadingOlder(true)
    setError(null)
    void onLoadOlderMessages()
      .catch(() => {
        prependAnchorRef.current = null
        setError(labels.loadEarlierFailed)
      })
      .finally(() => setLoadingOlder(false))
  }, [hasOlderMessages, labels.loadEarlierFailed, loadingOlder, messages, onLoadOlderMessages, streaming])

  const noteViewportScroll = React.useCallback(() => {
    const viewport = messageViewportRef.current
    if (!viewport) return
    nearBottomRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 96
    if (viewport.scrollTop < 96) loadOlder()
  }, [loadOlder])
  /** Ids the host supplied last time, so a withdrawn turn can be told from a panel-owned one. */
  const hostIdsRef = React.useRef<ReadonlySet<string>>(new Set(initialMessages.map((message) => message.id)))
  /** Number of completed assistant turns this mounted panel has already shown. */
  const completedAssistantFloorRef = React.useRef(assistantTurnCount(initialMessages))
  /** Latest host count, read by submit without making the callback follow array identity. */
  const hostAssistantCountRef = React.useRef(assistantTurnCount(initialMessages))

  /**
   * Take a newer transcript from the host while this panel is not the one
   * producing it.
   *
   * Seeding once was right while the only transcript was what had already been
   * recorded, because anything newer arrived through the stream. It is wrong for
   * a host that can also observe work in progress — a turn running in a worker,
   * or the turn a reader has just reloaded into the middle of. Without this, the
   * only way a host could show a tool call made a second ago was to remount the
   * panel, which throws away whatever the person was part-way through typing.
   *
   * Guarded on `streaming` and on there being no live request: while THIS panel
   * owns the turn its streamed parts are richer than anything the host has
   * persisted yet, and replacing them would lose detail mid-answer. The composer
   * keeps its draft across this by construction — the draft lives in the memoed
   * `AgentComposer`, which this does not touch.
   */
  React.useEffect(() => {
    // A history page can add assistant rows before the old first message. They
    // are unrelated to whether a newly streamed answer reached persistence, so
    // move the floor by the same amount before comparing total turn counts.
    completedAssistantFloorRef.current += prependedAssistantCount(
      hostFirstMessageIdRef.current,
      initialMessages,
    )
    hostFirstMessageIdRef.current = initialMessages[0]?.id
    // Read and advance outside the updater: a state updater may run twice, and
    // this has to observe the previous host set exactly once per reconciliation.
    const hostIdsBefore = hostIdsRef.current
    hostIdsRef.current = new Set(initialMessages.map((message) => message.id))
    hostAssistantCountRef.current = assistantTurnCount(initialMessages)
    if (streaming || abortRef.current !== null) {
      // Not a full adoption, but not nothing either: the person's own turns are
      // additive and cannot conflict with the answer being streamed. See
      // `withHostUserTurns` — without this, a message steered into a running turn
      // was recorded, acted on, and invisible.
      setMessages((current) => withHostUserTurns(current, initialMessages, hostIdsBefore))
      return
    }
    setMessages((current) => reconcileHostTranscript(
      current,
      initialMessages,
      hostIdsBefore,
      completedAssistantFloorRef.current,
    ))
  }, [initialMessages, streaming])

  const scrollToBottom = React.useCallback(() => {
    window.requestAnimationFrame(() => {
      const viewport = messageViewportRef.current
      if (viewport) viewport.scrollTop = viewport.scrollHeight
    })
  }, [])

  /** The chunk loop's scroll: follows new arrivals only while the reader is
   *  already at the live edge (see `nearBottomRef`). A fresh submit and the
   *  initial open still go straight to the bottom — those are the reader's
   *  own movement, not the stream moving them. */
  const scrollNewArrivals = React.useCallback(() => {
    if (nearBottomRef.current) scrollToBottom()
  }, [scrollToBottom])

  // An existing conversation opens where work most recently happened. Keep
  // this scoped to the panel's own viewport: scrollIntoView also moves every
  // scrolling ancestor and can make an otherwise app-height page jump.
  React.useLayoutEffect(() => {
    scrollToBottom()
  }, [scrollToBottom])

  // Prepending history must not move the message the reader was looking at.
  // Preserve the distance from the old content by adding exactly the height
  // of the rows that appeared above it.
  React.useLayoutEffect(() => {
    const anchor = prependAnchorRef.current
    const viewport = messageViewportRef.current
    if (!anchor || !viewport || messages[0]?.id === anchor.firstMessageId) return
    viewport.scrollTop = anchor.scrollTop + (viewport.scrollHeight - anchor.scrollHeight)
    prependAnchorRef.current = null
  }, [messages])

  React.useEffect(() => {
    if (!hasOlderMessages) prependAnchorRef.current = null
  }, [hasOlderMessages])

  const composerDraftParts = composerDraft?.parts
  const composerDraftFallback = composerDraft?.fallbackPrompt

  const submit = React.useCallback(async (raw: string) => {
    const prompt = raw.trim() || composerDraftFallback?.trim() || ''
    if (!enabled || !prompt || prompt.length > maxPromptCharacters) return
    const shouldEnqueue = dispatchState !== 'idle' || abortRef.current !== null || queuedMessages.length > 0
    if (shouldEnqueue) {
      if (!enqueue || enqueueing) return
      setEnqueueing(true)
      setError(null)
      try {
        await enqueue(prompt)
      } catch {
        setError(labels.queueFailed)
      } finally {
        setEnqueueing(false)
      }
      return
    }
    if (!send) return
    const controller = new AbortController()
    abortRef.current = controller
    const stamp = Date.now()
    const assistantFloorForTurn = Math.max(
      completedAssistantFloorRef.current + 1,
      hostAssistantCountRef.current + 1,
    )
    setError(null)
    setMessages((current) => [...current, { id: `user-${stamp}`, role: 'user', parts: [{ type: 'text', text: prompt }, ...(composerDraftParts ?? [])] }, { id: `assistant-${stamp}`, role: 'assistant', parts: [] }])
    setStreaming(true)
    scrollToBottom()
    let producedParts = false
    let completedNormally = false
    try {
      const response = await send(prompt, controller.signal)
      if (!response.ok || !response.body) throw new Error('agent request failed')
      const chunks = parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema }).pipeThrough(new TransformStream<{ success: boolean; value?: UIMessageChunk }, UIMessageChunk>({ transform(part, stream) { if (part.success && part.value) stream.enqueue(part.value) } }))
      let lastParts: unknown[] = []
      for await (const message of readUIMessageStream({ stream: chunks })) {
        lastParts = message.parts as unknown[]
        producedParts = lastParts.length > 0
        setMessages((current) => replaceLastAssistantParts(current, lastParts))
        scrollNewArrivals()
      }
      if (lastParts.length === 0 && !controller.signal.aborted) setError(labels.failed)
      completedNormally = true
    } catch (reason) {
      if ((reason as Error).name !== 'AbortError') setError(labels.failed)
    } finally {
      if (producedParts && completedNormally && !controller.signal.aborted) {
        completedAssistantFloorRef.current = Math.max(
          completedAssistantFloorRef.current,
          assistantFloorForTurn,
        )
      }
      if (!producedParts) {
        setMessages((current) => current.filter((message) => message.id !== `assistant-${stamp}`))
      }
      setStreaming(false)
      if (abortRef.current === controller) abortRef.current = null
    }
  }, [composerDraftFallback, composerDraftParts, dispatchState, enabled, enqueue, enqueueing, labels.failed, labels.queueFailed, maxPromptCharacters, queuedMessages.length, scrollToBottom, send])

  const queueMode = dispatchState !== 'idle' || streaming || queuedMessages.length > 0
  const abort = React.useCallback(() => abortRef.current?.abort(), [])
  // Stable identity so the memoed composer (and its textarea) is not
  // re-rendered by transcript updates such as streamed tokens.
  const submitToComposer = React.useCallback((value: string) => {
    void submit(value)
  }, [submit])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-bg-subtle">
      <style>{AGENT_MESSAGE_TIMESTAMP_STYLES}</style>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-surface px-4"><Sparkles size={16} className="text-primary" /><span className="text-sm font-medium text-fg">{labels.title}</span>{headerActions != null ? <div className="ml-auto flex items-center gap-2">{headerActions}</div> : null}</header>
      <div ref={messageViewportRef} onScroll={noteViewportScroll} className="app-scroll min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
        {messages.length === 0 && emptyContent != null ? (
          <div className="flex min-h-full flex-col">{emptyContent}</div>
        ) : (
          <div className="mx-auto w-full min-w-0 max-w-3xl px-4 py-6">
            {hasOlderMessages && onLoadOlderMessages ? <div className="mb-4 flex justify-center"><button type="button" disabled={loadingOlder || streaming} onClick={loadOlder} className="rounded-md px-2.5 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg disabled:cursor-wait disabled:text-fg-subtle">{loadingOlder ? labels.loadingEarlier : labels.loadEarlier}</button></div> : null}
            {messages.length === 0 ? <AgentWelcome enabled={enabled} title={enabled ? labels.welcomeTitle : labels.disabledTitle} description={enabled ? labels.welcomeDescription : labels.disabledDescription} suggestions={suggestions} onPick={(value) => void submit(value)} /> : <div className="min-w-0 space-y-6">{messages.map((message, index) => message.role === 'system' ? null : <MemoAgentMessageRow key={message.id} message={message} pending={(streaming || working) && index === messages.length - 1 && message.role === 'assistant'} labels={labels} toolLabels={toolLabels} assistantAvatar={assistantAvatar} onSubmitSecretRequest={onSubmitSecretRequest} onCancelSecretRequest={onCancelSecretRequest} secretRequestLabels={secretRequestLabels} onDecideApprovalRequest={onDecideApprovalRequest} approvalRequestLabels={approvalRequestLabels} />)}</div>}
          </div>
        )}
        {error ? <div role="alert" className="mx-auto mb-5 w-[calc(100%-2rem)] max-w-3xl rounded-lg border border-danger/25 bg-danger-subtle px-3 py-2 text-sm text-danger">{error}</div> : null}
      </div>
      {enabled ? (
        <>
          {queuedMessages.length > 0 ? <div className="shrink-0 border-t border-border bg-surface px-4 pt-2"><div className="mx-auto w-full max-w-3xl"><AgentMessageQueue messages={queuedMessages} labels={labels} onEdit={onEditQueuedMessage} onRemove={onRemoveQueuedMessage} onRetry={onRetryQueuedMessage} onSendNow={onSendQueuedMessageNow} /></div></div> : null}
          <AgentComposer
            composerActions={composerActions}
            composerDraft={composerDraft}
            queueMode={queueMode}
            enqueueing={enqueueing}
            canSend={send !== undefined}
            canEnqueue={enqueue !== undefined}
            streaming={streaming}
            stopLabel={labels.stop}
            sendLabel={labels.send}
            queueLabel={labels.queue}
            placeholder={labels.placeholder}
            maxPromptCharacters={maxPromptCharacters}
            onSubmit={submitToComposer}
            onAbort={abort}
            composerContent={composerContent}
          />
        </>
      ) : null}
    </div>
  )
}

/**
 * What is waiting to be said, in as little vertical space as it can honestly
 * take.
 *
 * This sits between the transcript and the composer, so every row it spends is a
 * row taken from the conversation being read. The standing title line went: the
 * `section` still carries it as an accessible name, and a numbered row whose own
 * status reads "Queued" does not also need a heading to say so. Everything else
 * is one notch tighter — which roughly halves the block for the common case of a
 * single waiting message.
 *
 * `onSendNow` is the way out of waiting. A queued message otherwise goes when the
 * conversation gets to it, and there was no way to say "go now" without deleting
 * it and typing it again.
 */
export function AgentMessageQueue({
  messages,
  labels: labelOverrides,
  onEdit,
  onRemove,
  onRetry,
  onSendNow,
}: {
  messages: readonly AgentQueuedMessage[]
  labels?: Partial<AgentPanelLabels>
  onEdit?: (message: AgentQueuedMessage) => void
  onRemove?: (message: AgentQueuedMessage) => void
  onRetry?: (message: AgentQueuedMessage) => void
  onSendNow?: (message: AgentQueuedMessage) => void
}) {
  const labels = { ...DEFAULT_LABELS, ...labelOverrides }
  return (
    <section className="mb-2 rounded-lg border border-border bg-bg-subtle p-1" aria-label={labels.queueTitle}>
      <ol className="space-y-0.5">
        {messages.map((message) => (
          <li key={message.id} className="flex min-w-0 items-center gap-1.5 rounded-md bg-surface px-1.5 py-0.5 shadow-xs">
            <span className="flex size-5 shrink-0 items-center justify-center rounded bg-primary-subtle text-[0.6875rem] font-medium text-primary" aria-label={`${labels.queuePosition} ${message.position}`}>{message.position}</span>
            <span className="min-w-0 flex-1 truncate text-sm text-fg">{message.text}</span>
            <span className={cn('shrink-0 text-xs', message.status === 'failed' ? 'text-danger' : 'text-fg-muted')}>{message.statusLabel ?? queueStatusLabel(message.status, labels)}</span>
            {message.sendable !== false && onSendNow ? <Button type="button" variant="ghost" size="icon" className="size-6" onClick={() => onSendNow(message)} aria-label={labels.sendQueuedNow} title={labels.sendQueuedNow}><Send size={13} /></Button> : null}
            {message.retryable && onRetry ? <Button type="button" variant="ghost" size="icon" className="size-6" onClick={() => onRetry(message)} aria-label={labels.retryQueued}><RotateCcw size={13} /></Button> : null}
            {message.editable && onEdit ? <Button type="button" variant="ghost" size="icon" className="size-6" onClick={() => onEdit(message)} aria-label={labels.editQueued}><Pencil size={13} /></Button> : null}
            {message.removable && onRemove ? <Button type="button" variant="ghost" size="icon" className="size-6" onClick={() => onRemove(message)} aria-label={labels.removeQueued}><Trash2 size={13} /></Button> : null}
          </li>
        ))}
      </ol>
    </section>
  )
}

function queueStatusLabel(status: AgentQueuedMessage['status'], labels: AgentPanelLabels): string {
  if (status === 'dispatching') return labels.dispatching
  if (status === 'retrying') return labels.retrying
  if (status === 'failed') return labels.queueFailed
  return labels.queued
}

function replaceLastAssistantParts(messages: AgentMessage[], parts: unknown[]): AgentMessage[] {
  const copy = messages.slice()
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    if (copy[index]?.role === 'assistant') { copy[index] = { ...copy[index]!, parts }; break }
  }
  return copy
}

function AgentWelcome({ enabled, title, description, suggestions, onPick }: { enabled: boolean; title: string; description: string; suggestions: string[]; onPick: (value: string) => void }) {
  return <div className="pt-10"><EmptyState icon={<Sparkles />} title={title} description={description} />{enabled && suggestions.length ? <div className="mx-auto mt-6 grid max-w-2xl gap-2 sm:grid-cols-2">{suggestions.map((suggestion) => <button key={suggestion} type="button" onClick={() => onPick(suggestion)} className="rounded-xl border border-border bg-surface px-4 py-3 text-left text-sm text-fg-muted shadow-sm transition-colors hover:border-primary/40 hover:bg-primary-subtle hover:text-fg">{suggestion}</button>)}</div> : null}</div>
}

/**
 * Memoed so transcript growth only re-renders the row whose parts changed.
 * `parts` is replaced (never mutated) on every update, so referential
 * comparison on the message object is a reliable change signal; handler
 * identity comes from the panel, which passes stable callbacks.
 */
const MemoAgentMessageRow = React.memo(function AgentMessageRow({ message, pending = false, labels, toolLabels, assistantAvatar, onSubmitSecretRequest, onCancelSecretRequest, secretRequestLabels, onDecideApprovalRequest, approvalRequestLabels }: { message: AgentMessage; pending?: boolean; labels: AgentPanelLabels; toolLabels?: Record<string, string>; assistantAvatar?: React.ReactNode; onSubmitSecretRequest?: AgentPanelProps['onSubmitSecretRequest']; onCancelSecretRequest?: AgentPanelProps['onCancelSecretRequest']; secretRequestLabels?: Partial<AgentSecretRequestLabels>; onDecideApprovalRequest?: AgentPanelProps['onDecideApprovalRequest']; approvalRequestLabels?: Partial<AgentApprovalRequestLabels> }) {
  if (message.role === 'user') {
    const text = (message.parts.find((part) => (part as { type?: string }).type === 'text') as { text?: string } | undefined)?.text
    const files = message.parts.filter(isAgentFilePart)
    return <div className="flex min-w-0 justify-end overflow-hidden"><div className="max-w-[85%] min-w-0 space-y-2 overflow-hidden rounded-2xl rounded-br-md bg-primary px-4 py-2 text-sm whitespace-pre-wrap text-primary-fg [overflow-wrap:anywhere]">{text ? <div>{text}</div> : null}{files.length > 0 ? <div className="flex min-w-0 flex-wrap justify-end gap-1.5">{files.map((file, index) => file.url ? <a key={`${file.filename}-${index}`} href={file.url} className="max-w-full break-words rounded-md border border-primary-fg/25 bg-primary-fg/10 px-2 py-1 text-xs font-medium [overflow-wrap:anywhere] hover:bg-primary-fg/15" download>{file.filename}</a> : <span key={`${file.filename}-${index}`} className="max-w-full break-words rounded-md border border-primary-fg/25 bg-primary-fg/10 px-2 py-1 text-xs font-medium [overflow-wrap:anywhere]">{file.filename}</span>)}</div> : null}</div></div>
  }
  return <div className="appkit-agent-message-row flex min-w-0 max-w-full gap-3 overflow-hidden"><span className={cn('mt-0.5 flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full', assistantAvatar == null && 'bg-primary text-primary-fg shadow-sm')}>{assistantAvatar ?? <Sparkles size={16} />}</span><div className="min-w-0 max-w-full flex-1 overflow-hidden pt-0.5">{message.parts.length === 0 && pending ? <AgentTypingIndicator label={labels.responding} /> : <AgentMessageParts parts={message.parts} labels={labels} toolLabels={toolLabels} onSubmitSecretRequest={onSubmitSecretRequest} onCancelSecretRequest={onCancelSecretRequest} secretRequestLabels={secretRequestLabels} onDecideApprovalRequest={onDecideApprovalRequest} approvalRequestLabels={approvalRequestLabels} />}{message.parts.length > 0 && pending ? <div className="mt-2"><AgentTypingIndicator label={labels.responding} /></div> : null}{message.createdAt && !pending ? <AgentMessageTimestamp value={message.createdAt} /> : null}</div></div>
})

function timestampLabels(value: string, now = new Date()): { compact: string; full: string } | null {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const compact = sameDay
    ? time
    : `${date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }),
      })} · ${time}`
  const full = date.toLocaleString(undefined, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  })
  return { compact, full }
}

/**
 * Quiet chronology for a completed assistant turn.
 *
 * It stays in the accessibility tree and carries the exact machine-readable
 * instant, while the compact label appears on row hover or keyboard focus.
 * Small screens keep it visible because touch has no dependable hover state.
 */
export function AgentMessageTimestamp({ value }: { value: string }) {
  const labels = timestampLabels(value)
  if (!labels) return null
  return (
    <time
      dateTime={value}
      title={labels.full}
      aria-label={labels.full}
      tabIndex={0}
      suppressHydrationWarning
      className="appkit-agent-message-timestamp mt-1 block w-fit rounded-sm text-[0.6875rem] leading-4 tabular-nums text-fg-subtle"
    >
      {labels.compact}
    </time>
  )
}

const TYPING_DOT_DELAYS = [
  '0ms',
  'var(--duration-fast)',
  'calc(var(--duration-fast) + var(--duration-fast))',
] as const

/**
 * A self-contained streaming cue that does not depend on the consuming app's
 * Tailwind content scan. The cadence uses AppKit motion tokens and becomes a
 * still, readable ellipsis when the user requests reduced motion.
 */
export function AgentTypingIndicator({ label = DEFAULT_LABELS.responding }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="flex items-center gap-1 py-1.5">
      <style>{`
        @keyframes appkit-agent-typing-dot {
          0%, 36%, 100% { opacity: 0.55; transform: translateY(0); }
          18% { opacity: 1; transform: translateY(-0.2rem); }
        }
        .appkit-agent-typing-dot {
          animation: appkit-agent-typing-dot calc(var(--duration-slow) + var(--duration-slow) + var(--duration-slow)) var(--ease-out) infinite;
          will-change: transform, opacity;
        }
        @media (prefers-reduced-motion: reduce) {
          .appkit-agent-typing-dot {
            animation: none;
            opacity: 0.7;
            transform: none;
            will-change: auto;
          }
        }
      `}</style>
      {TYPING_DOT_DELAYS.map((animationDelay) => (
        <span
          key={animationDelay}
          aria-hidden="true"
          className="appkit-agent-typing-dot size-1.5 rounded-full bg-fg-subtle"
          style={{ animationDelay }}
        />
      ))}
    </div>
  )
}

function isAgentFilePart(part: unknown): part is { type: 'file'; filename: string; url?: string } {
  if (!part || typeof part !== 'object') return false
  const candidate = part as { type?: unknown; filename?: unknown; url?: unknown }
  return candidate.type === 'file'
    && typeof candidate.filename === 'string'
    && candidate.filename.trim().length > 0
    && (candidate.url === undefined || typeof candidate.url === 'string')
}

function AgentMessageParts({ parts, labels, toolLabels, onSubmitSecretRequest, onCancelSecretRequest, secretRequestLabels, onDecideApprovalRequest, approvalRequestLabels }: { parts: unknown[]; labels: AgentPanelLabels; toolLabels?: Record<string, string>; onSubmitSecretRequest?: AgentPanelProps['onSubmitSecretRequest']; onCancelSecretRequest?: AgentPanelProps['onCancelSecretRequest']; secretRequestLabels?: Partial<AgentSecretRequestLabels>; onDecideApprovalRequest?: AgentPanelProps['onDecideApprovalRequest']; approvalRequestLabels?: Partial<AgentApprovalRequestLabels> }) {
  const rendered: React.ReactNode[] = []
  let tools: AgentToolPart[] = []
  let toolGroupStart = 0
  const flushTools = () => {
    if (tools.length === 0) return
    rendered.push(<AgentToolActivity key={`tools-${toolGroupStart}`} parts={tools} labels={labels} toolLabels={toolLabels} />)
    tools = []
  }
  parts.forEach((value, index) => {
    if (!value || typeof value !== 'object' || typeof (value as { type?: unknown }).type !== 'string') return
    const part = value as { type: string; [key: string]: unknown }
    if (isAgentToolPart(part)) {
      if (tools.length === 0) toolGroupStart = index
      tools.push(part)
      return
    }
    if (part.type === 'step-start' || part.type === 'reasoning') return
    flushTools()
    if (isAgentSecretRequestPart(part)) {
      rendered.push(<AgentSecretRequestCard key={`secret-${part.requestId}-${part.status}`} request={part} labels={secretRequestLabels} onSubmit={onSubmitSecretRequest} onCancel={onCancelSecretRequest} />)
      return
    }
    if (isAgentApprovalRequestPart(part)) {
      rendered.push(<AgentApprovalRequestCard key={`approval-${part.approvalId}-${part.status}`} request={part} labels={approvalRequestLabels} onDecide={onDecideApprovalRequest} />)
      return
    }
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      rendered.push(<ChatMarkdown key={`text-${index}`}>{part.text}</ChatMarkdown>)
    }
  })
  flushTools()
  return <div className="space-y-2.5">{rendered}</div>
}

function isAgentApprovalRequestPart(part: { type: string; [key: string]: unknown }): part is AgentApprovalRequestPart & { [key: string]: unknown } {
  return part.type === 'approval-request'
    && typeof part.approvalId === 'string'
    && part.approvalId.trim().length > 0
    && typeof part.categoryLabel === 'string'
    && part.categoryLabel.trim().length > 0
    && typeof part.description === 'string'
    && part.description.trim().length > 0
    && (part.details === undefined || (Array.isArray(part.details) && part.details.every((detail) => (
      detail !== null
      && typeof detail === 'object'
      && typeof (detail as { label?: unknown }).label === 'string'
      && typeof (detail as { value?: unknown }).value === 'string'
    ))))
    && (part.status === 'pending' || part.status === 'approved' || part.status === 'rejected' || part.status === 'expired' || part.status === 'failed')
    && (part.decisionNote === undefined || typeof part.decisionNote === 'string')
    && (part.failureReason === undefined || typeof part.failureReason === 'string')
}

export type AgentApprovalRequestCardProps = {
  request: AgentApprovalRequestPart
  labels?: Partial<AgentApprovalRequestLabels>
  onDecide?: (approvalId: string, decision: 'approved' | 'rejected', note?: string) => void | Promise<void>
}

/** Inline, transcript-safe approval for a governed action. */
export function AgentApprovalRequestCard({ request, labels: labelOverrides, onDecide }: AgentApprovalRequestCardProps) {
  const labels = { ...DEFAULT_APPROVAL_REQUEST_LABELS, ...labelOverrides }
  const [deciding, setDeciding] = React.useState<'approved' | 'rejected' | null>(null)
  const [settledStatus, setSettledStatus] = React.useState<'approved' | 'rejected' | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const noteRef = React.useRef<HTMLInputElement>(null)
  const status = settledStatus ?? request.status

  const decide = React.useCallback(async (decision: 'approved' | 'rejected') => {
    if (!onDecide || deciding || status !== 'pending') return
    const note = noteRef.current?.value.trim() || undefined
    setError(null)
    setDeciding(decision)
    try {
      await onDecide(request.approvalId, decision, note)
      setSettledStatus(decision)
      if (noteRef.current) noteRef.current.value = ''
    } catch {
      setError(labels.failed)
    } finally {
      setDeciding(null)
    }
  }, [deciding, labels.failed, onDecide, request.approvalId, status])

  const statusText = status === 'approved'
    ? labels.approved
    : status === 'rejected'
      ? labels.rejected
      : status === 'expired'
        ? labels.expired
        : status === 'failed'
          ? labels.carryOutFailed
          : null

  // A carry-out failure is the one settled state the reader has to act on, so
  // it is the one that does not read as quiet grey afterthought text.
  const settledFailure = status === 'failed'

  return (
    <section className="rounded-xl border border-border bg-surface-raised p-3 shadow-sm" aria-label={labels.title}>
      <div className="flex items-start gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-subtle text-warning"><ShieldCheck size={17} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-fg">{labels.title}</p>
            <span className="rounded-full bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-fg-muted">{request.categoryLabel}</span>
          </div>
          <p className="mt-1 text-sm leading-5 text-fg-muted">{request.description}</p>
          {request.details?.length ? <dl className="mt-2 grid gap-1 rounded-lg bg-surface-muted p-2 text-xs">{request.details.map((detail) => <div key={`${detail.label}:${detail.value}`} className="grid grid-cols-[minmax(5rem,auto)_1fr] gap-2"><dt className="font-medium text-fg-muted">{detail.label}</dt><dd className="min-w-0 break-words text-fg">{detail.value}</dd></div>)}</dl> : null}
          {status === 'pending' ? (
            <div className="mt-3 space-y-2">
              <Input ref={noteRef} placeholder={labels.note} aria-label={labels.note} disabled={!onDecide || deciding !== null} />
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" onClick={() => void decide('approved')} disabled={!onDecide || deciding !== null}>{deciding === 'approved' ? <Loader2 className="size-4 animate-spin" /> : null}{deciding === 'approved' ? labels.deciding : labels.approve}</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => void decide('rejected')} disabled={!onDecide || deciding !== null}>{deciding === 'rejected' ? <Loader2 className="size-4 animate-spin" /> : null}{deciding === 'rejected' ? labels.deciding : labels.reject}</Button>
              </div>
            </div>
          ) : settledFailure ? (
            <div role="alert" className="mt-2 flex items-start gap-2 rounded-lg bg-danger-subtle p-2 text-xs text-danger">
              <AlertCircle size={14} className="mt-px shrink-0" />
              <div className="min-w-0">
                <p className="font-medium">{statusText}</p>
                {request.failureReason ? <p className="mt-0.5 break-words opacity-90">{request.failureReason}</p> : null}
                {request.decisionNote ? <p className="mt-0.5 break-words opacity-90">Note: {request.decisionNote}</p> : null}
              </div>
            </div>
          ) : <p className="mt-2 text-xs font-medium text-fg-muted">{statusText}{request.decisionNote ? ` Note: ${request.decisionNote}` : ''}</p>}
          {error ? <p role="alert" className="mt-2 text-xs text-danger">{error}</p> : null}
        </div>
      </div>
    </section>
  )
}

function isAgentSecretRequestPart(part: { type: string; [key: string]: unknown }): part is AgentSecretRequestPart & { [key: string]: unknown } {
  return part.type === 'secret-request'
    && typeof part.requestId === 'string'
    && part.requestId.trim().length > 0
    && typeof part.providerLabel === 'string'
    && part.providerLabel.trim().length > 0
    && typeof part.credentialLabel === 'string'
    && part.credentialLabel.trim().length > 0
    && typeof part.purpose === 'string'
    && part.purpose.trim().length > 0
    && (part.helpUrl === undefined || typeof part.helpUrl === 'string')
    && (part.status === 'pending' || part.status === 'stored' || part.status === 'expired')
}

function safeSecretHelpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (value.startsWith('/') && !value.startsWith('//')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

export type AgentSecretRequestCardProps = {
  request: AgentSecretRequestPart
  labels?: Partial<AgentSecretRequestLabels>
  onSubmit?: (requestId: string, secret: string) => void | Promise<void>
  onCancel?: (requestId: string) => void | Promise<void>
}

/**
 * Inline credential handoff for an assistant transcript. The password field is
 * uncontrolled: its value is read directly from the DOM, cleared before the
 * caller receives it, and never copied into React or transcript state.
 */
export function AgentSecretRequestCard({ request, labels: labelOverrides, onSubmit, onCancel }: AgentSecretRequestCardProps) {
  const labels = { ...DEFAULT_SECRET_REQUEST_LABELS, ...labelOverrides }
  const inputId = React.useId()
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [revealed, setRevealed] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [settledStatus, setSettledStatus] = React.useState<Exclude<AgentSecretRequestStatus, 'pending'> | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const requestIdentityRef = React.useRef(`${request.requestId}:${request.status}`)
  const status = settledStatus ?? request.status
  const helpUrl = safeSecretHelpUrl(request.helpUrl)

  const clearInput = React.useCallback(() => {
    if (inputRef.current) inputRef.current.value = ''
  }, [])

  React.useEffect(() => {
    const identity = `${request.requestId}:${request.status}`
    if (requestIdentityRef.current !== identity) {
      requestIdentityRef.current = identity
      clearInput()
      setRevealed(false)
      setSubmitting(false)
      setSettledStatus(null)
      setError(null)
    }
  }, [clearInput, request.requestId, request.status])

  React.useEffect(() => {
    return clearInput
  }, [clearInput])

  const submit = React.useCallback(async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!onSubmit || submitting || status !== 'pending') return
    const secret = inputRef.current?.value ?? ''
    if (secret.length === 0) {
      setError(labels.required)
      inputRef.current?.focus()
      return
    }
    clearInput()
    setRevealed(false)
    setError(null)
    setSubmitting(true)
    try {
      await onSubmit(request.requestId, secret)
      setSettledStatus('stored')
    } catch {
      setError(labels.failed)
      inputRef.current?.focus()
    } finally {
      clearInput()
      setSubmitting(false)
    }
  }, [clearInput, labels.failed, labels.required, onSubmit, request.requestId, status, submitting])

  const cancel = React.useCallback(async () => {
    if (!onCancel || submitting || status !== 'pending') return
    clearInput()
    setRevealed(false)
    setError(null)
    setSubmitting(true)
    try {
      await onCancel(request.requestId)
      setSettledStatus('expired')
    } catch {
      setError(labels.cancelFailed)
    } finally {
      clearInput()
      setSubmitting(false)
    }
  }, [clearInput, labels.cancelFailed, onCancel, request.requestId, status, submitting])

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm" aria-labelledby={`${inputId}-title`}>
      <div className="flex items-start gap-3 p-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-subtle text-primary"><KeyRound size={16} /></span>
        <div className="min-w-0 flex-1">
          <div id={`${inputId}-title`} className="text-sm font-semibold text-fg">{request.providerLabel}</div>
          <div className="mt-0.5 text-xs font-medium text-fg-muted">{request.credentialLabel}</div>
          <p className="mt-1.5 text-sm leading-relaxed text-fg-muted">{request.purpose}</p>
          {helpUrl ? helpUrl.startsWith('/') ? <UiLink href={helpUrl} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">{labels.help}</UiLink> : <a href={helpUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">{labels.help}<ExternalLink size={12} aria-hidden="true" /></a> : null}
        </div>
      </div>
      {status === 'pending' ? (
        <form onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); void cancel() } }} className="relative space-y-2.5 border-t border-border bg-bg-subtle p-3">
          <label htmlFor={inputId} className="sr-only">{request.credentialLabel}</label>
          <div className="relative">
            <Input ref={inputRef} id={inputId} type={revealed ? 'text' : 'password'} autoComplete="new-password" autoCapitalize="none" spellCheck={false} disabled={submitting || !onSubmit} aria-invalid={error ? true : undefined} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }} className="pr-11 font-mono" />
            <button type="button" onClick={() => setRevealed((value) => !value)} disabled={submitting || !onSubmit} aria-label={revealed ? labels.hide : labels.show} aria-pressed={revealed} className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-fg-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none">{revealed ? <EyeOff size={16} /> : <Eye size={16} />}</button>
          </div>
          {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => void cancel()} disabled={submitting || !onCancel}>{labels.cancel}</Button>
            <Button type="submit" size="sm" disabled={submitting || !onSubmit}>{submitting ? <><Loader2 size={14} className="animate-spin motion-reduce:animate-none" />{labels.submitting}</> : labels.submit}</Button>
          </div>
        </form>
      ) : (
        <div role="status" className={cn('flex items-center gap-2 border-t border-border px-3 py-2.5 text-sm font-medium', status === 'stored' ? 'bg-success-subtle text-success' : 'bg-bg-subtle text-fg-muted')}>
          {status === 'stored' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          {status === 'stored' ? labels.stored : labels.expired}
        </div>
      )}
    </section>
  )
}

type AgentToolPart = { type: string; toolName?: unknown; state?: unknown; input?: unknown; output?: unknown }

function isAgentToolPart(part: { type: string }): part is AgentToolPart {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-')
}

function agentToolName(part: AgentToolPart): string {
  return part.type === 'dynamic-tool' ? String(part.toolName ?? 'tool') : part.type.slice(5)
}

function agentToolRunning(part: AgentToolPart): boolean {
  const state = String(part.state ?? 'output-available')
  return state === 'input-streaming' || state === 'input-available'
}

function agentToolErrored(part: AgentToolPart): boolean {
  return String(part.state) === 'output-error' || (part.output as { ok?: boolean } | undefined)?.ok === false
}

/**
 * A multi-step run stays quiet in the transcript: the newest action and total
 * step count occupy one line, while the complete inputs/results remain one
 * click away. Applications keep their full durable audit trail separately.
 */
function AgentToolActivity({ parts, labels, toolLabels }: { parts: AgentToolPart[]; labels: AgentPanelLabels; toolLabels?: Record<string, string> }) {
  const [open, setOpen] = React.useState(false)
  const latest = parts.at(-1)!
  const latestName = agentToolName(latest)
  const running = parts.some(agentToolRunning)
  const errored = parts.some(agentToolErrored)
  const count = parts.length
  const status = running ? labels.working : `${count} ${count === 1 ? labels.step : labels.steps}`
  return <div className="text-sm"><button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex h-7 max-w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg"><span className={cn('size-1.5 shrink-0 rounded-full', running ? 'animate-pulse bg-primary' : errored ? 'bg-danger' : 'bg-success')} /><span className="shrink-0 font-medium">{status}</span><span aria-hidden className="text-fg-subtle">·</span><span className="min-w-0 truncate">{toolLabels?.[latestName] ?? latestName.replaceAll('_', ' ')}</span><ChevronRight size={12} className={cn('shrink-0 text-fg-subtle transition-transform', open && 'rotate-90')} /></button>{open ? <div className="mt-1.5 space-y-1.5 border-l border-border pl-2">{parts.map((part, index) => { const name = agentToolName(part); return <AgentToolCard key={`${name}-${index}`} name={name} label={toolLabels?.[name]} state={String(part.state ?? 'output-available')} input={part.input} output={part.output} inputLabel={labels.input} resultLabel={labels.result} /> })}</div> : null}</div>
}

function ChatImage({ src, alt, title }: Pick<React.ComponentProps<'img'>, 'src' | 'alt' | 'title'>) {
  if (typeof src !== 'string' || !src) return alt || null
  // Browsers remove ASCII tabs and newlines and treat leading backslashes as slashes.
  const url = src.replace(/[\t\n\r]/g, '').trim()
  if (!/^(?:[a-z][a-z0-9+.-]*:|[\/\\]{2})/i.test(url)) return <img src={url} alt={alt} title={title} />
  if (!/^(?:https?:\/\/|\/\/)/i.test(url)) return alt || null
  return <a href={url} title={title} target="_blank" rel="noreferrer" className="text-primary underline">{alt || src}</a>
}

export function ChatMarkdown({ children }: { children: string }) {
  return <div className="min-w-0 max-w-full space-y-2 overflow-hidden text-sm leading-relaxed text-fg [overflow-wrap:anywhere]"><Markdown remarkPlugins={[remarkGfm]} components={{ img: ChatImage, p: ({ children: content }) => <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{content}</p>, h1: ({ children: content }) => <h1 className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{content}</h1>, h2: ({ children: content }) => <h2 className="break-words text-base font-semibold [overflow-wrap:anywhere]">{content}</h2>, ul: ({ children: content }) => <ul className="min-w-0 list-disc space-y-1 pl-5">{content}</ul>, ol: ({ children: content }) => <ol className="min-w-0 list-decimal space-y-1 pl-5">{content}</ol>, code: ({ children: content }) => <code className="break-words rounded bg-bg-subtle px-1 py-0.5 font-mono text-[0.85em] text-primary [overflow-wrap:anywhere]">{content}</code>, pre: ({ children: content }) => <pre className="max-w-full overflow-x-hidden rounded-lg bg-overlay p-3 text-sm whitespace-pre-wrap break-words text-white [overflow-wrap:anywhere]">{content}</pre>, table: ({ children: content }) => <div className="max-w-full overflow-hidden"><table className="w-full table-fixed border-collapse text-sm">{content}</table></div>, th: ({ children: content }) => <th className="break-words border-b border-border px-2 py-1 text-left [overflow-wrap:anywhere]">{content}</th>, td: ({ children: content }) => <td className="break-words border-b border-border-subtle px-2 py-1 align-top [overflow-wrap:anywhere]">{content}</td>, a: ({ href, children: content }) => href?.startsWith('/') ? <UiLink href={href} className="break-words font-medium text-primary underline-offset-2 [overflow-wrap:anywhere] hover:underline">{content}</UiLink> : <a href={href} target="_blank" rel="noreferrer" className="break-words font-medium text-primary underline-offset-2 [overflow-wrap:anywhere] hover:underline">{content}</a> }}>{children}</Markdown></div>
}

export function AgentToolCard({ name, label, state, input, output, inputLabel = 'Input', resultLabel = 'Result' }: { name: string; label?: string; state: string; input?: unknown; output?: unknown; inputLabel?: string; resultLabel?: string }) {
  const [open, setOpen] = React.useState(false)
  const running = state === 'input-streaming' || state === 'input-available'
  const errored = state === 'output-error' || (output as { ok?: boolean } | undefined)?.ok === false
  return <div className="overflow-hidden rounded-lg border border-border bg-bg-subtle text-sm"><button type="button" onClick={() => setOpen((value) => !value)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-hover"><span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', errored ? 'bg-danger-subtle text-danger' : 'bg-primary-subtle text-primary')}><Database size={14} /></span><span className="min-w-0 flex-1 truncate font-medium text-fg">{label ?? name.replaceAll('_', ' ')}</span>{running ? <Loader2 size={14} className="animate-spin text-fg-subtle" /> : errored ? <AlertCircle size={14} className="text-danger" /> : <CheckCircle2 size={14} className="text-success" />}<ChevronRight size={14} className={cn('text-fg-subtle transition-transform', open && 'rotate-90')} /></button>{open ? <div className="space-y-2 border-t border-border px-3 py-2">{input !== undefined ? <AgentToolDetail label={inputLabel} value={input} /> : null}{output !== undefined ? <AgentToolDetail label={resultLabel} value={output} /> : null}</div> : null}</div>
}

function AgentToolDetail({ label, value }: { label: string; value: unknown }) {
  let text: string
  try { text = JSON.stringify(value, null, 2) } catch { text = String(value) }
  return <div className="min-w-0 max-w-full overflow-hidden"><div className="mb-1 text-[11px] font-semibold tracking-wide text-fg-subtle uppercase">{label}</div><pre className="max-h-60 max-w-full overflow-x-hidden overflow-y-auto rounded-md bg-surface p-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-fg [overflow-wrap:anywhere] ring-1 ring-border">{text}</pre></div>
}
