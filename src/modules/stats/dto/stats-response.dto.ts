import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Response shapes for the statistics routes — the raw handler value, no envelope.
 * Decorated properties avoid named utility types: emitDecoratorMetadata wraps a named type in a
 * runtime guard whose other arm can never execute, leaving an uncoverable branch.
 */

export class OverviewSessionsDto {
  @ApiProperty({ description: 'Sessions currently connected.', example: 2 })
  active!: number;

  @ApiProperty({ description: 'Sessions on record, connected or not.', example: 5 })
  total!: number;

  @ApiProperty({
    description: 'Session count per status value.',
    example: { ready: 2, disconnected: 3 },
    additionalProperties: { type: 'integer' },
  })
  byStatus!: { [status: string]: number };
}

export class OverviewTodayDto {
  @ApiProperty({ example: 12 }) sent!: number;
  @ApiProperty({ example: 34 }) received!: number;
}

export class OverviewMessagesDto {
  @ApiProperty({ description: 'All-time sent count.', example: 1024 })
  sent!: number;

  @ApiProperty({ description: 'All-time received count.', example: 2048 })
  received!: number;

  @ApiProperty({ description: 'Sends the gateway recorded as failed.', example: 3 })
  failed!: number;

  @ApiProperty({ type: OverviewTodayDto, description: "Today's counts, in the server's timezone." })
  today!: OverviewTodayDto;
}

export class OverviewStatsResponseDto {
  @ApiProperty({ type: OverviewSessionsDto })
  sessions!: OverviewSessionsDto;

  @ApiProperty({ type: OverviewMessagesDto })
  messages!: OverviewMessagesDto;
}

