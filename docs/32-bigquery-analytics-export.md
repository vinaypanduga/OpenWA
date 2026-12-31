# BigQuery Analytics Export

OpenWA exports aggregate analytics every 7 days. Each window contains one `Overall` row plus one row
for every saved target-audience name. It also writes exact-message aggregates to a companion table.
Set `BIGQUERY_MESSAGE_TABLE_ID` to choose its name; otherwise OpenWA appends `_messages` to
`BIGQUERY_TABLE_ID`. By default, the first enabled run
exports the 7 completed UTC days ending at the current `00:00:00 UTC`. Set an explicit
start boundary when a new deployment must collect only future data. A window is published only
after all 7 days have elapsed. Later windows begin at the latest completed `window_end` already
present in BigQuery.

The exporter is disabled by default. When enabled, it runs once at application startup and checks
hourly afterward. This makes an EC2 restart catch up a missed interval. The latest BigQuery Overall row
preserves the schedule across restarts, while a deterministic `export_id` is also sent as BigQuery's
`insertId` so retries do not intentionally create duplicate snapshots. If the service was offline
for multiple intervals, it catches up one consecutive window per hourly check.

## Google Cloud setup

1. Enable the BigQuery API in the target Google Cloud project.
2. Create a dataset such as `openwa_analytics` in the required region. Creating it yourself is the
   recommended least-privilege option.
3. Create a service account for OpenWA. Grant **BigQuery Job User** on the project and **BigQuery
   Data Editor** on only the target dataset. If OpenWA must create the dataset too, it additionally
   needs a project-level role containing `bigquery.datasets.create`.
4. Download the service-account JSON and copy it into the persistent data volume of the running EC2
   container:

   ```bash
   docker cp service-account.json openwa-api:/app/data/bigquery-service-account.json
   docker exec -u root openwa-api chown openwa:openwa /app/data/bigquery-service-account.json
   docker exec -u root openwa-api chmod 600 /app/data/bigquery-service-account.json
   ```

   `/app/data` is the existing persistent Docker volume, so the key remains available when the API
   container is recreated. Keep the original host copy outside the repository and remove it after
   confirming the in-volume copy.

Google's client uses Application Default Credentials. Do not commit the JSON key to the repository.

## OpenWA configuration

Set these values in `.env`:

```dotenv
BIGQUERY_ANALYTICS_EXPORT_ENABLED=true
BIGQUERY_PROJECT_ID=my-google-cloud-project
BIGQUERY_DATASET_ID=openwa_analytics
BIGQUERY_TABLE_ID=message_analytics_7d
BIGQUERY_MESSAGE_TABLE_ID=wa_message_wise_analytics
BIGQUERY_LOCATION=australia-southeast1
BIGQUERY_ANALYTICS_EXPORT_START_AT=2026-09-28T00:00:00.000Z
BIGQUERY_NORMAL_SESSION_IDS=normal-session-uuid
BIGQUERY_API_SESSION_IDS=api-session-uuid
GOOGLE_APPLICATION_CREDENTIALS=/app/data/bigquery-service-account.json
```

`BIGQUERY_ANALYTICS_EXPORT_START_AT` is optional. Use it only with an empty destination table. It
prevents historical backfill and establishes the first 7-day window. No partial row is written.
The exporter inserts the window only after its complete seven-day period has elapsed.

For a Sunday schedule, set `BIGQUERY_ANALYTICS_EXPORT_SUNDAY_IST=true` and leave
`BIGQUERY_ANALYTICS_EXPORT_START_AT` unset. Each window ends at Sunday 00:00 India Standard Time.
Both tables receive the preceding seven days. The first run exports the latest completed Sunday
window, and future restarts resume from the last completed Sunday export.

Set both session lists to separate dashboard activity from external API activity. `Overall` contains
only the sessions in `BIGQUERY_NORMAL_SESSION_IDS`, while `API` contains only the sessions in
`BIGQUERY_API_SESSION_IDS`. Multiple UUIDs are comma-separated. When these values are omitted, they
fall back to `DASHBOARD_PRIMARY_ALLOWED_SESSIONS` and `DASHBOARD_SECONDARY_ALLOWED_SESSIONS`.
The two lists must both be present and cannot overlap. API sessions produce only the `API` row;
they are excluded from `Overall` and saved-audience rows. `Overall` and saved audiences are emitted
once from the normal-login scope.

When keeping the rolling schedule after upgrading from the former 15-day exporter, keep `BIGQUERY_TABLE_ID` pointed at the existing
table. Historical rows keep `window_days = 15`; the next row starts at the latest existing
`window_end`, covers seven days, and records `window_days = 7`. This preserves a continuous,
non-overlapping timeline without rewriting historical data. Use a new table name only when you
intentionally want separate history.

Then rebuild and restart the API container. On its first successful check, OpenWA creates the dataset
and a day-partitioned table when they do not already exist. Use a new table name when migrating from
the older monthly exporter because that table required an `analytics_json` column.

## Exported fields

Each 7-day table row contains:

| Field                  | Meaning                                                   |
| ---------------------- | --------------------------------------------------------- |
| `export_id`            | Stable 7-day window ID used for retry deduplication       |
| `exported_at`          | Time OpenWA wrote the snapshot                            |
| `window_start` / `end` | Exact half-open UTC analytics window                      |
| `window_days`          | Always `7`                                                |
| `sent` / `received`    | Message totals                                            |
| `active_groups`        | Groups with activity in the window                        |
| `delivered_recipients` | Sum of distinct delivered recipients per chat             |
| `read_recipients`      | Sum of distinct readers per chat                          |
| `reacted_messages`     | Outgoing messages with at least one active emoji reaction |
| `emoji_reactions`      | Total active emoji reactions on outgoing messages         |
| `target_audience`      | `Overall`, `API`, or the saved target-audience name       |

