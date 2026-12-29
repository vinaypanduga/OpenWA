import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Loader2, Pencil, Plus, Send, Trash2, X } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import {
  useCreateScheduledMessageMutation,
  useDeleteScheduledMessageMutation,
  useCustomGroupsQuery,
  useScheduledMessagesQuery,
  useSessionsQuery,
} from '../hooks/queries';
import type { ScheduledMessage, ScheduledMessageScheduleType, ScheduledMessageType } from '../services/api';
import './ScheduledMessages.css';

const toLocalInput = (date: Date) => {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
};
const formatCalendarDate = (date: string) => {
  const [year, month, day] = date.split('-');
  return `${day}-${month}-${year}`;
};

const WEEKDAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 0, label: 'Sun' },
];

const MIN_DELAY_SECONDS = 2;
const MAX_DELAY_SECONDS = 10;

const toLocalTime = (date: Date) =>
  `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

const scheduledMessagePreview = (messageType: ScheduledMessageType, content: Record<string, unknown>) => {
  if (messageType === 'text') return typeof content.text === 'string' ? content.text : '';
  if (messageType === 'poll') {
    const poll = content.poll as { name?: unknown; options?: unknown } | undefined;
    const name = typeof poll?.name === 'string' ? poll.name : 'Poll';
    const count = Array.isArray(poll?.options) ? poll.options.length : 0;
    return `${name}${count ? ` · ${count} options` : ''}`;
  }

  const caption = typeof content.caption === 'string' ? content.caption.trim() : '';
  const media = content[messageType];
  if (caption) return caption;
  if (!media || typeof media !== 'object') return `${messageType} message`;

  const { filename, url, base64 } = media as Record<string, unknown>;
  if (typeof filename === 'string' && filename.trim()) return filename;
  if (typeof url === 'string' && url.trim()) return url;
  if (typeof base64 === 'string' && base64) return `Uploaded ${messageType}`;
  return `${messageType} message`;
};

export function ScheduledMessages() {
  useDocumentTitle('Scheduled Messages');
  const { canWrite } = useRole();
  const toast = useToast();
  const { data: sessions = [], isLoading: loadingSessions } = useSessionsQuery();
  const [sessionId, setSessionId] = useState('');
  const [customGroupId, setCustomGroupId] = useState('');
  const [name, setName] = useState('');
  const [messageType, setMessageType] = useState<ScheduledMessageType>('video');
  const [text, setText] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [caption, setCaption] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState(['', '']);
  const [allowMultipleAnswers, setAllowMultipleAnswers] = useState(false);
  const [scheduleType, setScheduleType] = useState<ScheduledMessageScheduleType | 'custom'>('once');
  const [scheduledAt, setScheduledAt] = useState(() => toLocalInput(new Date(Date.now() + 5 * 60_000)));
  const [recurrenceDays, setRecurrenceDays] = useState<number[]>([new Date().getDay()]);
  const [recurrenceTime, setRecurrenceTime] = useState(() => toLocalTime(new Date(Date.now() + 5 * 60_000)));
  const [customDates, setCustomDates] = useState<string[]>([]);
  const [customDateInput, setCustomDateInput] = useState('');
  const [draftSource, setDraftSource] = useState<{ mode: 'edit' | 'reschedule'; schedule: ScheduledMessage } | null>(
    null,
  );
  const editing = draftSource?.mode === 'edit' ? draftSource.schedule : null;
  const rescheduling = draftSource?.mode === 'reschedule';
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'pending' | 'processing'>('all');
  const editor = useRef<HTMLElement>(null);
  const browserTimezone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', []);
  const timezone = editing?.timezone || browserTimezone;
  const minDelaySeconds = MIN_DELAY_SECONDS;
  const maxDelaySeconds = MAX_DELAY_SECONDS;

  useEffect(() => {
    if (!sessionId && sessions.length) setSessionId(sessions[0].id);
  }, [sessionId, sessions]);

  const { data: customGroups = [], isLoading: loadingCustomGroups } = useCustomGroupsQuery(sessionId, !!sessionId);
  const { data: schedules = [], isLoading: loadingSchedules } = useScheduledMessagesQuery(sessionId, !!sessionId);
  const createMutation = useCreateScheduledMessageMutation();
  const deleteMutation = useDeleteScheduledMessageMutation();
  const visibleSchedules =
    statusFilter === 'all' ? schedules : schedules.filter(schedule => schedule.status === statusFilter);
  const editingMedia =
    draftSource?.schedule.messageType === messageType
      ? (draftSource.schedule.content[messageType] as { base64?: string; filename?: string } | undefined)
      : undefined;
  const customGroupNameById = useMemo(() => new Map(customGroups.map(group => [group.id, group.name])), [customGroups]);

  useEffect(() => {
    if (!customGroupId && customGroups.length) setCustomGroupId(customGroups[0].id);
    if (!draftSource && customGroupId && !customGroups.some(group => group.id === customGroupId))
      setCustomGroupId(customGroups[0]?.id || '');
  }, [customGroupId, customGroups, draftSource]);

  const resetEditor = () => {
    setDraftSource(null);
    if (draftSource) {
      setScheduleType('once');
      setScheduledAt(toLocalInput(new Date(Date.now() + 5 * 60_000)));
    }
    setName('');
    setText('');
    setMediaUrl('');
    setCaption('');
    setPollQuestion('');
    setPollOptions(['', '']);
    setAllowMultipleAnswers(false);
    setCustomDates([]);
    setCustomDateInput('');
  };

  const loadCampaign = (schedule: ScheduledMessage, mode: 'edit' | 'reschedule') => {
    setDraftSource({ mode, schedule });
    setName(schedule.name);
    setCustomGroupId(schedule.customGroupId);
    setMessageType(schedule.messageType);
    if (mode === 'reschedule') {
      const upcoming = new Date(Date.now() + 5 * 60_000);
      setScheduleType('once');
      setScheduledAt('');
      setRecurrenceDays([upcoming.getDay()]);
      setRecurrenceTime(toLocalTime(upcoming));
    } else {
      setScheduleType(schedule.scheduleType);
      setScheduledAt(toLocalInput(new Date(schedule.scheduledAt)));
      setRecurrenceDays(schedule.recurrenceDays ?? [new Date(schedule.scheduledAt).getDay()]);
      setRecurrenceTime(schedule.recurrenceTime ?? toLocalTime(new Date(schedule.scheduledAt)));
    }
    const media = schedule.content[schedule.messageType] as { url?: string } | undefined;
    const poll = schedule.content.poll as
      { name?: string; options?: string[]; allowMultipleAnswers?: boolean } | undefined;
    setText(typeof schedule.content.text === 'string' ? schedule.content.text : '');
    setMediaUrl(media?.url ?? '');
    setCaption(typeof schedule.content.caption === 'string' ? schedule.content.caption : '');
    setPollQuestion(poll?.name ?? '');
    setPollOptions(poll?.options ?? ['', '']);
    setAllowMultipleAnswers(poll?.allowMultipleAnswers === true);
    setCustomDates([]);
    setCustomDateInput('');
    editor.current?.scrollIntoView({ block: 'start' });
    editor.current?.focus({ preventScroll: true });
  };

  const save = async () => {
    if (!sessionId || !customGroupNameById.has(customGroupId) || !name.trim()) return;
    let scheduledAtIso: string | undefined;
    if (scheduleType === 'once') {
      const localDate = new Date(scheduledAt);
      if (Number.isNaN(localDate.getTime()) || localDate.getTime() <= Date.now()) {
        toast.error('Choose a future date and time');
        return;
      }
      scheduledAtIso = localDate.toISOString();
    } else if (scheduleType === 'weekly' && !recurrenceDays.length) {
      toast.error('Select at least one weekday');
      return;
    }
    if (scheduleType === 'custom' && (!customDates.length || !recurrenceTime)) {
      toast.error('Select at least one date and a send time');
      return;
    }
    const cleanedPollOptions = pollOptions.map(option => option.trim()).filter(Boolean);
    if (messageType === 'poll' && (!pollQuestion.trim() || cleanedPollOptions.length < 2)) {
      toast.error('Enter a poll question and at least two options');
      return;
    }
    const content =
      messageType === 'text'
        ? { text: text.trim() }
        : messageType === 'poll'
          ? {
              poll: {
                name: pollQuestion.trim(),
                options: cleanedPollOptions,
                allowMultipleAnswers,
              },
            }
          : {
              [messageType]: mediaUrl.trim() ? { url: mediaUrl.trim() } : editingMedia,
              caption: caption.trim() || undefined,
            };
    try {
      await createMutation.mutateAsync({
        sessionId,
        id: editing?.id,
        data: {
          name: name.trim(),
          customGroupId,
          messageType,
          content,
          ...(scheduleType === 'custom'
            ? { dates: customDates, time: recurrenceTime, timezone }
            : {
                scheduledAt: scheduledAtIso,
                scheduleType,
                recurrenceDays: scheduleType === 'weekly' ? recurrenceDays : undefined,
                recurrenceTime: scheduleType === 'weekly' ? recurrenceTime : undefined,
                timezone: scheduleType === 'weekly' ? timezone : undefined,
              }),
          minDelaySeconds,
          maxDelaySeconds,
        },
      });
      toast.success(
        editing
          ? 'Schedule updated'
          : scheduleType === 'custom'
            ? `Message scheduled on ${customDates.length} selected date(s)`
            : rescheduling
              ? 'Campaign rescheduled'
              : scheduleType === 'weekly'
                ? 'Recurring message scheduled'
                : 'Message scheduled',
      );
      resetEditor();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to schedule message');
    }
  };

  const toggleWeekday = (weekday: number) => {
    setRecurrenceDays(current =>
      current.includes(weekday) ? current.filter(value => value !== weekday) : [...current, weekday],
    );
  };

  const remove = async (id: string, scheduleName: string) => {
    if (!window.confirm(`Delete scheduled message “${scheduleName}” from the list?`)) return;
    try {
      await deleteMutation.mutateAsync({ sessionId, id });
      if (draftSource?.schedule.id === id) resetEditor();
      toast.success('Scheduled message deleted');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to delete scheduled message');
    }
  };

  if (loadingSessions)
    return (
      <div className="scheduled-messages-page scheduled-messages-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );

  return (
    <div className="scheduled-messages-page">
      <PageHeader
        title="Scheduled Messages"
        subtitle="The server sends these campaigns at the selected time—even when this site is closed."
        actions={
          <select
            className="scheduled-session-select"
            value={sessionId}
            onChange={event => {
              if (draftSource) resetEditor();
              setSessionId(event.target.value);
            }}
            aria-label="Session"
          >
            {!sessions.length && <option value="">No sessions</option>}
            {sessions.map(session => (
              <option key={session.id} value={session.id}>
                {session.name}
              </option>
            ))}
          </select>
        }
      />
      {!sessions.length ? (
        <div className="scheduled-messages-empty">
          <CalendarClock size={48} strokeWidth={1} />
          <h3>No sessions available</h3>
          <p>Connect a session before scheduling messages.</p>
        </div>
      ) : (
        <div className="scheduled-messages-layout">
          <section className="scheduled-panel" ref={editor} tabIndex={-1}>
            <div className="scheduled-panel-header">
              <div>
                <h2>
                  {editing ? 'Edit scheduled campaign' : rescheduling ? 'Reschedule campaign' : 'Schedule a campaign'}
                </h2>
                <p>{draftSource?.schedule.name ?? 'One message is sent to each group in the selected collection.'}</p>
              </div>
              {draftSource ? (
                <button type="button" className="btn-secondary" onClick={resetEditor}>
                  {editing ? 'Cancel edit' : 'Cancel reschedule'}
                </button>
              ) : (
                <Send size={22} />
              )}
            </div>
            <div className="scheduled-form">
              <label className="form-group">
                <span>Campaign name</span>
                <input
                  value={name}
                  maxLength={100}
                  onChange={event => setName(event.target.value)}
                  placeholder="Weekly parent update"
                  disabled={!canWrite}
                />
              </label>
              <label className="form-group">
                <span>Custom group collection</span>
                <select
                  value={customGroupId}
                  onChange={event => setCustomGroupId(event.target.value)}
                  disabled={!canWrite || loadingCustomGroups || !customGroups.length}
                >
                  {!customGroups.length && <option value="">No custom groups found</option>}
                  {customGroupId && !customGroupNameById.has(customGroupId) && (
                    <option value={customGroupId} disabled>
                      Choose an available collection
                    </option>
                  )}
                  {customGroups.map(group => (
                    <option key={group.id} value={group.id}>
                      {group.name} ({group.groupIds.length} groups)
                    </option>
                  ))}
                </select>
              </label>
              <div className="scheduled-two-columns">
                <label className="form-group">
                  <span>Message type</span>
                  <select
                    value={messageType}
                    onChange={event => setMessageType(event.target.value as ScheduledMessageType)}
                    disabled={!canWrite}
                  >
                    <option value="text">Text</option>
                    <option value="image">Image</option>
                    <option value="video">Video</option>
                    <option value="audio">Audio</option>
                    <option value="document">Document</option>
                    <option value="poll">Poll</option>
                  </select>
                </label>
                <label className="form-group">
                  <span>Repeat</span>
                  <select
                    value={scheduleType}
                    onChange={event => setScheduleType(event.target.value as ScheduledMessageScheduleType | 'custom')}
                    disabled={!canWrite}
                  >
                    <option value="once">Does not repeat</option>
                    <option value="weekly">Weekly</option>
                    {!editing && <option value="custom">Custom dates</option>}
                  </select>
                </label>
              </div>
              {scheduleType === 'once' ? (
                <label className="form-group">
                  <span>Send at</span>
                  <input
                    type="datetime-local"
                    value={scheduledAt}
                    min={toLocalInput(new Date())}
                    onChange={event => setScheduledAt(event.target.value)}
                    disabled={!canWrite}
                  />
                </label>
              ) : (
                <div className="scheduled-recurrence">
                  {scheduleType === 'weekly' ? (
                    <div className="form-group">
                      <span>Repeat on</span>
                      <div className="scheduled-weekdays">
                        {WEEKDAYS.map(day => (
                          <button
                            key={day.value}
                            type="button"
                            className={recurrenceDays.includes(day.value) ? 'selected' : ''}
                            onClick={() => toggleWeekday(day.value)}
                            disabled={!canWrite}
                            aria-pressed={recurrenceDays.includes(day.value)}
                          >
                            {day.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="form-group scheduled-custom-dates">
                      <div className="scheduled-dates-header">
                        <label htmlFor="scheduled-custom-date">Select dates</label>
                        <span role="status">{customDates.length}/30 selected</span>
                      </div>
                      <input
                        id="scheduled-custom-date"
                        type="date"
                        value={customDateInput}
                        min={toLocalInput(new Date()).slice(0, 10)}
                        disabled={!canWrite || customDates.length >= 30}
                        aria-describedby="scheduled-custom-date-hint"
                        onChange={event => {
                          const { value, validity } = event.currentTarget;
                          if (!value || !validity.valid || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
                            setCustomDateInput(value);
                            return;
                          }
                          setCustomDates(previous =>
                            previous.includes(value) || previous.length >= 30 ? previous : [...previous, value].sort(),
                          );
                          setCustomDateInput('');
                        }}
                      />
                      <p className="scheduled-hint" id="scheduled-custom-date-hint">
                        Dates are added as you select them.
                      </p>
                      {customDates.length > 0 && (
                        <ul className="scheduled-date-list" aria-label="Selected send dates">
                          {customDates.map(date => (
                            <li className="scheduled-date-chip" key={date}>
                              <time dateTime={date}>{formatCalendarDate(date)}</time>
                              <button
                                type="button"
                                aria-label={`Remove ${formatCalendarDate(date)}`}
                                onClick={() => setCustomDates(previous => previous.filter(value => value !== date))}
                                disabled={!canWrite}
                              >
                                <X size={14} aria-hidden="true" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  <label className="form-group">
                    <span>Send time</span>
                    <input
                      type="time"
                      value={recurrenceTime}
                      onChange={event => setRecurrenceTime(event.target.value)}
                      disabled={!canWrite}
                    />
                  </label>
                  <p className="scheduled-hint">
                    Timezone: {timezone}.{' '}
                    {scheduleType === 'custom'
                      ? 'The same time applies to every date. Each send appears separately in the schedule list.'
                      : 'The server automatically schedules each next run.'}
                  </p>
                </div>
              )}
              {messageType === 'text' ? (
                <label className="form-group">
                  <span>Message text</span>
                  <textarea
                    value={text}
                    maxLength={4096}
                    rows={5}
                    onChange={event => setText(event.target.value)}
                    placeholder="Write the message to send"
                    disabled={!canWrite}
                  />
                </label>
              ) : messageType === 'poll' ? (
                <div className="scheduled-poll-fields">
                  <label className="form-group">
                    <span>Poll question</span>
                    <input
                      value={pollQuestion}
                      maxLength={255}
                      onChange={event => setPollQuestion(event.target.value)}
                      placeholder="Which topic should we cover next?"
                      disabled={!canWrite}
                    />
                  </label>
                  <div className="form-group">
                    <span>Poll options</span>
                    <div className="scheduled-poll-options">
                      {pollOptions.map((option, index) => (
                        <div className="scheduled-poll-option" key={index}>
                          <input
                            value={option}
                            maxLength={100}
                            onChange={event =>
                              setPollOptions(current =>
                                current.map((value, optionIndex) =>
                                  optionIndex === index ? event.target.value : value,
                                ),
                              )
                            }
                            placeholder={`Option ${index + 1}`}
                            disabled={!canWrite}
                          />
                          {pollOptions.length > 2 && (
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() => setPollOptions(current => current.filter((_, i) => i !== index))}
                              disabled={!canWrite}
                              aria-label={`Remove option ${index + 1}`}
                            >
                              <X size={16} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    {pollOptions.length < 12 && (
                      <button
                        type="button"
                        className="scheduled-add-option"
                        onClick={() => setPollOptions(current => [...current, ''])}
                        disabled={!canWrite}
                      >
                        <Plus size={15} /> Add option
                      </button>
                    )}
                  </div>
                  <label className="scheduled-poll-multiple">
                    <input
                      type="checkbox"
                      checked={allowMultipleAnswers}
                      onChange={event => setAllowMultipleAnswers(event.target.checked)}
                      disabled={!canWrite}
                    />
                    <span>Allow multiple answers</span>
                  </label>
                </div>
              ) : (
                <>
                  <label className="form-group">
                    <span>{messageType[0].toUpperCase() + messageType.slice(1)} URL</span>
                    <input
                      value={mediaUrl}
                      onChange={event => setMediaUrl(event.target.value)}
                      placeholder="https://example.com/media.mp4"
                      disabled={!canWrite}
                    />
                  </label>
                  <label className="form-group">
                    <span>Caption (optional)</span>
                    <textarea
                      value={caption}
                      maxLength={1024}
                      rows={4}
                      onChange={event => setCaption(event.target.value)}
                      placeholder="Add a caption"
                      disabled={!canWrite}
                    />
                  </label>
                </>
              )}
              <div className="scheduled-two-columns">
                <label className="form-group">
                  <span>Minimum jitter (seconds)</span>
                  <input type="number" min={1} max={3600} value={minDelaySeconds} readOnly disabled={!canWrite} />
                </label>
                <label className="form-group">
                  <span>Maximum jitter (seconds)</span>
                  <input type="number" min={1} max={3600} value={maxDelaySeconds} readOnly disabled={!canWrite} />
                </label>
              </div>
              <p className="scheduled-hint">
                Scheduled campaigns are queued one at a time for this WhatsApp session. Every group, including the
                first, receives the message after a fresh random delay between {minDelaySeconds} and {maxDelaySeconds}{' '}
                seconds.
              </p>
              <button
                className="btn-primary scheduled-save"
                onClick={save}
                disabled={
                  !canWrite ||
                  createMutation.isPending ||
                  !customGroupNameById.has(customGroupId) ||
                  (scheduleType === 'once' && !scheduledAt) ||
                  !name.trim() ||
                  (messageType === 'text'
                    ? !text.trim()
                    : messageType === 'poll'
                      ? !pollQuestion.trim() || pollOptions.filter(option => option.trim()).length < 2
                      : !mediaUrl.trim() && !editingMedia?.base64) ||
                  (scheduleType === 'weekly' && (!recurrenceDays.length || !recurrenceTime)) ||
                  (scheduleType === 'custom' && (!customDates.length || !recurrenceTime))
                }
              >
                {createMutation.isPending ? (
                  <Loader2 className="animate-spin" size={17} />
                ) : (
                  <CalendarClock size={17} />
                )}
                {editing ? 'Save changes' : rescheduling ? 'Reschedule message' : 'Schedule message'}
              </button>
            </div>
          </section>
          <section className="scheduled-panel">
            <div className="scheduled-panel-header">
              <div>
                <h2>Scheduled campaigns</h2>
                <p>
                  {schedules.length} campaign{schedules.length === 1 ? '' : 's'}
                </p>
              </div>
              <CalendarClock size={22} />
            </div>
            <div className="scheduled-status-filters" role="group" aria-label="Filter scheduled campaigns by status">
              {(['all', 'pending', 'processing', 'completed'] as const).map(status => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={statusFilter === status}
                  onClick={() => setStatusFilter(status)}
                >
                  {status}
                </button>
              ))}
            </div>
            {loadingSchedules ? (
              <div className="scheduled-inline-loading">
                <Loader2 className="animate-spin" size={24} />
              </div>
            ) : visibleSchedules.length === 0 ? (
              <div className="scheduled-empty-list">
                {statusFilter === 'all' ? 'No scheduled campaigns yet.' : `No ${statusFilter} campaigns.`}
              </div>
            ) : (
              <div className="scheduled-list">
                {visibleSchedules.map(schedule => (
                  <article className="scheduled-card" key={schedule.id}>
                    <div>
                      <div className="scheduled-card-title">
                        <h3>{schedule.name}</h3>
                        <span className={`scheduled-status ${schedule.status}`}>{schedule.status}</span>
                      </div>
                      <p>
                        {schedule.messageType} · {customGroupNameById.get(schedule.customGroupId) || 'Custom group'} ·{' '}
                        {schedule.scheduleType === 'weekly' ? (
                          <>
                            Every{' '}
                            {WEEKDAYS.filter(day => schedule.recurrenceDays?.includes(day.value))
                              .map(day => day.label)
                              .join(', ')}{' '}
                            at {schedule.recurrenceTime} ({schedule.timezone}) · Next:{' '}
                          </>
                        ) : (
                          'Send: '
                        )}
                        {new Date(schedule.scheduledAt).toLocaleString()}
                      </p>
                      <div className="scheduled-card-message">
                        <span>Message</span>
                        <p>{scheduledMessagePreview(schedule.messageType, schedule.content)}</p>
                      </div>
                      <small>
                        Jitter: {schedule.minDelaySeconds}–{schedule.maxDelaySeconds}s
                        {schedule.scheduleType === 'weekly' ? ` · Runs: ${schedule.runCount}` : ''}
                        {schedule.error ? ` · ${schedule.error}` : ''}
                      </small>
                    </div>
                    <div className="scheduled-card-actions">
                      {schedule.status === 'pending' && (
                        <button
                          className="btn-icon"
                          type="button"
                          onClick={() => loadCampaign(schedule, 'edit')}
                          disabled={!canWrite || createMutation.isPending}
                          aria-label={`Edit ${schedule.name}`}
                          title="Edit schedule"
                        >
                          <Pencil size={17} />
                        </button>
                      )}
                      {schedule.status === 'completed' && (
                        <button
                          className="btn-secondary"
                          type="button"
                          onClick={() => loadCampaign(schedule, 'reschedule')}
                          disabled={!canWrite || createMutation.isPending}
                          aria-label={`Reschedule ${schedule.name}`}
                        >
                          <CalendarClock size={16} aria-hidden="true" /> Reschedule
                        </button>
                      )}
                      <button
                        className="btn-icon danger"
                        type="button"
                        onClick={() => void remove(schedule.id, schedule.name)}
                        disabled={!canWrite || deleteMutation.isPending || schedule.status === 'processing'}
                        aria-label={`Delete ${schedule.name}`}
                        title={
                          schedule.status === 'processing'
                            ? 'Delete is available after sending finishes'
                            : 'Delete schedule'
                        }
                      >
                        <Trash2 size={17} />
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