export class TimeSeriesPointDto {
  @ApiProperty({ description: 'Bucket start, ISO-8601.', example: '2026-08-07T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: 12 }) sent!: number;
  @ApiProperty({ example: 34 }) received!: number;
}

export class MessageAnalyticsSummaryDto {
  @ApiProperty({ description: 'Outgoing messages recorded during the period.', example: 120 }) sent!: number;
  @ApiPropertyOptional({
    description: 'Exact intended recipients across successful sends, or null when an audience size is unknown.',
    type: Number,
    nullable: true,
    example: 320,
  })
  sentRecipients?: number | null;
  @ApiPropertyOptional({
    description: 'Exact recipient subtotal for sends with known audience sizes, or null when none are known.',
    type: Number,
    nullable: true,
    example: 120,
  })
  recordedSentRecipients?: number | null;
  @ApiPropertyOptional({ description: 'Successful sends without a recorded audience size.', example: 2 })
  unknownSentAudienceMessages?: number;
  @ApiProperty({ description: 'Incoming messages recorded during the period.', example: 85 }) received!: number;
  @ApiProperty({ description: 'Distinct session-and-chat pairs with message activity during the period.', example: 42 })
  interactions!: number;

  @ApiProperty({
    description: 'Sum of each chat’s distinct people who received at least one outgoing message during the period.',
    example: 340,
  })
  deliveredRecipients!: number;

  @ApiProperty({
    description: 'Sum of each chat’s distinct people who read at least one outgoing message during the period.',
    example: 275,
  })
  readRecipients!: number;

  @ApiProperty({ description: 'Outgoing messages with at least one active emoji reaction.', example: 18 })
  reactedMessages!: number;

  @ApiProperty({ description: 'Active emoji reactions across outgoing messages.', example: 27 })
  emojiReactions!: number;
}

export class StatsBySessionDto {
  @ApiProperty({ example: '0a941dac-a965-45e7-b318-74ae8be134f0' }) sessionId!: string;
  @ApiProperty({ example: 'primary' }) name!: string;
  @ApiProperty({ example: 12 }) sent!: number;
  @ApiProperty({ example: 34 }) received!: number;
}

export class StatsByTypeBreakdownDto {
  @ApiProperty({ description: 'Stored message content type.', example: 'image' }) type!: string;
  @ApiProperty({ description: 'Outgoing messages of this type.', example: 18 }) sent!: number;
  @ApiProperty({ description: 'Incoming messages of this type.', example: 24 }) received!: number;
  @ApiProperty({ description: 'Sent and received messages of this type.', example: 42 }) total!: number;
  @ApiProperty({ description: 'Sum of each chat’s distinct recipients of this message type.', example: 48 })
  deliveredRecipients!: number;
  @ApiProperty({ description: 'Sum of each chat’s distinct readers of this message type.', example: 37 })
  readRecipients!: number;
}

export class StatsTopChatDto {
  @ApiProperty({ example: '628123456789@c.us' })
  chatId!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Null when no name is known for the chat.' })
  chatName!: string | null;

  @ApiProperty({ description: 'Messages sent by the account to this chat.', example: 18 }) sent!: number;

  @ApiProperty({ description: 'Messages received from this chat.', example: 24 }) received!: number;

  @ApiProperty({ example: 42 }) messageCount!: number;

  @ApiProperty({ description: 'Distinct people who received an outgoing message in this chat.', example: 48 })
  deliveredRecipients!: number;

  @ApiProperty({ description: 'Distinct people who read an outgoing message in this chat.', example: 37 })
  readRecipients!: number;

  @ApiProperty({ description: 'Most recent message timestamp.', example: '2026-08-07 12:34:56' })
  lastActive!: string;
}

export class StatsGroupBreakdownDto {
  @ApiProperty({ example: '120363000000000000@g.us' }) groupId!: string;

  @ApiProperty({ type: String, nullable: true, description: 'An available stored name for the group.' })
  groupName!: string | null;

  @ApiProperty({ example: 65 }) sent!: number;
  @ApiProperty({ example: 41 }) received!: number;
  @ApiProperty({ example: 106 }) total!: number;
  @ApiProperty({ description: 'Distinct members who received an outgoing message in this group.', example: 225 })
  deliveredRecipients!: number;
  @ApiProperty({ description: 'Distinct members who read an outgoing message in this group.', example: 190 })
  readRecipients!: number;
  @ApiProperty({ description: 'Outgoing messages in this group with at least one active emoji reaction.', example: 12 })
  reactedMessages!: number;
  @ApiProperty({ description: 'Active emoji reactions on outgoing messages in this group.', example: 18 })
  emojiReactions!: number;
}

export class MessageStatsResponseDto {
  @ApiProperty({ type: MessageAnalyticsSummaryDto, description: 'Headline metrics for the requested period.' })
  summary!: MessageAnalyticsSummaryDto;

  @ApiProperty({ type: [TimeSeriesPointDto], description: 'One point per bucket over the requested period.' })
  timeSeries!: TimeSeriesPointDto[];

  @ApiProperty({
    description: 'Message count per message type.',
    example: { text: 900, image: 124 },
    additionalProperties: { type: 'integer' },
  })
  byType!: { [messageType: string]: number };

  @ApiProperty({
    type: [StatsByTypeBreakdownDto],
    description: 'Sent, received, total, delivered-recipient, and read-recipient counts for each content type.',
  })
  byTypeBreakdown!: StatsByTypeBreakdownDto[];

  @ApiProperty({ type: [StatsBySessionDto] })
  bySession!: StatsBySessionDto[];

  @ApiProperty({ type: [StatsTopChatDto] })
  topChats!: StatsTopChatDto[];

  @ApiProperty({
    type: [StatsGroupBreakdownDto],
    description: 'Per-group message totals for the requested period, unaffected by the optional groupId filter.',
  })
  groupBreakdown!: StatsGroupBreakdownDto[];
}

export class SessionStatsSessionDto {
  @ApiProperty({ example: '0a941dac-a965-45e7-b318-74ae8be134f0' }) id!: string;
  @ApiProperty({ example: 'primary' }) name!: string;
  @ApiProperty({ example: 'ready' }) status!: string;
}

export class SessionStatsMessagesDto {
  @ApiProperty({ example: 1024 }) sent!: number;
  @ApiProperty({ example: 2048 }) received!: number;
  @ApiProperty({ example: 46 }) today!: number;
  @ApiProperty({ example: 3 }) failed!: number;
}

export class SessionStatsTopChatDto {
  @ApiProperty({ example: '628123456789@c.us' })
  chatId!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Null when no name is known for the chat.' })
  chatName!: string | null;

  @ApiProperty({ example: 42 }) count!: number;

  @ApiProperty({ description: 'ISO-8601 timestamp of the last message.', example: '2026-08-07T12:00:00.000Z' })
  lastActive!: string;
}

export class SessionHourlyActivityDto {
  @ApiProperty({ description: 'Hour of day, 0-23.', example: 9 }) hour!: number;
  @ApiProperty({ example: 12 }) sent!: number;
  @ApiProperty({ example: 34 }) received!: number;
}

export class SessionStatsResponseDto {
  @ApiProperty({ type: SessionStatsSessionDto })
  session!: SessionStatsSessionDto;

  @ApiProperty({ type: SessionStatsMessagesDto })
  messages!: SessionStatsMessagesDto;

  @ApiProperty({ type: [SessionStatsTopChatDto] })
  topChats!: SessionStatsTopChatDto[];

  @ApiProperty({ type: [SessionHourlyActivityDto] })
  hourlyActivity!: SessionHourlyActivityDto[];
}
