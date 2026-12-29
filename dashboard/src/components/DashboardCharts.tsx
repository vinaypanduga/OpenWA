import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  PieChart,
  Pie,
  Cell,
} from 'recharts';
import {
  BarChart3,
  Check,
  CheckCheck,
  ChevronDown,
  Download,
  Eye,
  Layers3,
  MessageSquare,
  Minus,
  Send,
  SmilePlus,
} from 'lucide-react';
import {
  useSessionCustomGroupListsQueries,
  useSessionGroupListsQueries,
  useStatsMessagesQuery,
} from '../hooks/queries';
import { statsApi, type Session, type StatsPeriod } from '../services/api';
import { escapeCsvCell } from '../utils/csv';
import { WidgetTooltip } from './WidgetTooltip';
import './DashboardCharts.css';

const PERIODS: StatsPeriod[] = ['24h', '3d', '7d'];
const EXPORT_TIME_FORMAT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Kolkata',
  dateStyle: 'short',
  timeStyle: 'medium',
});

// Stable, distinct color per message type (recharts needs literal colors). Keyed by type name —
// not array index — so two types can never share a color, and a slice keeps its color even when the
// set of present types changes between requests. Covers every type mapMessageType() can emit.
const TYPE_COLORS: Record<string, string> = {
  text: '#25d366',
  image: '#3b82f6',
  contact: '#a855f7',
  document: '#f59e0b',
  audio: '#06b6d4',
  voice: '#ec4899',
  video: '#14b8a6',
  sticker: '#ef4444',
  location: '#84cc16',
  poll: '#6366f1',
  revoked: '#f43f5e',
  masked: '#8b5cf6',
  unknown: '#64748b',
};

// Deterministic fallback for any unmapped type, so its color is stable across renders.
const FALLBACK_COLORS = ['#0ea5e9', '#d946ef', '#f97316', '#10b981', '#6366f1', '#eab308'];
function colorForType(name: string): string {
  if (TYPE_COLORS[name]) return TYPE_COLORS[name];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return FALLBACK_COLORS[Math.abs(hash) % FALLBACK_COLORS.length];
}

// '2026-06-24 14:00:00' (hour buckets) → '14:00'; '2026-06-24' (day buckets) → '06-24'.
function formatTick(ts: string, period: StatsPeriod): string {
  return period === '24h' ? ts.slice(11, 16) : ts.slice(5);
}

// WhatsApp ids look like '62812...@c.us' / '...@g.us' / '...@lid' — show just the local part.
function shortChat(chatId: string): string {
  return chatId.split('@')[0] || chatId;
}

interface DashboardChartsProps {
  sessions?: Array<Pick<Session, 'id' | 'name' | 'status'>>;
}

