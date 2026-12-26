import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  SlidersHorizontal,
  TimerReset,
  Check,
  Copy,
  Download,
  History,
  ImagePlus,
  MessageSquarePlus,
  Pencil,
  Settings2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useNavigate } from './runtime';
import {
  assistAttachmentUrl,
  defaultPreferences,
  defaultGeneration,
  isAssistRunning,
  uploadAssistAttachment,
  useAssistAction,
  useAssistConversation,
  useAssistConversations,
  useAssistRequest,
  useAssistSettings,
  type AssistAttachment,
  type AssistMessage,
  type AssistSendPayload,
  type AssistSettings as Settings,
  type ChatPreferences,
} from './api';
import { ApiError } from './runtime';
import { confirm } from './runtime';
import { Loading, Select, TextInput } from './ui';
import { toastError } from './runtime';
import { AssistSettings } from './AssistSettings';
import { historySummary, retrySummary, sameGeneration } from './GenerationSettings';
import { useAssistText } from './strings';

type PendingSend = {
  id: string;
  key: string;
  payload: AssistSendPayload;
};
type ComposerDraft = {
  text: string;
  attachments: AssistAttachment[];
  pending?: PendingSend | null;
};
const draftKey = (id: string | null) => `mio.assist.draft.${id || 'new'}`;
function readDraft(id: string | null): ComposerDraft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey(id)) || 'null');
    const text = typeof saved?.text === 'string' ? saved.text : '';
    const attachments: AssistAttachment[] = Array.isArray(saved?.attachments)
      ? saved.attachments
      : [];
    const pending = saved?.pending;
    return {
      text,
      attachments,
      pending:
        pending?.id === id && typeof pending?.id === 'string' && typeof pending?.key === 'string'
          ? {
              id: pending.id,
              key: pending.key,
              // Earlier drafts stored the original composer beside the request key.
              payload: {
                content: pending.payload?.content ?? text.trim(),
                attachment_ids: pending.payload?.attachment_ids ?? attachments.map((a) => a.id),
                expected_channel_id: pending.payload?.expected_channel_id,
                expected_channel_revision: pending.payload?.expected_channel_revision,
                expected_generation: pending.payload?.expected_generation,
                expected_last_message_id: pending.payload?.expected_last_message_id,
              },
            }
          : null,
    };
  } catch {
    return { text: '', attachments: [] };
  }
}
function saveDraft(id: string | null, value: ComposerDraft) {
  try {
    if (!value.text && !value.attachments.length && value.pending === undefined)
      sessionStorage.removeItem(draftKey(id));
    else sessionStorage.setItem(draftKey(id), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
function readSavedConversation(): string | null {
  try {
    return localStorage.getItem('mio.assist.conversation');
  } catch {
    return null;
  }
}
function writeSavedConversation(id: string | null) {
  try {
    if (id) localStorage.setItem('mio.assist.conversation', id);
    else localStorage.removeItem('mio.assist.conversation');
  } catch {
    /* Storage may be disabled in sandboxed or private contexts. */
  }
}

const Message = memo(function Message({
  message,
  preferences,
}: {
  message: AssistMessage;
  preferences: ChatPreferences;
}) {
  const text = useAssistText();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
    } catch (error) {
      toastError(error);
    }
  };
  if (message.role === 'tool' || message.role === 'system')
    return (
      <details className="assist-tool-result">
        <summary>{message.role === 'tool' ? text('toolResult') : text('title')}</summary>
        <pre>{message.content}</pre>
      </details>
    );
  return (
    <article className={`assist-message ${message.role}`}>
      {preferences.message_style === 'document' ? (
        <strong className="assist-author">
          {message.role === 'user' ? text('you') : text('title')}
        </strong>
      ) : null}
      {message.attachment_ids?.length ? (
        <div className="assist-message-images">
          {message.attachment_ids.map((id) => (
            <a key={id} href={assistAttachmentUrl(id)} target="_blank" rel="noreferrer">
              <img src={assistAttachmentUrl(id)} alt={text('attach')} loading="lazy" />
            </a>
          ))}
        </div>
      ) : null}
      {message.content && !preferences.render_markdown ? (
        <div className="assist-plain">{message.content}</div>
      ) : message.content ? (
        <div className="assist-markdown">
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={{
              img: ({ alt }) => <span>{alt}</span>,
              a: ({ children, href }) => (
                <a href={href} target="_blank" rel="noreferrer noopener">
                  {children}
                </a>
              ),
            }}
          >
            {message.content}
          </Markdown>
        </div>
      ) : null}
      {message.tool_calls?.map((call) => (
        <details key={call.id} className="assist-tool-result">
          <summary>{call.function.name}</summary>
          <pre>{call.function.arguments}</pre>
        </details>
      ))}
      {message.content ? (
        <button
          className="btn ghost icon sm assist-copy"
          aria-label={copied ? text('copied') : text('copy')}
          onClick={() => void copy()}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      ) : null}
    </article>
  );
});

export function AssistChat({
  floating = false,
  onClose,
}: {
  floating?: boolean;
  onClose?: () => void;
}) {
  const text = useAssistText();
  const navigate = useNavigate();
  const settings = useAssistSettings();
  const conversations = useAssistConversations();
  const [selected, select] = useState<string | null>(readSavedConversation);
  const conversation = useAssistConversation(selected);
  const action = useAssistAction();
  const resetAction = action.reset;
  const configAction = useAssistAction<Settings>();
  const request = useAssistRequest();
  const [showSettings, setShowSettings] = useState(false);
  const [showGeneration, setShowGeneration] = useState(false);
  const [history, setHistory] = useState(false);
  const [search, setSearch] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [rename, setRename] = useState('');
  const [initial] = useState(() => readDraft(selected));
  const [draft, setDraft] = useState(initial.text);
  const [attachments, setAttachments] = useState(initial.attachments);
  const drafts = useRef(new Map<string | null, ComposerDraft>());
  const [storageFailed, setStorageFailed] = useState(false);
  const remember = useCallback((id: string | null, value: ComposerDraft) => {
    drafts.current.set(id, value);
    setStorageFailed(!saveDraft(id, value));
  }, []);
  const [uploading, setUploading] = useState(false);
  const [unknown, setUnknown] = useState(!!initial.pending);
  const [notReceived, setNotReceived] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [sendError, setSendError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const sending = useRef(false);
  const composerEpoch = useRef(0);
  const pendingSend = useRef<PendingSend | null>(initial.pending || null);
  const current = conversation.data;
  const running = isAssistRunning(current);
  const active = settings.data?.channels.find((c) => c.id === settings.data?.active_channel_id);
  const channelLabel = (id?: string, revision?: string) => {
    const channel = settings.data?.channels.find((c) => c.id === id);
    if (!channel || (revision && revision !== channel.revision))
      return settings.isPending ? '…' : text('originalGone');
    return `${channel.name} · ${channel.model}`;
  };
  const original = unknown ? pendingSend.current?.payload : undefined;
  const channelChanged =
    !!original?.expected_channel_id &&
    !settings.isPending &&
    (original.expected_channel_id !== active?.id ||
      (!!original.expected_channel_revision &&
        original.expected_channel_revision !== active?.revision));
  const generation = settings.data?.generation ?? defaultGeneration;
  const generationChanged =
    !!original?.expected_generation &&
    !settings.isPending &&
    !sameGeneration(original.expected_generation, generation);
  const retryWait = current?.run.status === 'running' ? current.run.retry_pending : null;
  const loadingHistory = !!(
    settings.data?.generation &&
    selected &&
    (!current || conversation.isError)
  );
  const latestMessage = current?.messages.at(-1)?.id ?? '';
  const contextChanged =
    original?.expected_last_message_id !== undefined &&
    !!current &&
    original.expected_last_message_id !== latestMessage;
  const changed = channelChanged || generationChanged || contextChanged;
  const showNext =
    active &&
    (running || unknown) &&
    (channelChanged || (running && current?.run.channel_id !== active.id));
  const preferences = settings.data?.preferences ?? defaultPreferences;
  const canSend = !(
    action.isPending ||
    configAction.isPending ||
    loadingHistory ||
    settings.isError ||
    running ||
    unknown ||
    recovering ||
    uploading ||
    !active?.model ||
    (!draft.trim() && !attachments.length)
  );
  const restoreDraft = useCallback(
    (id: string | null) => {
      composerEpoch.current++;
      sending.current = false;
      resetAction();
      const restored = drafts.current.get(id) ?? readDraft(id);
      select(id);
      setDraft(restored.text);
      setAttachments(restored.attachments);
      setUnknown(!!restored.pending);
      setNotReceived(false);
      setRecovering(false);
      setUploading(false);
      pendingSend.current = restored.pending || null;
      setSendError('');
      setHistory(false);
      follow.current = true;
      writeSavedConversation(id);
    },
    [resetAction],
  );
  const choose = (id: string | null) => {
    if (sending.current || uploading || recovering) return;
    restoreDraft(id);
  };
  useEffect(() => {
    remember(selected, { text: draft, attachments, pending: pendingSend.current });
  }, [selected, draft, attachments, unknown, action.isPending, remember]);
  useEffect(() => {
    if (conversation.error instanceof ApiError && conversation.error.status === 404) {
      restoreDraft(null);
    }
  }, [conversation.error, restoreDraft]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [current?.messages.length, current?.run.status, selected, preferences, history]);
  const delivered = (pending: PendingSend) => {
    if (pendingSend.current !== pending) return;
    pendingSend.current = null;
    remember(pending.id, { text: '', attachments: [], pending: null });
    setDraft('');
    setAttachments([]);
    setUnknown(false);
    setNotReceived(false);
    setSendError('');
    follow.current = true;
  };
  const submitPending = async (pending: PendingSend) => {
    const reply = await action.mutateAsync({
      path: `/conversations/${encodeURIComponent(pending.id)}/messages`,
      body: { ...pending.payload, idempotency_key: pending.key },
    });
    if (
      reply?.id !== pending.id ||
      !reply.run?.status ||
      !Array.isArray(reply.messages) ||
      ((pending.payload.expected_generation || reply.run.request_key) &&
        reply.run.request_key !== pending.key)
    )
      throw new Error(text('missingDraftReceipt'));
    delivered(pending);
    input.current?.focus();
  };
  const sendFailure = (error: unknown) => {
    if (error instanceof ApiError && error.kind === 'assist_context_changed') {
      void conversation.refetch();
      return text('contextChanged');
    }
    if (error instanceof ApiError && error.kind === 'assist_generation_changed') {
      void settings.refetch();
      return text('generationChanged');
    }
    if (error instanceof ApiError && error.kind === 'assist_channel_changed') {
      void settings.refetch();
      return text('channelChanged');
    }
    return (error as Error).message;
  };
  const recover = async (mode: 'check' | 'edit' | 'retry' = 'check') => {
    const pending = pendingSend.current;
    if (!pending || sending.current || recovering) return;
    if (mode !== 'check' && !notReceived) return;
    if (
      mode === 'retry' &&
      (loadingHistory || changed || !active?.model || settings.isError || running)
    )
      return;
    const epoch = composerEpoch.current;
    sending.current = true;
    setRecovering(true);
    setSendError('');
    try {
      const receipt = await request.mutateAsync({
        id: pending.id,
        key: pending.key,
        withdraw: mode === 'edit',
      });
      if (composerEpoch.current !== epoch) return;
      if (receipt.conversation?.id !== pending.id || typeof receipt.found !== 'boolean')
        throw new Error(text('requestUnknown'));
      if (receipt.found) {
        delivered(pending);
      } else if (receipt.status === 'withdrawn') {
        pendingSend.current = null;
        remember(pending.id, { text: draft, attachments, pending: null });
        setUnknown(false);
        setNotReceived(false);
        input.current?.focus();
      } else {
        if (receipt.status !== 'not_found' || mode === 'edit')
          throw new Error(text('requestUnknown'));
        setNotReceived(true);
        if (mode === 'retry' && active) {
          // Bind older drafts to the destination shown at explicit retry time.
          pending.payload.expected_channel_id ??= active.id;
          pending.payload.expected_channel_revision ??= active.revision;
          pending.payload.expected_generation ??= settings.data?.generation;
          if (settings.data?.generation) pending.payload.expected_last_message_id ??= latestMessage;
          remember(pending.id, { text: draft, attachments, pending });
          setNotReceived(false);
          await submitPending(pending);
        }
      }
    } catch (error) {
      if (composerEpoch.current !== epoch) return;
      setNotReceived(
        mode === 'retry' && error instanceof ApiError && error.status < 500 && error.status !== 408,
      );
      setSendError(sendFailure(error));
    } finally {
      if (composerEpoch.current === epoch) {
        sending.current = false;
        setRecovering(false);
      }
    }
  };
  const send = async () => {
    if (sending.current || !canSend || !active) return;
    sending.current = true;
    const epoch = composerEpoch.current;
    setSendError('');
    const payload = {
      content: draft.trim(),
      attachment_ids: attachments.map((a) => a.id),
      expected_channel_id: active.id,
      expected_channel_revision: active.revision,
      expected_generation: settings.data?.generation,
      expected_last_message_id: settings.data?.generation ? latestMessage : undefined,
    };
    try {
      let id = selected;
      if (!id) {
        const created = await action.mutateAsync({ path: '/conversations', body: {} });
        if (composerEpoch.current !== epoch) return;
        if (!created?.id) throw new Error(text('requestUnknown'));
        id = created.id;
        select(id);
        writeSavedConversation(id);
        remember(null, { text: '', attachments: [] });
      }
      const key = crypto.randomUUID();
      const pending = { id, key, payload };
      pendingSend.current = pending;
      remember(id, { text: draft, attachments, pending });
      await submitPending(pending);
    } catch (error) {
      if (composerEpoch.current !== epoch) return;
      if (
        pendingSend.current &&
        (!(error instanceof ApiError) || error.status >= 500 || error.status === 408)
      ) {
        setUnknown(true);
      } else if (pendingSend.current) {
        remember(pendingSend.current.id, { text: draft, attachments, pending: null });
        pendingSend.current = null;
      }
      setSendError(sendFailure(error));
    } finally {
      if (composerEpoch.current === epoch) sending.current = false;
    }
  };
  const addFiles = async (files: File[]) => {
    if (uploading || running || sending.current || unknown) return;
    if (
      files.length + attachments.length > 4 ||
      files.some(
        (f) =>
          !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.type) ||
          f.size > 8 * 1024 * 1024,
      )
    ) {
      setSendError(text('imageLimit'));
      return;
    }
    setUploading(true);
    const epoch = composerEpoch.current;
    setSendError('');
    try {
      for (const file of files) {
        const result = await uploadAssistAttachment(file);
        if (composerEpoch.current !== epoch) return;
        setAttachments((previous) => [...previous, result]);
      }
    } catch (error) {
      if (composerEpoch.current === epoch) setSendError((error as Error).message);
    } finally {
      if (composerEpoch.current === epoch) setUploading(false);
    }
  };
  const exportChat = () => {
    if (!current) return;
    const blob = new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${current.title.replace(/[\\/:*?"<>|]/g, '_') || 'conversation'}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section
      className={`assist-chat ${floating ? 'is-floating' : 'is-page'}`}
      data-history={preferences.history_position}
      data-wide={preferences.wide_chat}
      data-style={preferences.message_style}
      data-font={preferences.font_size}
      aria-label={text('title')}
    >
      <header className="assist-header" data-assist-drag>
        <button
          className="btn ghost icon"
          aria-label={text('history')}
          aria-expanded={history}
          onClick={() => setHistory(!history)}
        >
          <History size={18} />
        </button>
        <strong className="assist-title">{current?.title || text('title')}</strong>
        <button
          className="btn ghost icon"
          aria-label={text('newChat')}
          disabled={uploading || action.isPending || recovering}
          onClick={() => choose(null)}
        >
          <MessageSquarePlus size={18} />
        </button>
        {current ? (
          <button
            className="btn ghost icon assist-export"
            aria-label={text('export')}
            onClick={exportChat}
          >
            <Download size={17} />
          </button>
        ) : null}
        <button
          className="btn assist-settings-button"
          aria-label={text('settings')}
          disabled={configAction.isPending || action.isPending || settings.isError}
          onClick={() => setShowSettings(true)}
        >
          <Settings2 size={16} />
          {text('settings')}
        </button>
        {onClose ? (
          <button className="btn ghost icon" aria-label={text('close')} onClick={onClose}>
            <X size={18} />
          </button>
        ) : null}
      </header>
      <div className={`assist-workspace ${history ? 'history-open' : ''}`}>
        {history ? (
          <aside className="assist-history" aria-label={text('history')}>
            <TextInput
              value={search}
              onChange={setSearch}
              placeholder={text('search')}
              aria-label={text('search')}
            />
            <div className="assist-history-list">
              {(conversations.data?.items || [])
                .filter((c) => c.title.toLowerCase().includes(search.toLowerCase()))
                .map((c) => (
                  <div
                    className={`assist-history-item ${c.id === selected ? 'active' : ''}`}
                    key={c.id}
                  >
                    {renaming === c.id ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (rename.trim())
                            action.mutate(
                              {
                                path: `/conversations/${c.id}`,
                                method: 'PATCH',
                                body: { title: rename.trim() },
                              },
                              { onSuccess: () => setRenaming(null), onError: toastError },
                            );
                        }}
                      >
                        <TextInput
                          autoFocus
                          value={rename}
                          onChange={setRename}
                          maxLength={120}
                          aria-label={text('rename')}
                        />
                        <button
                          className="btn ghost icon sm"
                          type="submit"
                          aria-label={text('save')}
                        >
                          <Check size={14} />
                        </button>
                      </form>
                    ) : (
                      <button
                        className="btn ghost assist-history-title"
                        onClick={() => choose(c.id)}
                      >
                        {c.title || text('untitled')}
                      </button>
                    )}
                    <div className="assist-history-actions">
                      <button
                        className="btn ghost icon sm"
                        aria-label={text('rename')}
                        onClick={() => {
                          setRenaming(c.id);
                          setRename(c.title);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        className="btn ghost icon sm"
                        aria-label={text('remove')}
                        onClick={async () => {
                          if (
                            !(await confirm({
                              title: text('deleteChat'),
                              description: text('deleteHint'),
                              confirmLabel: text('remove'),
                              danger: true,
                            }))
                          )
                            return;
                          action.mutate(
                            { path: `/conversations/${c.id}`, method: 'DELETE' },
                            {
                              onSuccess: () => {
                                drafts.current.delete(c.id);
                                saveDraft(c.id, { text: '', attachments: [] });
                                if (selected === c.id) choose(null);
                              },
                              onError: toastError,
                            },
                          );
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
            {!conversations.isPending && !conversations.data?.items.length ? (
              <p className="muted">{text('noneHistory')}</p>
            ) : null}
            {conversations.isError ? (
              <button className="btn" onClick={() => void conversations.refetch()}>
                {text('retryRead')}
              </button>
            ) : null}
          </aside>
        ) : null}
        <div className="assist-main">
          <div
            className="assist-log"
            ref={log}
            role="log"
            aria-label={text('history')}
            aria-live="polite"
            onScroll={() => {
              const node = log.current;
              if (node)
                follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
            }}
          >
            {selected && conversation.isPending ? (
              <Loading />
            ) : !current?.messages.length ? (
              <div className="assist-empty">
                <h2>{text('empty')}</h2>
                {!active?.model ? (
                  <button className="btn" onClick={() => setShowSettings(true)}>
                    <PlusMark />
                    {text('addChannel')}
                  </button>
                ) : null}
              </div>
            ) : (
              current.messages.map((message) => (
                <Message key={message.id} message={message} preferences={preferences} />
              ))
            )}
            {conversation.isError ? (
              <p className="notice error" role="alert">
                {conversation.error.message}
                <button className="btn" onClick={() => void conversation.refetch()}>
                  {text('retryRead')}
                </button>
              </p>
            ) : null}
            {current?.run.status === 'waiting_approval'
              ? current.run.pending_calls
                  ?.filter((call) => call.status === 'pending')
                  .map((call) => (
                    <div className="assist-approval" key={call.id}>
                      <strong>{text('toolRequest')}</strong>
                      {current.run.channel_id ? (
                        <div className="assist-channel-line">
                          <span>{text('runChannel')}</span>
                          <b>{channelLabel(current.run.channel_id)}</b>
                        </div>
                      ) : null}
                      <p>{call.summary || call.name}</p>
                      <details>
                        <summary>{text('toolDetails')}</summary>
                        <pre>{JSON.stringify(call.arguments, null, 2)}</pre>
                      </details>
                      <div className="row">
                        <button
                          className="btn"
                          disabled={action.isPending}
                          onClick={() =>
                            action.mutate(
                              {
                                path: `/conversations/${selected}/approval`,
                                body: { call_id: call.id, approved: false },
                              },
                              { onError: toastError },
                            )
                          }
                        >
                          {text('reject')}
                        </button>
                        <button
                          className="btn primary"
                          disabled={action.isPending}
                          onClick={() =>
                            action.mutate(
                              {
                                path: `/conversations/${selected}/approval`,
                                body: { call_id: call.id, approved: true },
                              },
                              { onError: toastError },
                            )
                          }
                        >
                          {text('allow')}
                        </button>
                      </div>
                    </div>
                  ))
              : null}
            {retryWait ? (
              <div className="assist-waiting-retry" role="status">
                <TimerReset size={17} />
                <div>
                  <strong>
                    {text('waitingRetry')
                      .replace('{status}', String(retryWait.status))
                      .replace('{delay}', String(retryWait.delay_seconds))
                      .replace('{attempt}', String(retryWait.attempt))}
                  </strong>
                  {current?.run.channel_id ? (
                    <span>{channelLabel(current.run.channel_id)}</span>
                  ) : null}
                </div>
              </div>
            ) : current?.run.status === 'running' ? (
              <p className="assist-working" role="status">
                {text('running')}
                {current.run.channel_id ? ' · ' + channelLabel(current.run.channel_id) : null}
              </p>
            ) : null}
            {current?.run.generation &&
            current.run.rounds !== undefined &&
            current.run.rounds > 0 ? (
              <p className="assist-call-usage">
                {text('callUsage')
                  .replace('{used}', String(current.run.rounds))
                  .replace('{limit}', String(current.run.generation.max_calls))}
                {current.run.retries_used
                  ? ' · ' + text('tried').replace('{n}', String(current.run.retries_used))
                  : null}
              </p>
            ) : null}
            {current?.run.status === 'interrupted' ? (
              <p className="notice warn" role="status">
                {text('interrupted')}
              </p>
            ) : null}
            {current?.run.status === 'stopped' ? (
              <p className="muted" role="status">
                {text('stopped')}
              </p>
            ) : null}
            {current?.run.error ? (
              <p className="notice error" role="alert">
                {current.run.error_kind === 'assist_channel_changed'
                  ? text('runChannelChanged')
                  : current.run.error}
              </p>
            ) : null}
          </div>
          <div className="assist-compose-wrap">
            {settings.isError ? (
              <div className="notice error" role="alert">
                {settings.error.message}
                <button className="btn sm" onClick={() => void settings.refetch()}>
                  {text('retryRead')}
                </button>
              </div>
            ) : null}
            {unknown ? (
              <div className="assist-recovery" role="alert">
                <strong>{notReceived ? text('requestNotReceived') : text('requestUnknown')}</strong>
                {original?.expected_channel_id || (notReceived && active) ? (
                  <div className="assist-channel-line">
                    <span>
                      {text(original?.expected_channel_id ? 'originalChannel' : 'retryChannel')}
                    </span>
                    <b>
                      {channelLabel(
                        original?.expected_channel_id ?? active?.id,
                        original?.expected_channel_revision,
                      )}
                    </b>
                  </div>
                ) : null}
                {notReceived ? (
                  <p>
                    {text(
                      channelChanged
                        ? 'editToChange'
                        : generationChanged
                          ? 'editGeneration'
                          : contextChanged
                            ? 'contextChanged'
                            : 'editRequestHint',
                    )}
                  </p>
                ) : null}
                {sendError ? <p className="notice error">{sendError}</p> : null}
                <div className="assist-recovery-actions">
                  <button
                    className={`btn sm ${notReceived ? 'ghost' : 'primary'}`}
                    disabled={recovering}
                    onClick={() => void recover()}
                  >
                    {recovering
                      ? text('running')
                      : text(notReceived ? 'checkAgain' : 'checkRequest')}
                  </button>
                  {notReceived ? (
                    <button
                      className={`btn sm ${changed ? 'primary' : ''}`}
                      disabled={recovering}
                      onClick={() => void recover('edit')}
                    >
                      {text('editRequest')}
                    </button>
                  ) : null}
                  {notReceived &&
                  !changed &&
                  !loadingHistory &&
                  active?.model &&
                  !settings.isError &&
                  !running ? (
                    <button
                      className="btn sm primary"
                      disabled={recovering}
                      onClick={() => void recover('retry')}
                    >
                      {text('retrySameRequest')}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : sendError ? (
              <p className="notice error" role="alert">
                {sendError}
              </p>
            ) : null}
            {storageFailed && (draft || attachments.length || unknown) ? (
              <p className="notice" role="status">
                {text('storageWarning')}
              </p>
            ) : null}
            {!running &&
            !unknown &&
            settings.data?.generation &&
            active &&
            (!selected || current) ? (
              <button
                type="button"
                className="assist-context-link btn ghost sm"
                disabled={action.isPending || configAction.isPending || settings.isError}
                onClick={() => setShowGeneration(true)}
              >
                <SlidersHorizontal size={14} />
                <span>{text('generation')}</span>
                <span>
                  {historySummary(text, generation, current?.messages ?? [])} ·{' '}
                  {retrySummary(text, generation)}
                </span>
              </button>
            ) : null}
            <form
              className="assist-composer"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
              onPaste={(event) => {
                const files = [...event.clipboardData.files].filter((file) =>
                  file.type.startsWith('image/'),
                );
                if (files.length) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                void addFiles([...event.dataTransfer.files]);
              }}
            >
              {attachments.length ? (
                <div className="assist-attachments">
                  {attachments.map((file) => (
                    <div key={file.id}>
                      <img src={file.url || assistAttachmentUrl(file.id)} alt={file.name} />
                      <button
                        type="button"
                        className="btn ghost icon sm"
                        aria-label={text('removeAttachment')}
                        disabled={unknown || action.isPending}
                        onClick={() => setAttachments(attachments.filter((a) => a.id !== file.id))}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <textarea
                ref={input}
                rows={3}
                aria-label={text('placeholder')}
                placeholder={text('placeholder')}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                readOnly={unknown || action.isPending}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Enter' ||
                    event.shiftKey ||
                    event.altKey ||
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  )
                    return;
                  if (
                    preferences.send_shortcut === 'enter' ||
                    (preferences.send_shortcut === 'ctrl_enter' && (event.ctrlKey || event.metaKey))
                  ) {
                    event.preventDefault();
                    if (!event.repeat) void send();
                  }
                }}
              />
              <div className="assist-composer-actions">
                <input
                  ref={upload}
                  hidden
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={(event) => {
                    void addFiles([...(event.target.files || [])]);
                    event.target.value = '';
                  }}
                />
                <button
                  className="btn ghost icon"
                  type="button"
                  aria-label={text('attach')}
                  disabled={running || uploading || unknown}
                  onClick={() => upload.current?.click()}
                >
                  <ImagePlus size={18} />
                </button>
                {unknown || running ? (
                  showNext ? (
                    <span className="assist-next-channel">
                      {text('nextChannel')} · {channelLabel(active.id)}
                    </span>
                  ) : null
                ) : settings.data?.channels.length ? (
                  <Select
                    aria-label={text('chooseChannel')}
                    value={settings.data.active_channel_id}
                    disabled={action.isPending || configAction.isPending || settings.isError}
                    options={settings.data.channels.map((c) => ({
                      value: c.id,
                      label: `${c.name} · ${c.model}`,
                    }))}
                    onChange={(id) => {
                      const { storage_path: _path, ...body } = settings.data!;
                      configAction.mutate(
                        {
                          path: '/settings',
                          method: 'PUT',
                          body: { ...body, active_channel_id: id },
                        },
                        {
                          onError: (error) =>
                            toastError(
                              error instanceof ApiError && error.kind === 'assist_settings_changed'
                                ? text('refreshSettings')
                                : error,
                            ),
                        },
                      );
                    }}
                  />
                ) : (
                  <button
                    className="btn ghost sm"
                    type="button"
                    onClick={() => setShowSettings(true)}
                  >
                    {text('chooseChannel')}
                  </button>
                )}
                <span className="spacer" />
                {running ? (
                  <button
                    className={retryWait ? 'btn sm' : 'btn icon'}
                    type="button"
                    aria-label={text(retryWait ? 'retryStopped' : 'stop')}
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate(
                        { path: `/conversations/${selected}/stop`, body: {} },
                        { onError: toastError },
                      )
                    }
                  >
                    <Square size={17} />
                    {retryWait ? text('retryStopped') : null}
                  </button>
                ) : (
                  <button
                    className="btn primary icon"
                    type="submit"
                    aria-label={text('send')}
                    disabled={!canSend}
                  >
                    <ArrowUp size={19} />
                  </button>
                )}
              </div>
            </form>
            {!unknown && !running ? (
              <small className="assist-compose-hint">
                {uploading || configAction.isPending
                  ? text('running')
                  : text(
                      preferences.send_shortcut === 'button'
                        ? 'buttonDraftHint'
                        : preferences.send_shortcut === 'ctrl_enter'
                          ? 'ctrlDraftHint'
                          : 'draftHint',
                    )}
              </small>
            ) : null}
          </div>
        </div>
      </div>
      {(showSettings || showGeneration) && settings.data ? (
        <AssistSettings
          settings={settings.data}
          initialTab={showGeneration ? 'generation' : active?.model ? 'preferences' : 'channels'}
          messages={running || unknown ? undefined : (current?.messages ?? [])}
          onClose={() => {
            setShowSettings(false);
            setShowGeneration(false);
          }}
          onModeChange={(mode) => {
            if (mode === 'page') navigate('/extensions/ai-assist');
            else if (!floating) navigate('/');
          }}
        />
      ) : null}
    </section>
  );
}

function PlusMark() {
  return <MessageSquarePlus size={16} />;
}