Every metric column belongs to the scope named in that row. For example, API analytics plus three
saved audiences produce five rows for a window:

| target_audience        | sent | received | active_groups | read_recipients |
| ---------------------- | ---: | -------: | ------------: | --------------: |
| Overall                | 1174 |      565 |           392 |            3015 |
| API                    |   84 |       17 |            14 |             128 |
| All gaziabad schools   | 1114 |      544 |           372 |            2903 |
| Karnataka group        |   60 |       21 |            20 |             112 |
| Another saved audience |    0 |        0 |             0 |               0 |

Each saved audience is evaluated against its owning WhatsApp session and saved group IDs. If the
same audience name exists in multiple sessions, its metrics are added into one name-wise object.
Audiences with no activity in the window are retained with zero values. Overlapping saved audiences
are intentionally independent, so one message can contribute to more than one audience row.

Existing tables are upgraded automatically. The former JSON `target_audience` column is replaced
with a nullable `STRING` column; its unwanted JSON values are discarded. Historical rows remain
`NULL` until re-exported. With split session lists configured, new completed windows contain one
`Overall` row, one `API` row, and one row per saved audience name. `Overall` and `API` are reserved
audience labels.

The aggregate table deliberately excludes phone numbers, chat IDs, WhatsApp group IDs/names,
session IDs/names, message bodies, time-series rows, and the former full `analytics_json` payload.
Saved target-audience names are the only names included there.

## Individual-message companion table

For `BIGQUERY_MESSAGE_TABLE_ID=wa_message_wise_analytics`, OpenWA creates that exact table name.
When the setting is omitted and `BIGQUERY_TABLE_ID=message_analytics_7d`, it creates
`message_analytics_7d_messages`. One row represents exact duplicate outgoing content within one
login scope (`Overall` or `API`), India calendar date (Asia/Kolkata), and seven-day export window.
Sending the same text to 100 groups on the same date within the window produces one row with
`sent_count = 100`. No group name or group ID is exported. A calendar date can occur in two
adjacent exports if the UTC weekly boundary falls within that date.

| Field                            | Meaning                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `export_id`                      | Stable content/window key used for retry-safe upserts                                    |
| `exported_at`                    | Time OpenWA wrote the snapshot                                                           |
| `window_start` / `end`           | Exact half-open UTC analytics window                                                     |
| `window_days`                    | Always `7`                                                                               |
| `target_audience`                | `Overall` for normal-login sessions or `API` for API-login sessions                      |
| `message_type`                   | Text, image, video, voice, poll, and so on                                               |
| `message_text`                   | Text, media caption, or poll question                                                    |
| `message_date`                   | Send date in Asia/Kolkata                                                                |
| `first_sent_at` / `last_sent_at` | First and last send timestamps in the row                                                |
| `sent_at`                        | Midpoint of the first and last send timestamps                                           |
| `sent_member_count`              | Intended recipients summed per copy, including repeated recipients                       |
| `reply_count`                    | Incoming messages that quote a copy within the export window                             |
| `sent_count`                     | Number of copies of the exact content sent during the window                             |
| `delivered_count`                | Sum of recipient delivery counts across those copies                                     |
| `read_count`                     | Sum of recipient read counts across those copies                                         |
| `reaction_count`                 | Total active emoji reactions across the copies                                           |
| `poll_option_votes`              | JSON array of `{ option, voterCount }` totals; `[]` for non-poll rows                    |
| `poll_member_count`              | Distinct recorded voters across the poll copies in the row; null for other message types |

Poll voter identifiers are SHA-256 hashed in the local message metadata so a participant can change
or clear a selection without inflating the count. Only option totals reach BigQuery. Poll voting
history collected before this feature was deployed cannot be reconstructed reliably; new vote
events are counted automatically. Delivery and read counts remain best-effort WhatsApp receipts.

Group recipient counts use the roster size obtained near send time, excluding the sending account.
If any copy has an unknown audience size, the row's `sent_member_count` is null. This includes
older group sends with no recorded roster size. Replies without a recorded quoted-message ID
cannot be attributed to a specific send.

## Verification

After restart, check the application logs for `Exported 7-day analytics window`, then run:

```sql
SELECT export_id, window_start, window_end, sent, received, read_recipients
FROM `my-google-cloud-project.openwa_analytics.message_analytics_7d`
ORDER BY window_end DESC
LIMIT 12;
```

To read the name-wise audience analytics:

```sql
SELECT
  export_id,
  target_audience,
  sent,
  received,
  active_groups,
  read_recipients
FROM `my-google-cloud-project.openwa_analytics.message_analytics_7d`
WHERE window_end = (
  SELECT MAX(window_end)
  FROM `my-google-cloud-project.openwa_analytics.message_analytics_7d`
)
ORDER BY target_audience;
```

To read individual-message analytics for the latest completed window:

```sql
SELECT
  target_audience,
  message_type,
  message_text,
  message_date,
  DATETIME(sent_at, 'Asia/Kolkata') AS sent_at_ist,
  sent_count,
  sent_member_count,
  reply_count,
  delivered_count,
  read_count,
  reaction_count,
  poll_member_count,
  poll_option_votes
FROM `my-google-cloud-project.openwa_analytics.message_analytics_7d_messages`
WHERE window_end = (
  SELECT MAX(window_end)
  FROM `my-google-cloud-project.openwa_analytics.message_analytics_7d_messages`
)
ORDER BY message_date DESC, sent_at_ist DESC, message_type, message_text;
```

Authentication, permission, and transient BigQuery errors are logged and retried on the next hourly
check. Invalid OpenWA destination configuration fails during application startup.