export function DashboardCharts({ sessions = [] }: DashboardChartsProps) {
  const { t } = useTranslation();
  const [analyticsVisible, setAnalyticsVisible] = useState(false);
  const [period, setPeriod] = useState<StatsPeriod>('24h');
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [groupSearch, setGroupSearch] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const { data, isLoading, isError, error } = useStatsMessagesQuery(period, selectedGroupIds, analyticsVisible);
  const allSessionIds = sessions.map(session => session.id);
  const readySessionIds = sessions.filter(session => session.status === 'ready').map(session => session.id);
  const groupListQueries = useSessionGroupListsQueries(analyticsVisible ? readySessionIds : []);
  const customGroupQueries = useSessionCustomGroupListsQueries(analyticsVisible ? allSessionIds : []);

  const exportAnalytics = async () => {
    setExporting(true);
    setExportFailed(false);
    try {
      const rows = await statsApi.exportMessages(period, selectedGroupIds);
      const columns = [
        'message_date',
        'first_sent_at_ist',
        'last_sent_at_ist',
        'sent_at_ist',
        'message_type',
        'message_text',
        'sent_count',
        'sent_member_count',
        'delivered_count',
        'read_count',
        'reply_count',
        'reaction_count',
        'reaction_breakdown',
        'poll_member_count',
        'poll_option_votes',
      ];
      const lines = rows.map(row =>
        [
          row.messageDate,
          EXPORT_TIME_FORMAT.format(new Date(row.firstSentAt)),
          EXPORT_TIME_FORMAT.format(new Date(row.lastSentAt)),
          EXPORT_TIME_FORMAT.format(new Date(row.sentAt)),
          row.messageType,
          row.messageText,
          row.sentCount,
          row.sentMemberCount,
          row.deliveredCount,
          row.readCount,
          row.replyCount,
          row.reactionCount,
          JSON.stringify(row.reactionBreakdown),
          row.pollMemberCount,
          JSON.stringify(row.pollOptionVotes),
        ]
          .map(escapeCsvCell)
          .join(','),
      );
      const blob = new Blob(['\uFEFF', columns.join(','), '\r\n', lines.join('\r\n')], {
        type: 'text/csv;charset=utf-8;',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `openwa-message-analytics-${period}-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  };

  // Unscoped non-admin API keys still 403 on /stats/messages; a session-scoped dashboard login is
  // allowed and receives only its assigned sessions. Any OTHER error (e.g. a server 500) is a real
  // fault: surface a small notice below instead of silently vanishing, which is what masked the
  // #488 stats crash and made the whole chart "disappear" with no explanation.
  const forbidden = (error as (Error & { status?: number }) | null)?.status === 403;
  if (isError && forbidden) return null;

  if (!analyticsVisible) {
    return (
      <section className="dashboard-charts analytics-collapsed">
        <div className="charts-header">
          <div className="charts-title">
            <BarChart3 size={18} />
            <h2>{t('dashboard.charts.title')}</h2>
          </div>
          <button
            type="button"
            className="btn-primary analytics-visibility-button"
            aria-expanded="false"
            onClick={() => setAnalyticsVisible(true)}
          >
            {t('dashboard.charts.showAnalytics', { defaultValue: 'Show analytics' })}
          </button>
        </div>
      </section>
    );
  }

  const groupBreakdown = data?.groupBreakdown ?? [];
  const sessionNameById = new Map(sessions.map(session => [session.id, session.name]));
  const customGroups = customGroupQueries.flatMap((query, index) =>
    (query.data ?? []).map(group => ({
      ...group,
      sessionName: sessionNameById.get(allSessionIds[index]) || allSessionIds[index],
      groupIds: [...new Set(group.groupIds)],
    })),
  );
  const customGroupsLoading = customGroupQueries.some(query => query.isLoading);
  const liveGroupNameById = new Map<string, string>();
  for (const query of groupListQueries) {
    for (const group of query.data ?? []) {
      const name = group.name.trim();
      if (name) liveGroupNameById.set(group.id, name);
    }
  }
  const groupNameUnavailable = t('dashboard.charts.groupNameUnavailable', {
    defaultValue: 'Group name unavailable',
  });
  const displayGroupName = (id: string, storedName?: string | null) => {
    const liveName = liveGroupNameById.get(id);
    if (liveName) return liveName;
    const stored = storedName?.trim();
    // Older rows sometimes carry the JID/local numeric id in the name column. That is an
    // identifier, not a group subject, so do not present it as though it were a real name.
    return stored && stored !== id && stored !== shortChat(id) ? stored : groupNameUnavailable;
  };

  const timeSeries = (data?.timeSeries ?? []).map(p => ({ ...p, label: formatTick(p.timestamp, period) }));
  const byType = Object.entries(data?.byType ?? {})
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
  const byTypeBreakdown = data?.byTypeBreakdown ?? [];
  const typedMessageTotal = byTypeBreakdown.reduce((total, item) => total + item.total, 0);
  const selectedGroupIdSet = new Set(selectedGroupIds);
  const selectedGroupLabels = selectedGroupIds.map(id => {
    const group = groupBreakdown.find(candidate => candidate.groupId === id);
    return displayGroupName(id, group?.groupName);
  });
  const matchingCustomGroup = customGroups.find(
    group =>
      group.groupIds.length === selectedGroupIds.length && group.groupIds.every(id => selectedGroupIdSet.has(id)),
  );
  const selectedGroupLabel = matchingCustomGroup
    ? `${matchingCustomGroup.name} (${selectedGroupIds.length} groups)`
    : selectedGroupIds.length === 1
      ? selectedGroupLabels[0]
      : t('dashboard.charts.groupsSelected', {
          count: selectedGroupIds.length,
          defaultValue: '{{count}} groups selected',
        });
  const toggleGroups = (groupIds: readonly string[]) => {
    const ids = [...new Set(groupIds)];
    if (!ids.length) return;
    setSelectedGroupIds(current => {
      const next = new Set(current);
      const remove = ids.every(id => next.has(id));
      for (const id of ids) {
        if (remove) next.delete(id);
        else next.add(id);
      }
      return [...next].sort();
    });
  };
  const normalizedGroupSearch = groupSearch.trim().toLowerCase();
  const visibleGroups = normalizedGroupSearch
    ? groupBreakdown.filter(group =>
        `${displayGroupName(group.groupId, group.groupName)} ${group.groupId}`
          .toLowerCase()
          .includes(normalizedGroupSearch),
      )
    : groupBreakdown;
  const allGroupMessages = groupBreakdown.reduce((total, group) => total + group.total, 0);
  const activeGroupCount = selectedGroupIds.length
    ? groupBreakdown.filter(group => selectedGroupIdSet.has(group.groupId)).length
    : groupBreakdown.length;
  const summary = data?.summary;
  const deliveredPeopleHelp = t('dashboard.tooltips.deliveredPeople', {
    defaultValue:
      'The delivery count from each selected group is added together. Within one group, each person is counted once even after receiving several messages. A person in multiple groups counts once in each group. A read also proves delivery. WhatsApp receipts are best-effort and can be unavailable because of privacy settings or missing history.',
  });
  const readPeopleHelp = t('dashboard.tooltips.readPeople', {
    defaultValue:
      'The read count from each selected group is added together. Within one group, each person is counted once even after reading several messages. A person in multiple groups counts once in each group. WhatsApp receipts are best-effort and can be unavailable because of privacy settings or missing history.',
  });
  const hasData =
    Boolean(summary && (summary.sent > 0 || summary.received > 0 || summary.interactions > 0)) ||
    timeSeries.length > 0 ||
    byType.length > 0 ||
    groupBreakdown.length > 0;
  const metricCards = summary
    ? [
        {
          label: t('dashboard.charts.sent'),
          value: summary.sent.toLocaleString(),
          detail: t('analytics.outgoingDetail', { defaultValue: 'Outgoing messages in this period' }),
          tooltip: t('dashboard.tooltips.periodSent', {
            defaultValue: 'Outgoing messages recorded during the selected reporting period.',
          }),
          icon: Send,
          tone: 'sent',
        },
        {
          label: t('dashboard.charts.received'),
          value: summary.received.toLocaleString(),
          detail: t('analytics.incomingDetail', { defaultValue: 'Incoming messages in this period' }),
          tooltip: t('dashboard.tooltips.periodReceived', {
            defaultValue: 'Incoming messages recorded during the selected reporting period.',
          }),
          icon: MessageSquare,
          tone: 'received',
        },
        {
          label: t('dashboard.stats.totalMessages'),
          value: (summary.sent + summary.received).toLocaleString(),
          detail: t('analytics.totalDetail', { defaultValue: 'Sent and received messages combined' }),
          tooltip: t('dashboard.tooltips.periodTotal', {
            defaultValue: 'All incoming and outgoing messages recorded during the selected reporting period.',
          }),
          icon: BarChart3,
          tone: 'total',
        },
        {
          label: t('analytics.activeGroups', { defaultValue: 'Active groups' }),
          value: activeGroupCount.toLocaleString(),
          detail: t('analytics.activeGroupsDetail', {
            defaultValue: 'Groups with at least one message in this period',
          }),
          tooltip: t('dashboard.tooltips.activeGroups', {
            defaultValue:
              'A WhatsApp group is counted once when it has at least one sent or received message in the selected period. Direct chats are not included.',
          }),
          icon: Layers3,
          tone: 'interactions',
        },
      ]
    : [];

  return (
    <section className="dashboard-charts">
      <div className="charts-header">
        <div className="charts-title">
          <BarChart3 size={18} />
          <h2>{t('dashboard.charts.title')}</h2>
        </div>
        <div className="analytics-filters">
          <button
            type="button"
            className="btn-secondary analytics-visibility-button"
            aria-expanded="true"
            onClick={() => setAnalyticsVisible(false)}
          >
            {t('dashboard.charts.hideAnalytics', { defaultValue: 'Hide analytics' })}
          </button>
          <div className="group-filter">
            <span>{t('dashboard.charts.groupFilter', { defaultValue: 'Group filter' })}</span>
            <details className="group-filter-picker">
              <summary>
                <span>
                  {selectedGroupIds.length
                    ? selectedGroupLabel
                    : t('dashboard.charts.allConversations', { defaultValue: 'All conversations' })}
                </span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <div className="group-filter-menu">
                <button
                  type="button"
                  className={!selectedGroupIds.length ? 'selected' : ''}
                  onClick={() => setSelectedGroupIds([])}
                >
                  <span className="group-filter-check">{!selectedGroupIds.length && <Check size={14} />}</span>
                  <span>{t('dashboard.charts.allConversations', { defaultValue: 'All conversations' })}</span>
                </button>

                <div className="group-filter-section-title">
                  <Layers3 size={14} aria-hidden="true" />
                  {t('dashboard.charts.customGroups', { defaultValue: 'Custom groups' })}
                </div>
                {customGroupsLoading ? (
                  <small>{t('common.loading')}</small>
                ) : customGroups.length ? (
                  customGroups.map(group => {
                    const selectedCount = group.groupIds.filter(id => selectedGroupIdSet.has(id)).length;
                    const fullySelected = group.groupIds.length > 0 && selectedCount === group.groupIds.length;
                    const partiallySelected = selectedCount > 0 && !fullySelected;
                    return (
                      <button
                        type="button"
                        key={`${group.sessionId}:${group.id}`}
                        className={fullySelected ? 'selected' : ''}
                        role="checkbox"
                        aria-checked={partiallySelected ? 'mixed' : fullySelected}
                        onClick={() => toggleGroups(group.groupIds)}
                      >
                        <span className="group-filter-check">
                          {fullySelected ? <Check size={14} /> : partiallySelected ? <Minus size={14} /> : null}
                        </span>
                        <span className="group-filter-option-text">
                          <strong>{group.name}</strong>
                          <small>
                            {group.groupIds.length} groups · {group.sessionName}
                          </small>
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <small>{t('dashboard.charts.noCustomGroups', { defaultValue: 'No custom groups saved' })}</small>
                )}

                <div className="group-filter-section-title">
                  {t('dashboard.charts.individualGroups', { defaultValue: 'Individual groups' })}
                </div>
                {groupBreakdown.length ? (
                  groupBreakdown.map(group => {
                    const selected = selectedGroupIdSet.has(group.groupId);
                    return (
                      <button
                        type="button"
                        key={group.groupId}
                        className={selected ? 'selected' : ''}
                        role="checkbox"
                        aria-checked={selected}
                        onClick={() => toggleGroups([group.groupId])}
                      >
                        <span className="group-filter-check">{selected && <Check size={14} />}</span>
                        <span className="group-filter-option-text">
                          <strong>{displayGroupName(group.groupId, group.groupName)}</strong>
                          <small>{group.total.toLocaleString()} messages</small>
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <small>
                    {t('dashboard.charts.noActiveGroups', { defaultValue: 'No active groups in this period' })}
                  </small>
                )}
              </div>
            </details>
          </div>
          <div className="period-toggle" role="group" aria-label={t('dashboard.charts.title')}>
            {PERIODS.map(p => (
              <button
                key={p}
                type="button"
                aria-pressed={period === p}
                className={`period-tab ${period === p ? 'active' : ''}`}
                onClick={() => setPeriod(p)}
              >
                {t(`dashboard.charts.period.${p}`)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn-secondary analytics-visibility-button"
            disabled={exporting}
            onClick={() => void exportAnalytics()}
          >
            <Download size={16} aria-hidden="true" />
            {exporting
              ? t('dashboard.charts.exporting', { defaultValue: 'Exporting…' })
              : t('dashboard.charts.export', { defaultValue: 'Export CSV' })}
          </button>
        </div>
      </div>

      {exportFailed && (
        <div className="analytics-scope-note" role="alert">
          {t('dashboard.charts.exportFailed', { defaultValue: 'Could not export analytics. Please try again.' })}
        </div>
      )}

      {selectedGroupIds.length > 0 && (
        <div className="analytics-scope-note">
          Showing every metric below for <strong>{selectedGroupLabel}</strong>.
        </div>
      )}

      {isLoading ? (
        <div className="charts-empty">{t('common.loading')}</div>
      ) : isError ? (
        <div className="charts-empty">{t('dashboard.charts.error')}</div>
      ) : !hasData ? (
        <div className="charts-empty">{t('dashboard.charts.empty')}</div>
      ) : (
        <>
          <div className="analytics-metrics">
            {metricCards.map(({ label, value, detail, tooltip, icon: Icon, tone }) => (
              <div className={`analytics-metric ${tone}`} key={label}>
                <div className="metric-heading">
                  <span className="metric-title">
                    {label}
                    <WidgetTooltip text={tooltip} />
                  </span>
                  <Icon size={20} aria-hidden="true" />
                </div>
                <strong>{value}</strong>
                <small>{detail}</small>
              </div>
            ))}
          </div>
          <div className="sent-message-insights">
            <div className="sent-message-interactions">
              <div className="sent-message-interactions-heading">
                <div>
                  <span className="metric-title">
                    {t('analytics.sentMessageInteractions', { defaultValue: 'Sent message interactions' })}
                    <WidgetTooltip
                      text={t('dashboard.tooltips.sentMessageInteractions', {
                        defaultValue:
                          'Adds the distinct delivered and read audiences from each selected group. A person who belongs to several groups contributes once to each group.',
                      })}
                    />
                  </span>
                  <small>
                    {t('analytics.sentMessageInteractionsDetail', {
                      defaultValue: 'Delivery and reading activity on outgoing messages',
                    })}
                  </small>
                </div>
                <CheckCheck size={22} aria-hidden="true" />
              </div>
              <div className="sent-message-interactions-values">
                <div>
                  <span className="receipt-metric-label">
                    {t('analytics.sentPeople', { defaultValue: 'Sent people' })}
                    <WidgetTooltip
                      text={t('analytics.sentPeopleHelp', {
                        defaultValue:
                          'Adds the intended recipients for each send, excluding the sender. Repeat sends count again. A + means some group sizes were not recorded.',
                      })}
                      label="About sent people"
                    />
                  </span>
                  <strong>
                    {summary?.sentRecipients == null ||
                    (!summary.sentRecipients && !!summary.unknownSentAudienceMessages)
                      ? '—'
                      : `${summary.sentRecipients.toLocaleString()}${summary.unknownSentAudienceMessages ? '+' : ''}`}
                  </strong>
                </div>
                <div>
                  <span className="receipt-metric-label">
                    {t('analytics.deliveredPeople', { defaultValue: 'Delivered people' })}
                    <WidgetTooltip text={deliveredPeopleHelp} label="About delivered people" />
                  </span>
                  <strong>{summary?.deliveredRecipients.toLocaleString() ?? '0'}</strong>
                </div>
                <div>
                  <span className="receipt-metric-label">
                    {t('analytics.readers', { defaultValue: 'Readers' })}
                    <WidgetTooltip text={readPeopleHelp} label="About readers" />
                  </span>
                  <strong>{summary?.readRecipients.toLocaleString() ?? '0'}</strong>
                </div>
                <div>
                  <span>{t('analytics.readRate', { defaultValue: 'Read rate' })}</span>
                  <strong>
                    {summary && summary.deliveredRecipients > 0
                      ? `${((summary.readRecipients / summary.deliveredRecipients) * 100).toFixed(1)}%`
                      : '0%'}
                  </strong>
                </div>
              </div>
              <p>
                <Eye size={14} aria-hidden="true" />
                {t('analytics.readRateExplanation', {
                  defaultValue: 'Read rate is the summed group read counts ÷ the summed group delivery counts.',
                })}
              </p>
            </div>
            <div className="sent-message-reactions">
              <div className="sent-message-reactions-heading">
                <span className="metric-title">
                  {t('analytics.messageReactions', { defaultValue: 'Message reactions' })}
                  <WidgetTooltip
                    text={t('dashboard.tooltips.messageReactions', {
                      defaultValue:
                        'Counts active emoji reactions made by users on messages your account sent. A message is counted once even when several users react.',
                    })}
                  />
                </span>
                <SmilePlus size={22} aria-hidden="true" />
              </div>
              <div className="sent-message-reactions-values">
                <div>
                  <span>{t('analytics.reactedMessages', { defaultValue: 'Reacted messages' })}</span>
                  <strong>{summary?.reactedMessages.toLocaleString() ?? '0'}</strong>
                </div>
                <div>
                  <span>{t('analytics.emojiReactions', { defaultValue: 'Emoji reactions' })}</span>
                  <strong>{summary?.emojiReactions.toLocaleString() ?? '0'}</strong>
                </div>
                <div>
                  <span>{t('analytics.reactionRate', { defaultValue: 'Reaction rate' })}</span>
                  <strong>
                    {summary && summary.sent > 0
                      ? `${((summary.reactedMessages / summary.sent) * 100).toFixed(1)}%`
                      : '0%'}
                  </strong>
                </div>
              </div>
              <small>
                {t('analytics.reactionRateExplanation', {
                  defaultValue: 'Reaction rate is reacted outgoing messages ÷ sent messages.',
                })}
              </small>
            </div>
          </div>
          {/* <div className="active-groups-explanation"> */}
          {/* <strong>{t('analytics.activeGroups', { defaultValue: 'Active groups' })}:</strong>{' '} */}
          {/* {t('analytics.activeGroupsExplanation', {
              defaultValue:
                'This counts WhatsApp groups, not messages. A group with 1 message or 100 messages counts as 1 active group. Direct chats are not included.',
            })} */}
          {/* </div> */}
          <div className="charts-grid">
            <div className="chart-card chart-wide">
              <div className="chart-card-title">
                <h3>{t('dashboard.charts.overTime')}</h3>
                <WidgetTooltip
                  text={t('dashboard.tooltips.messagesOverTime', {
                    defaultValue:
                      'Compares sent and received message volume in hourly or daily buckets for the selected period.',
                  })}
                />
              </div>
              <ResponsiveContainer width="100%" height={260}>
                <AreaChart data={timeSeries} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gSent" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#25d366" stopOpacity={0.4} />
                      <stop offset="95%" stopColor="#25d366" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="gReceived" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.4} />
                      <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="label" tick={{ fontSize: 12, fill: 'var(--text-secondary)' }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 12, fill: 'var(--text-secondary)' }} />
                  <Tooltip />
                  <Legend />
                  <Area
                    type="monotone"
                    dataKey="sent"
                    name={t('dashboard.charts.sent')}
                    stroke="#25d366"
                    fill="url(#gSent)"
                    strokeWidth={2}
                  />
                  <Area
                    type="monotone"
                    dataKey="received"
                    name={t('dashboard.charts.received')}
                    stroke="#3b82f6"
                    fill="url(#gReceived)"
                    strokeWidth={2}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>

            <div className="chart-card chart-wide">
              <div className="chart-card-title">
                <h3>{t('dashboard.charts.byType')}</h3>
                <WidgetTooltip
                  text={t('dashboard.tooltips.messagesByType', {
                    defaultValue:
                      'Breaks activity down by content type. Delivered and read count distinct people once per chat and type; a read also proves delivery.',
                  })}
                />
              </div>
              {byType.length === 0 ? (
                <div className="charts-empty small">{t('dashboard.charts.empty')}</div>
              ) : (
                <div className="type-analytics-content">
                  <ResponsiveContainer width="100%" height={280}>
                    <PieChart>
                      <Pie
                        data={byType}
                        dataKey="value"
                        nameKey="name"
                        innerRadius={55}
                        outerRadius={90}
                        paddingAngle={2}
                      >
                        {byType.map(entry => (
                          <Cell key={entry.name} fill={colorForType(entry.name)} />
                        ))}
                      </Pie>
                      <Tooltip />
                      <Legend />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="type-breakdown-table">
                    <div className="type-breakdown-row type-breakdown-columns">
                      <span>{t('dashboard.charts.messageType', { defaultValue: 'Type' })}</span>
                      <span>{t('dashboard.charts.sent', { defaultValue: 'Sent' })}</span>
                      <span>{t('dashboard.charts.received', { defaultValue: 'Received' })}</span>
                      <span>{t('dashboard.charts.total', { defaultValue: 'Total' })}</span>
                      <span>{t('chats.messageStatus.delivered', { defaultValue: 'Delivered' })}</span>
                      <span>{t('chats.messageStatus.read', { defaultValue: 'Read' })}</span>
                      <span>{t('dashboard.charts.messageShare', { defaultValue: 'Share' })}</span>
                    </div>
                    {byTypeBreakdown.map(item => (
                      <div className="type-breakdown-row" key={item.type}>
                        <span className="type-breakdown-name">
                          <i style={{ background: colorForType(item.type) }} aria-hidden="true" />
                          {item.type}
                        </span>
                        <span>{item.sent.toLocaleString()}</span>
                        <span>{item.received.toLocaleString()}</span>
                        <span>{item.total.toLocaleString()}</span>
                        <span>{item.deliveredRecipients.toLocaleString()}</span>
                        <span>{item.readRecipients.toLocaleString()}</span>
                        <span>
                          {typedMessageTotal > 0 ? `${((item.total / typedMessageTotal) * 100).toFixed(1)}%` : '0%'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="group-breakdown-card">
            <div className="group-breakdown-header">
              <div className="chart-card-title">
                <h3>{t('dashboard.charts.groupBreakdown', { defaultValue: 'Group breakdown' })}</h3>
                <WidgetTooltip
                  text={t('dashboard.tooltips.groupBreakdown', {
                    defaultValue:
                      'Shows sent, received, and total message volume for every WhatsApp group active in this period. Select a group to apply it to all analytics above.',
                  })}
                />
              </div>
              <input
                value={groupSearch}
                onChange={event => setGroupSearch(event.target.value)}
                placeholder={t('dashboard.charts.searchGroups', { defaultValue: 'Search groups' })}
                aria-label={t('dashboard.charts.searchGroups', { defaultValue: 'Search groups' })}
              />
            </div>
            <p className="group-breakdown-note">
              <strong>Message share</strong> = this group’s total messages ÷ messages across all groups in the selected
              period. Direct messages are not included in this percentage. <strong>Delivered</strong> and{' '}
              <strong>Read</strong> show distinct members in each group during the selected period. Each member is
              counted once per group, even across several messages; the headline total adds the group rows.
            </p>
            {groupBreakdown.length === 0 ? (
              <div className="charts-empty small">No group activity in this period.</div>
            ) : visibleGroups.length === 0 ? (
              <div className="charts-empty small">No groups match your search.</div>
            ) : (
              <div className="group-breakdown-table">
                <div className="group-breakdown-row group-breakdown-columns">
                  <span>Group</span>
                  <span>Sent</span>
                  <span>Received</span>
                  <span>Total</span>
                  <span className="receipt-column-heading">
                    Delivered
                    <WidgetTooltip text={deliveredPeopleHelp} label="About delivered people" />
                  </span>
                  <span className="receipt-column-heading">
                    Read
                    <WidgetTooltip text={readPeopleHelp} label="About readers" />
                  </span>
                  <span>Message share</span>
                </div>
                {visibleGroups.map(group => (
                  <button
                    type="button"
                    key={group.groupId}
                    className={`group-breakdown-row ${selectedGroupIdSet.has(group.groupId) ? 'selected' : ''}`}
                    onClick={() => toggleGroups([group.groupId])}
                    aria-pressed={selectedGroupIdSet.has(group.groupId)}
                  >
                    <span className="group-breakdown-name" title={group.groupId}>
                      <strong>{displayGroupName(group.groupId, group.groupName)}</strong>
                    </span>
                    <span>{group.sent.toLocaleString()}</span>
                    <span>{group.received.toLocaleString()}</span>
                    <span>{group.total.toLocaleString()}</span>
                    <span>{group.deliveredRecipients.toLocaleString()}</span>
                    <span>{group.readRecipients.toLocaleString()}</span>
                    <span>
                      {allGroupMessages > 0 ? `${((group.total / allGroupMessages) * 100).toFixed(1)}%` : '0%'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
