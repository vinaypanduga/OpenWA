import { SessionStatsController, StatsController } from './stats.controller';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { StatsGroupSelectionDto, StatsQueryDto } from './dto/stats-query.dto';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { GroupAnalyticsRequestDto } from './dto/group-analytics.dto';

// Admins see installation-wide analytics; restricted dashboard identities see only assigned sessions.
describe('StatsController access control', () => {
  it('passes a restricted login session scope into overview analytics', async () => {
    const getOverview = jest.fn().mockResolvedValue({});
    const controller = new StatsController({ getOverview } as never);

    await controller.getOverview({ role: ApiKeyRole.OPERATOR, allowedSessions: ['api-session'] } as never);

    expect(getOverview).toHaveBeenCalledWith(['api-session']);
  });

  it('forwards the optional group filter to the statistics service', async () => {
    const getMessageStats = jest.fn().mockResolvedValue({});
    const controller = new StatsController({ getMessageStats } as never);

    await controller.getMessageStats({ period: '7d', groupId: 'alpha@g.us' }, { role: ApiKeyRole.ADMIN } as never);

    expect(getMessageStats).toHaveBeenCalledWith('7d', ['alpha@g.us'], undefined);
  });

  it('combines the legacy single-group filter with multiple group filters', async () => {
    const getMessageStats = jest.fn().mockResolvedValue({});
    const controller = new StatsController({ getMessageStats } as never);

    await controller.getMessageStats(
      {
        period: '30d',
        groupId: 'alpha@g.us',
        groupIds: ['beta@g.us', 'gamma@g.us'],
      },
      { role: ApiKeyRole.ADMIN } as never,
    );

    expect(getMessageStats).toHaveBeenCalledWith('30d', ['beta@g.us', 'gamma@g.us', 'alpha@g.us'], undefined);
  });

  it('passes a restricted login session scope into every message analytics query', async () => {
    const getMessageStats = jest.fn().mockResolvedValue({});
    const controller = new StatsController({ getMessageStats } as never);

    await controller.getMessageStats({ period: '24h' }, {
      role: ApiKeyRole.OPERATOR,
      allowedSessions: ['api-session'],
    } as never);

    expect(getMessageStats).toHaveBeenCalledWith('24h', undefined, ['api-session']);
  });

  it('accepts the full group collection for analytics and export with the login session scope', async () => {
    const getMessageStats = jest.fn();
    const getIndividualMessageAnalytics = jest.fn();
    const controller = new StatsController({ getMessageStats, getIndividualMessageAnalytics } as never);
    const groupIds = Array.from({ length: 364 }, (_, i) => `${i}@g.us`);
    const selection = plainToInstance(StatsGroupSelectionDto, { groupIds, period: '7d' });
    const key = { role: ApiKeyRole.OPERATOR, allowedSessions: ['api-session'] } as never;

    expect(await validate(selection)).toHaveLength(0);
    await controller.getSelectedGroupMessageStats(selection, key);
    await controller.exportSelectedGroupMessageAnalytics(selection, key);

    expect(getMessageStats).toHaveBeenCalledWith('7d', groupIds, ['api-session']);
    expect(getIndividualMessageAnalytics).toHaveBeenCalledWith('7d', ['api-session'], groupIds);
  });

  it('rejects an unscoped non-admin instead of exposing installation-wide analytics', async () => {
    const controller = new StatsController({ getMessageStats: jest.fn() } as never);
    await expect(
      controller.getMessageStats({ period: '24h' }, { role: ApiKeyRole.OPERATOR, allowedSessions: null } as never),
    ).rejects.toThrow('Analytics require an administrator or a session-scoped key');
  });
});

describe('SessionStatsController group analytics', () => {
  it('passes the URL session, group array, and days to the service', async () => {
    const getGroupAnalytics = jest.fn().mockResolvedValue({});
    const controller = new SessionStatsController({ getGroupAnalytics } as never);

    await controller.getGroupAnalytics('api-session', {
      groupIds: ['alpha@g.us', 'beta@g.us'],
      days: 7,
    });

    expect(getGroupAnalytics).toHaveBeenCalledWith('api-session', ['alpha@g.us', 'beta@g.us'], 7);
  });
});

describe('GroupAnalyticsRequestDto validation', () => {
  const errorsFor = (value: unknown) => validate(plainToInstance(GroupAnalyticsRequestDto, value));

  it('accepts an array of WhatsApp group IDs and an integer day range', async () => {
    await expect(errorsFor({ groupIds: ['alpha@g.us', 'beta@g.us'], days: 7 })).resolves.toHaveLength(0);
  });

  it.each([
    [{ groupIds: [], days: 7 }],
    [{ groupIds: ['person@c.us'], days: 7 }],
    [{ groupIds: ['alpha@g.us', 'alpha@g.us'], days: 7 }],
    [{ groupIds: ['alpha@g.us'], days: 0 }],
    [{ groupIds: ['alpha@g.us'], days: 91 }],
    [{ groupIds: ['alpha@g.us'], days: 1.5 }],
  ])('rejects invalid request %j', async value => {
    await expect(errorsFor(value)).resolves.not.toHaveLength(0);
  });

  it('converts a JSON-compatible numeric string to an integer', async () => {
    await expect(errorsFor({ groupIds: ['alpha@g.us'], days: '30' })).resolves.toHaveLength(0);
  });
});

describe('StatsQueryDto group filter', () => {
  const errorsFor = (groupId: string) => validate(Object.assign(new StatsQueryDto(), { groupId }));
  const arrayErrorsFor = (groupIds: string[]) => validate(Object.assign(new StatsQueryDto(), { groupIds }));

  it('accepts a WhatsApp group JID', async () => {
    await expect(errorsFor('120363000000000000@g.us')).resolves.toHaveLength(0);
  });

  it.each(['@g.us', 'person@c.us', 'group name@g.us'])('rejects invalid group id %s', async groupId => {
    await expect(errorsFor(groupId)).resolves.not.toHaveLength(0);
  });

  it('accepts multiple WhatsApp group JIDs', async () => {
    await expect(arrayErrorsFor(['alpha@g.us', 'beta@g.us'])).resolves.toHaveLength(0);
  });

  it('rejects an empty or invalid multi-group selection', async () => {
    await expect(arrayErrorsFor([])).resolves.not.toHaveLength(0);
    await expect(arrayErrorsFor(['alpha@g.us', 'person@c.us'])).resolves.not.toHaveLength(0);
  });
});

describe('StatsQueryDto period validation', () => {
  const errorsFor = (period: string) => validate(Object.assign(new StatsQueryDto(), { period }));

  it.each(['24h', '3d', '7d', '30d'])('accepts the %s analytics window', async period => {
    await expect(errorsFor(period)).resolves.toHaveLength(0);
  });

  it('rejects an unsupported analytics window', async () => {
    await expect(errorsFor('2d')).resolves.not.toHaveLength(0);
  });
});
