import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  OnModuleInit,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, UpdateQueryBuilder, DeleteQueryBuilder, type QueryDeepPartialEntity } from 'typeorm';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'crypto';
import { ipMatches } from '../../common/utils/ip';
import { hashApiKey } from './api-key-hash';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { CreateApiKeyDto, UpdateApiKeyDto } from './dto';
import { createLogger } from '../../common/services/logger.service';
import { readBootstrapKey, removeBootstrapKey, writeBootstrapKey } from './bootstrap-key-file';
import { ApiKeyUsageTracker } from './api-key-usage-tracker.service';
import { EventsGateway, type ApiKeyEvictionReason } from '../events/events.gateway';
import { dashboardRole, type DashboardRole, PROGRAM_DASHBOARD_KEY_PREFIX } from './program-dashboard-access';
import {
  DashboardSessionService,
  DASHBOARD_SESSION_PREFIX,
  dashboardCredentialVersion,
  dashboardTokenHash,
} from './dashboard-session.service';

const SECONDARY_DASHBOARD_KEY_PREFIX = 'dash_login_2';
const PRIMARY_DASHBOARD_KEY_PREFIX = 'dash_login_1';

function dashboardSessionScope(
  name: 'DASHBOARD_PRIMARY_ALLOWED_SESSIONS' | 'DASHBOARD_SECONDARY_ALLOWED_SESSIONS',
): string[] | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  const ids = [
    ...new Set(
      value
        .split(',')
        .map(id => id.trim())
        .filter(Boolean),
    ),
  ];
  return ids.length ? ids : null;
}

/**
 * Resolves the API key to seed on first boot (when no keys exist yet).
 * Precedence: an explicit `API_MASTER_KEY` always wins; otherwise a
 * cryptographically random `owa_k1_` key is generated — the secure default,
 * including in non-production. The legacy fixed `dev-admin-key` is used only when
 * a developer explicitly opts in with `ALLOW_DEV_API_KEY=true`, never by default.
 */
export function resolveSeedApiKey(): string {
  if (process.env.API_MASTER_KEY) {
    return process.env.API_MASTER_KEY;
  }
  if (process.env.ALLOW_DEV_API_KEY === 'true') {
    return 'dev-admin-key';
  }
  return `owa_k1_${randomBytes(32).toString('hex')}`;
}

/**
 * The line to print for the API key in the startup banner. The full raw key is shown ONLY when it was
 * just created (first run, when the operator needs to capture it once). On every subsequent boot the
 * key is masked to a short non-secret fingerprint, so the live admin key is not re-written to the log
 * pipeline (Docker/Loki/CloudWatch) on each restart — it stays in `data/.api-key` (0600) and the
 * dashboard. A placeholder (e.g. "(check dashboard for keys)") is passed through unchanged.
 */
export function bannerKeyLine(displayKey: string, isNewKey: boolean): string {
  if (isNewKey) return displayKey;
  if (displayKey.startsWith('(')) return displayKey;
  return `${displayKey.slice(0, 8)}… (full key in data/.api-key or the dashboard)`;
}

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('AuthService');
  private dashboardKeyRecovery: Promise<{ apiKey: string; role: ApiKeyRole }> | null = null;
  private readonly dashboardKeyProvisioning = new Map<string, Promise<ApiKey>>();

  constructor(
    @InjectRepository(ApiKey, 'main')
    private readonly apiKeyRepository: Repository<ApiKey>,
    private readonly usageTracker: ApiKeyUsageTracker,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly dashboardSessions?: DashboardSessionService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Seed a default API key if none exist
    const count = await this.apiKeyRepository.count();
    let displayKey: string;
    let isNewKey = false;

    if (count === 0) {
      displayKey = resolveSeedApiKey();

      await this.seedApiKey(displayKey, 'Default Admin Key', ApiKeyRole.ADMIN);
      isNewKey = true;

      // Save raw key to file for startup script to read (owner-only — it's the raw admin key).
      try {
        writeBootstrapKey(displayKey);
      } catch (err) {
        this.logger.warn('Could not save API key file', { error: String(err) });
      }
    } else {
      // Read the saved bootstrap key from the file — but only while it still resolves to a LIVE
      // key; a revoked/rotated/deleted key must not be advertised in the banner.
      displayKey = (await this.readLiveBootstrapKey()) ?? '(check dashboard for keys)';
    }

    // Always show the welcome banner on startup
    const apiBaseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 2785}`;
    // The dashboard is served by NestJS at the same origin as the API now, so default to it.
    const dashboardUrl = process.env.DASHBOARD_URL || apiBaseUrl;

    this.logger.log('');
    this.logger.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    this.logger.log('');
    this.logger.log('  🟢 Welcome to OpenWA - WhatsApp API Gateway');
    this.logger.log('');
    this.logger.log(`  📊 Dashboard: ${dashboardUrl}`);
    this.logger.log(`  📚 API Docs:  ${apiBaseUrl}/api/docs`);
    this.logger.log('');
    if (isNewKey) {
      this.logger.log('  🔑 API Key (newly created):');
    } else {
      this.logger.log('  🔑 API Key:');
    }
    this.logger.log(`     ${bannerKeyLine(displayKey, isNewKey)}`);
    this.logger.log('');
    this.logger.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    this.logger.log('');
  }

  /** Flush the coalesced usage counters before the DB connection closes. See ApiKeyUsageTracker. */
  async onModuleDestroy(): Promise<void> {
    await this.usageTracker.flushOnShutdown();
  }

  /**
   * Exchange operator-configured dashboard credentials for the persisted dashboard API key.
   * A missing raw-key file is repaired once after credentials are verified; normal login and every
   * browser refresh reuse that key. The global throttler protects the public controller route.
   */
  async authenticateDashboard(email: string, password: string): Promise<{ apiKey: string; role: ApiKeyRole }> {
    const configuredEmail = process.env.DASHBOARD_LOGIN_EMAIL?.trim().toLowerCase();
    const configuredPassword = process.env.DASHBOARD_LOGIN_PASSWORD;
    if (!configuredEmail || !configuredPassword) {
      throw new ServiceUnavailableException('Dashboard email/password login is not configured');
    }

    const suppliedEmail = email.trim().toLowerCase();
    if (
      !this.constantTimeMatches(suppliedEmail, configuredEmail) ||
      !this.constantTimeMatches(password, configuredPassword)
    ) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const rawKey = await this.readLiveBootstrapKey();
    if (rawKey) {
      const stored = await this.apiKeyRepository.findOne({ where: { keyHash: this.hashKey(rawKey) } });
      if (stored) return { apiKey: rawKey, role: stored.role };
    }

    return this.recoverDashboardKey();
  }

  private constantTimeMatches(value: string, expected: string): boolean {
    const valueHash = createHash('sha256').update(value).digest();
    const expectedHash = createHash('sha256').update(expected).digest();
    return timingSafeEqual(valueHash, expectedHash);
  }

  async loginDashboard(email: string, password: string): Promise<{ apiKey: string; role: DashboardRole }> {
    const programEmail = process.env.DASHBOARD_PROGRAM_LOGIN_EMAIL?.trim().toLowerCase();
    const programPassword = process.env.DASHBOARD_PROGRAM_LOGIN_PASSWORD;
    const secondaryEmail = process.env.DASHBOARD_SECONDARY_LOGIN_EMAIL?.trim().toLowerCase();
    const secondaryPassword = process.env.DASHBOARD_SECONDARY_LOGIN_PASSWORD;
    const suppliedEmail = email.trim().toLowerCase();
    const isSecondary = Boolean(
      secondaryEmail &&
      secondaryPassword &&
      this.constantTimeMatches(suppliedEmail, secondaryEmail) &&
      this.constantTimeMatches(password, secondaryPassword),
    );

    let key: ApiKey;
    let credentialVersion: string;
    if (programEmail && programPassword && this.constantTimeMatches(suppliedEmail, programEmail)) {
      if (!this.constantTimeMatches(password, programPassword))
        throw new UnauthorizedException('Invalid email or password');
      const programScope = dashboardSessionScope('DASHBOARD_PRIMARY_ALLOWED_SESSIONS');
      if (programScope?.length !== 1)
        throw new ServiceUnavailableException('Program dashboard session is not configured');
      key = await this.getOrCreateDashboardIdentity(
        PROGRAM_DASHBOARD_KEY_PREFIX,
        'Program Dashboard Login',
        ApiKeyRole.OPERATOR,
        programScope,
      );
      credentialVersion = dashboardCredentialVersion(programEmail, programPassword);
    } else if (isSecondary && secondaryEmail && secondaryPassword) {
      key = await this.getOrCreateDashboardIdentity(
        SECONDARY_DASHBOARD_KEY_PREFIX,
        'Secondary Dashboard Login',
        ApiKeyRole.OPERATOR,
        dashboardSessionScope('DASHBOARD_SECONDARY_ALLOWED_SESSIONS'),
      );
      credentialVersion = dashboardCredentialVersion(secondaryEmail, secondaryPassword);
    } else {
      const verified = await this.authenticateDashboard(email, password);
      const primaryScope = dashboardSessionScope('DASHBOARD_PRIMARY_ALLOWED_SESSIONS');
      key = primaryScope
        ? await this.getOrCreateDashboardIdentity(
            PRIMARY_DASHBOARD_KEY_PREFIX,
            'Primary Dashboard Login',
            ApiKeyRole.ADMIN,
            primaryScope,
          )
        : await this.validateApiKey(verified.apiKey);
      credentialVersion = dashboardCredentialVersion(
        process.env.DASHBOARD_LOGIN_EMAIL,
        process.env.DASHBOARD_LOGIN_PASSWORD,
      );
    }

    if (!this.dashboardSessions) throw new ServiceUnavailableException('Dashboard sessions unavailable');
    const issued = await this.dashboardSessions.issue(key.id, credentialVersion);
    for (const hash of issued.evicted) this.evictDashboardSockets(hash);
    return { apiKey: issued.token, role: dashboardRole(key) };
  }

  /** Provision a dashboard-only principal; its opaque key is never returned as an API credential. */
  private async getOrCreateDashboardIdentity(
    keyPrefix: string,
    name: string,
    role: ApiKeyRole,
    allowedSessions: string[] | null,
  ): Promise<ApiKey> {
    const existing = await this.apiKeyRepository.findOne({ where: { keyPrefix } });
    if (existing) {
      if (!existing.isActive || (existing.expiresAt && existing.expiresAt <= new Date())) {
        throw new UnauthorizedException('Dashboard login is disabled');
      }
      const current = [...(existing.allowedSessions ?? [])].sort();
      const configured = [...(allowedSessions ?? [])].sort();
      if (existing.role !== role || JSON.stringify(current) !== JSON.stringify(configured)) {
        await this.apiKeyRepository.update(existing.id, { role, allowedSessions });
        existing.role = role;
        existing.allowedSessions = allowedSessions;
      }
      return existing;
    }

    if (!this.dashboardKeyProvisioning.has(keyPrefix)) {
      this.dashboardKeyProvisioning.set(
        keyPrefix,
        (async () => {
          const opaqueSecret = `owa_k1_${randomBytes(32).toString('hex')}`;
          const key = this.apiKeyRepository.create({
            name,
            keyHash: this.hashKey(opaqueSecret),
            keyPrefix,
            role,
            allowedIps: null,
            allowedSessions,
            expiresAt: null,
          });
          const saved = await this.apiKeyRepository.save(key);
          this.logger.log('Dashboard login identity created', {
            keyId: saved.id,
            role: saved.role,
            action: 'secondary_dashboard_identity_created',
          });
          return saved;
        })(),
      );
    }

    const provisioning = this.dashboardKeyProvisioning.get(keyPrefix)!;
    try {
      return await provisioning;
    } finally {
      if (this.dashboardKeyProvisioning.get(keyPrefix) === provisioning)
        this.dashboardKeyProvisioning.delete(keyPrefix);
    }
  }

  async logoutDashboard(token?: string): Promise<void> {
    if (!token?.startsWith(DASHBOARD_SESSION_PREFIX)) return;
    await this.dashboardSessions?.revoke(token);
    this.evictDashboardSockets(dashboardTokenHash(token));
  }

  private evictDashboardSockets(hash: string): void {
    try {
      this.moduleRef.get(EventsGateway, { strict: false })?.evictDashboardSession(hash);
    } catch {
      // HTTP authorization still rejects the revoked token if the optional gateway is absent.
    }
  }

  /** Encrypt the raw dashboard key for a persistent HttpOnly browser cookie. */
  createDashboardSessionToken(rawKey: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.dashboardSessionEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(rawKey, 'utf8'), cipher.final()]);
    return [
      'v1',
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
    ].join('.');
  }

  /** Restore and revalidate a dashboard key from its encrypted persistent cookie. */
  async restoreDashboardSession(token: string): Promise<{ apiKey: string; role: DashboardRole }> {
    try {
      const [version, ivPart, ciphertextPart, tagPart] = token.split('.');
      if (version !== 'v1' || !ivPart || !ciphertextPart || !tagPart) throw new Error('Malformed token');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.dashboardSessionEncryptionKey(),
        Buffer.from(ivPart, 'base64url'),
      );
      decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
      const rawKey = Buffer.concat([
        decipher.update(Buffer.from(ciphertextPart, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
      if (this.dashboardSessions && !rawKey.startsWith(DASHBOARD_SESSION_PREFIX)) {
        throw new UnauthorizedException('Please sign in again');
      }
      const apiKey = await this.validateApiKey(rawKey);
      return { apiKey: rawKey, role: dashboardRole(apiKey) };
    } catch {
      throw new UnauthorizedException('Dashboard login session is invalid or expired');
    }
  }

  private dashboardSessionEncryptionKey(): Buffer {
    const password = process.env.DASHBOARD_LOGIN_PASSWORD;
    if (!password) throw new ServiceUnavailableException('Dashboard email/password login is not configured');
    return createHash('sha256')
      .update('openwa-dashboard-session\0')
      .update(password)
      .update(process.env.API_KEY_PEPPER ?? '')
      .digest();
  }

  /**
   * Recover from a deployment that retained main.sqlite but lost the plaintext bootstrap-key file.
   * The in-process promise coalesces simultaneous login attempts so only one replacement row can be
   * inserted. If the persistent file cannot be written, roll the row back to avoid key-table growth.
   */
  private async recoverDashboardKey(): Promise<{ apiKey: string; role: ApiKeyRole }> {
    if (!this.dashboardKeyRecovery) {
      this.dashboardKeyRecovery = (async () => {
        const { apiKey, rawKey } = await this.createApiKey({
          name: 'Dashboard Login Key',
          role: ApiKeyRole.ADMIN,
        });
        try {
          writeBootstrapKey(rawKey);
        } catch (error) {
          try {
            await this.apiKeyRepository.remove(apiKey);
          } catch (rollbackError) {
            this.logger.error('Could not roll back an unpersisted dashboard recovery key', String(rollbackError), {
              action: 'dashboard_key_recovery_rollback_failed',
            });
          }
          throw new ServiceUnavailableException(
            `Dashboard key recovery could not write the bootstrap key file: ${String(error)}`,
          );
        }
        this.logger.warn('Recovered the missing dashboard bootstrap key file with one replacement admin key', {
          keyId: apiKey.id,
          action: 'dashboard_key_recovered',
        });
        return { apiKey: rawKey, role: apiKey.role };
      })();
    }

    const recovery = this.dashboardKeyRecovery;
    try {
      return await recovery;
    } finally {
      if (this.dashboardKeyRecovery === recovery) this.dashboardKeyRecovery = null;
    }
  }

  /**
   * Read the bootstrap key file for the startup banner — only while it still points at a LIVE key.
   * The file is written once at first boot; when that key is later revoked, rotated, or deleted, the
   * file (and the banner quoting it) would otherwise keep advertising a dead credential. A stale file
   * is removed here too, so a backup restore that lost the key self-heals on the next boot.
   * Returns null when the file is absent, unreadable, empty, or stale.
   */
  private async readLiveBootstrapKey(): Promise<string | null> {
    const rawKey = readBootstrapKey(this.logger);
    if (!rawKey) return null;
    const stored = await this.apiKeyRepository.findOne({ where: { keyHash: this.hashKey(rawKey) } });
    const live = Boolean(stored && stored.isActive && (!stored.expiresAt || stored.expiresAt > new Date()));
    if (live) return rawKey;
    if (!stored) {
      // A hash miss alone does not prove the key is gone: the same raw key hashes differently under
      // a changed API_KEY_PEPPER. The prefix is seeded unhashed alongside the key, so it still finds
      // the row — when it resolves, the file holds the only copy of a still-live key and must
      // survive. Delete only when nothing carries the prefix either (e.g. a backup restore that
      // lost the key row), preserving the documented self-heal.
      const byPrefix = await this.apiKeyRepository.findOne({ where: { keyPrefix: rawKey.substring(0, 12) } });
      if (byPrefix) {
        this.logger.warn(
          'Bootstrap API key file does not match any stored key hash — API_KEY_PEPPER changed since the key was seeded? The key itself is still live, so the file is kept; restore the original pepper or rotate the key to repair.',
          { keyPrefix: byPrefix.keyPrefix, action: 'bootstrap_key_pepper_mismatch' },
        );
        return null;
      }
    }
    removeBootstrapKey('it no longer resolves to an active key', this.logger);
    return null;
  }

  /**
   * Remove the bootstrap key file when it still holds the key being revoked or deleted, so the next
   * boot's banner cannot point the operator at a dead credential. The file is an operator
   * convenience (banner + backup scripts); it is never read for seeding or authentication, so
   * removing it cannot break first-boot seeding — seeding writes it only when no keys exist.
   */
  private removeBootstrapKeyFileIfMatching(apiKey: ApiKey): void {
    const fileKey = readBootstrapKey(this.logger);
    if (!fileKey || this.hashKey(fileKey) !== apiKey.keyHash) return;
    removeBootstrapKey('its key was revoked or deleted', this.logger);
  }

  private async seedApiKey(rawKey: string, name: string, role: ApiKeyRole): Promise<ApiKey> {
    const keyHash = this.hashKey(rawKey);
    const keyPrefix = rawKey.substring(0, 12);

    const apiKey = this.apiKeyRepository.create({
      name,
      keyHash,
      keyPrefix,
      role,
    });

    return this.apiKeyRepository.save(apiKey);
  }

  async createApiKey(dto: CreateApiKeyDto): Promise<{ apiKey: ApiKey; rawKey: string }> {
    // Generate secure random key: owa_k1_<32 bytes hex>
    const rawKey = `owa_k1_${randomBytes(32).toString('hex')}`;
    const keyHash = this.hashKey(rawKey);
    const keyPrefix = rawKey.substring(0, 12);

    const apiKey = this.apiKeyRepository.create({
      name: dto.name,
      keyHash,
      keyPrefix,
      role: dto.role || ApiKeyRole.OPERATOR,
      allowedIps: dto.allowedIps || null,
      allowedSessions: dto.allowedSessions || null,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
    });

    const saved = await this.apiKeyRepository.save(apiKey);
    this.logger.log(`API key created: ${saved.name}`, {
      keyId: saved.id,
      role: saved.role,
      action: 'api_key_created',
    });

    return { apiKey: saved, rawKey };
  }

  async findAll(): Promise<ApiKey[]> {
    return this.apiKeyRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  async findOne(id: string): Promise<ApiKey> {
    const apiKey = await this.apiKeyRepository.findOne({ where: { id } });
    if (!apiKey) {
      throw new NotFoundException(`API key with id '${id}' not found`);
    }
    return apiKey;
  }

  async update(id: string, dto: UpdateApiKeyDto): Promise<ApiKey> {
    const apiKey = await this.findOne(id);

    // Scoping the last unscoped admin (non-empty allowedSessions) strips key-management just as
    // surely as demoting or expiring it: @RequireUnscopedKey would then 403 every lifecycle route.
    const removesOrSchedulesLastAdmin =
      (dto.role !== undefined && dto.role !== ApiKeyRole.ADMIN) ||
      (dto.expiresAt !== undefined && dto.expiresAt !== null) ||
      (dto.allowedSessions !== undefined && dto.allowedSessions.length > 0);

    // Capture the authorization-relevant fields BEFORE applying the change. Only a change to role,
    // allowedIps, allowedSessions, or expiry can widen or restrict what an already-connected WebSocket
    // socket may see, so only those trigger eviction of live /events sockets — a benign rename must
    // NOT disconnect clients. REST enforces the new state immediately; without eviction a live socket
    // keeps streaming events for sessions/IPs the key just lost until it resubscribes or drops.
    const before = {
      role: apiKey.role,
      allowedIps: apiKey.allowedIps,
      allowedSessions: apiKey.allowedSessions,
      expiresAt: apiKey.expiresAt,
    };

    const patch: QueryDeepPartialEntity<ApiKey> = {};
    if (dto.name) patch.name = dto.name;
    if (dto.role) patch.role = dto.role;
    if (dto.allowedIps !== undefined) patch.allowedIps = dto.allowedIps;
    if (dto.allowedSessions !== undefined) patch.allowedSessions = dto.allowedSessions;
    if (dto.expiresAt !== undefined) patch.expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;

    let saved: ApiKey;
    if (removesOrSchedulesLastAdmin && apiKey.role === ApiKeyRole.ADMIN) {
      // The guard's predicate is the target's ROLE, not its usability snapshot: usability also
      // depends on isActive/expiry/scope, which the guarded statement itself evaluates against live
      // row state. A non-admin target genuinely cannot strand the system, so it stays lock-free.
      const result = await this.withLastAdminGuard(
        this.apiKeyRepository.createQueryBuilder().update(ApiKey).set(patch),
        id,
      ).execute();
      await this.assertMutationApplied(id, result.affected);
      // The row's post-write state, for the eviction comparison below.
      saved = await this.findOne(id);
    } else {
      await this.applyUnguardedUpdate(patch, id);
      // The row's post-write state, for the eviction comparison below.
      saved = await this.findOne(id);
    }

    // Compare membership, not order: a pure reorder of allowedIps/allowedSessions is a no-op for the
    // .includes()-based enforcement, so sort before stringify to avoid a spurious eviction on a reorder.
    const ordered = (v: string[] | null) => (v ? [...v].sort() : v);
    const authzChanged =
      saved.role !== before.role ||
      saved.expiresAt?.getTime() !== before.expiresAt?.getTime() ||
      JSON.stringify(ordered(saved.allowedIps)) !== JSON.stringify(ordered(before.allowedIps)) ||
      JSON.stringify(ordered(saved.allowedSessions)) !== JSON.stringify(ordered(before.allowedSessions));
    if (authzChanged) {
      this.evictActiveSockets(id, 'authorization_changed');
    }
    return saved;
  }

  async delete(id: string): Promise<void> {
    const apiKey = await this.findOne(id);
    if (apiKey.role === ApiKeyRole.ADMIN) {
      const result = await this.withLastAdminGuard(
        this.apiKeyRepository.createQueryBuilder().delete().from(ApiKey),
        id,
      ).execute();
      await this.assertMutationApplied(id, result.affected);
    } else {
      // A non-admin target cannot strand the system — no guard needed.
      await this.apiKeyRepository.remove(apiKey);
    }
    // Drop any un-flushed usage accumulator so a deleted key leaves nothing behind in the Map.
    this.usageTracker.forget(id);
    this.removeBootstrapKeyFileIfMatching(apiKey);
    this.evictActiveSockets(id, 'deleted');
    this.logger.log(`API key deleted: ${apiKey.name}`, {
      keyId: id,
      action: 'api_key_deleted',
    });
  }

  async revoke(id: string): Promise<ApiKey> {
    const apiKey = await this.findOne(id);
    let saved: ApiKey;
    if (apiKey.role === ApiKeyRole.ADMIN) {
      const result = await this.withLastAdminGuard(
        this.apiKeyRepository.createQueryBuilder().update(ApiKey).set({ isActive: false }),
        id,
      ).execute();
      await this.assertMutationApplied(id, result.affected);
      saved = await this.findOne(id);
    } else {
      // A non-admin target cannot strand the system — no guard needed.
      await this.applyUnguardedUpdate({ isActive: false }, id);
      saved = await this.findOne(id);
    }
    // A revoked key fails validation before its next flush, so its accumulator would orphan —
    // drop it here.
    this.usageTracker.forget(id);
    this.removeBootstrapKeyFileIfMatching(apiKey);
    // Kick any WebSocket connections already authenticated with this key: without this, a revoked
    // key keeps receiving events on already-subscribed sockets until they happen to disconnect.
    this.evictActiveSockets(id, 'revoked');
    return saved;
  }

  /**
   * "Usable admin" — the SQL-level subject of the last-admin invariant: an active, unexpired ADMIN
   * key with NO session scope. The key-lifecycle routes are fenced behind @RequireUnscopedKey
   * (AuthController), so a session-scoped admin can authenticate but can never manage keys —
   * counting it as a surviving admin would bless the removal of the last key that actually can, a
   * permanent management lockout with no in-band recovery (the boot seed only fires on an EMPTY
   * table, not on zero unscoped admins). The simple-array column stores an empty array as '' (rows
   * updated with allowedSessions: [] hold exactly that), so "no session scope" is NULL or ''.
   * Dates are stored as UTC "YYYY-MM-DD HH:mm:ss.SSS" strings, so :guardNow is bound in that exact
   * format (see guardNowParam) and the string comparison is chronological. Parameterized by column
   * prefix so one definition serves both the row being mutated (bare) and the EXISTS subquery's
   * `other` row.
   */
  private static usableAdminCondition(prefix: string): string {
    const col = (name: string) => (prefix ? `"${prefix}"."${name}"` : `"${name}"`);
    return (
      `${col('role')} = :adminRole AND ${col('isActive')} = 1 AND ` +
      `(${col('expiresAt')} IS NULL OR ${col('expiresAt')} > :guardNow) AND ` +
      `(${col('allowedSessions')} = '' OR ${col('allowedSessions')} IS NULL)`
    );
  }

  /**
   * The instant bound as :guardNow, formatted exactly as the SQLite driver persists datetime
   * columns (UTC "YYYY-MM-DD HH:mm:ss.SSS" — what AbstractSqliteDriver writes for a Date), so the
   * guard's comparison against stored expiresAt values is chronological.
   */
  private static guardNowParam(): string {
    return new Date().toISOString().slice(0, 23).replace('T', ' ');
  }

  /**
   * Bind the last-admin guard onto a single-row UPDATE/DELETE: the statement touches its target row
   * ONLY when that row is not a usable admin, or another usable admin survives it. The guard runs
   * inside the same statement as the write, so the database serializes concurrent last-admin
   * mutations — including across processes sharing this database. The disjunct is parenthesized
   * explicitly: without the outer parens, `id = :id AND NOT (…) OR EXISTS (…)` would parse as
   * `(id = :id AND NOT …) OR EXISTS (…)` and the EXISTS branch would escape the row scope.
   */
  private withLastAdminGuard<T extends UpdateQueryBuilder<ApiKey> | DeleteQueryBuilder<ApiKey>>(qb: T, id: string): T {
    // Cast: the chained this-types collapse to the union across a generic receiver.
    return qb
      .where('"id" = :id', { id })
      .andWhere(
        `(NOT (${AuthService.usableAdminCondition('')}) OR EXISTS (` +
          `SELECT 1 FROM "api_keys" "other" WHERE "other"."id" <> :id AND ${AuthService.usableAdminCondition('other')}))`,
      )
      .setParameters({ adminRole: ApiKeyRole.ADMIN, guardNow: AuthService.guardNowParam() }) as T;
  }

  /**
   * A guarded statement that affected zero rows either hit the guard (the target was the last
   * usable admin) or lost a race with a concurrent delete (the row is gone). Distinguish by
   * re-reading: findOne raises the same NotFoundException it does anywhere else, and a row that
   * still exists was refused by the guard.
   */
  private async assertMutationApplied(id: string, affected: number | null | undefined): Promise<void> {
    if (affected) return;
    await this.findOne(id);
    throw new ConflictException('Cannot remove the last active admin key');
  }

  /**
   * Apply a single-row UPDATE with no last-admin guard — the caller has established the target
   * cannot strand the system (non-admin target, or a non-stripping patch). The SET list is only
   * the patch itself: saving the pre-read ENTITY instead would write every column from that
   * snapshot, resurrecting a revoke or demote that committed between the read and the write (a
   * rename writing isActive: true back over a concurrent false, for instance). There is no guard
   * clause that can refuse, so zero affected rows can only mean a concurrent delete won the race;
   * the re-read then raises the same NotFoundException the pre-read would have.
   */
  private async applyUnguardedUpdate(patch: QueryDeepPartialEntity<ApiKey>, id: string): Promise<void> {
    const result = await this.apiKeyRepository
      .createQueryBuilder()
      .update(ApiKey)
      .set(patch)
      .where('"id" = :id', { id })
      .execute();
    if (!result.affected) {
      await this.findOne(id);
    }
  }

  /**
   * Disconnect every WebSocket socket authenticated with the given key id. Resolved lazily via
   * ModuleRef (not constructor injection) to avoid a static DI cycle between AuthModule and
   * EventsModule. Best-effort: if the WS gateway isn't loaded (or has no sockets for the key),
   * this is a silent no-op.
   */
  private evictActiveSockets(keyId: string, reason: ApiKeyEvictionReason = 'revoked'): void {
    try {
      const gateway = this.moduleRef.get(EventsGateway, { strict: false });
      if (gateway) {
        gateway.evictApiKey(keyId, reason);
      }
    } catch (error) {
      // Eviction is best-effort: the key's DB state is already authoritative (validateApiKey
      // rejects it), so a failure here must never roll back the revoke/delete.
      this.logger.warn(`Failed to evict WebSocket sockets for key ${keyId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async validateApiKey(rawKey: string, clientIp?: string, sessionId?: string): Promise<ApiKey> {
    // Trim before hashing so every surface agrees on what the credential is. HTTP already strips
    // surrounding whitespace from header values, so a pasted key with a stray space/newline
    // authenticates over REST but fails on the WebSocket handshake (the CONNECT payload carries the
    // literal string) — the dashboard then runs commands fine while never receiving events, and the
    // session looks permanently disconnected. Whitespace is never part of a key.
    const token = rawKey?.trim();
    let apiKey: ApiKey | null;
    const isDashboardSession = Boolean(token?.startsWith(DASHBOARD_SESSION_PREFIX));
    if (isDashboardSession) {
      if (!this.dashboardSessions) throw new UnauthorizedException('Dashboard sessions unavailable');
      const id = await this.dashboardSessions.resolve(token);
      apiKey = await this.apiKeyRepository.findOne({ where: { id } });
    } else {
      const keyHash = this.hashKey(token);
      apiKey = await this.apiKeyRepository.findOne({ where: { keyHash } });
    }

    if (!apiKey) {
      throw new UnauthorizedException('Invalid API key');
    }

    if (!apiKey.isActive) {
      throw new UnauthorizedException('API key is revoked');
    }

    if (apiKey.expiresAt && apiKey.expiresAt < new Date()) {
      throw new UnauthorizedException('API key has expired');
    }

    if (apiKey.keyPrefix === PROGRAM_DASHBOARD_KEY_PREFIX) {
      const programScope = dashboardSessionScope('DASHBOARD_PRIMARY_ALLOWED_SESSIONS');
      if (!isDashboardSession || programScope?.length !== 1) {
        throw new UnauthorizedException('Program dashboard session is not configured');
      }
      apiKey.allowedSessions = programScope;
      apiKey.role = ApiKeyRole.OPERATOR;
    }

    // Check IP whitelist (fail closed: if a whitelist is configured but the client
    // IP could not be determined, reject rather than silently skipping the check)
    if (apiKey.allowedIps && apiKey.allowedIps.length > 0) {
      if (!clientIp) {
        throw new UnauthorizedException('Client IP could not be determined');
      }
      if (!this.isIpAllowed(clientIp, apiKey.allowedIps)) {
        this.logger.warn(`IP not allowed: ${clientIp}`, {
          keyId: apiKey.id,
          action: 'ip_rejected',
        });
        throw new UnauthorizedException('IP address not allowed');
      }
    }

    // Check session restriction
    if (apiKey.allowedSessions && apiKey.allowedSessions.length > 0 && sessionId) {
      if (!apiKey.allowedSessions.includes(sessionId)) {
        throw new UnauthorizedException('API key not authorized for this session');
      }
    }

    // Advisory stats only; the tracker coalesces the write and never throws.
    await this.usageTracker.record(apiKey);

    // Request-only marker: scoped dashboard identities may create sessions which are then appended
    // to their own allowlist. Raw scoped API keys remain fenced from global creation routes.
    apiKey.dashboardSession = isDashboardSession;

    return apiKey;
  }

  async appendAllowedSession(apiKeyId: string, sessionId: string): Promise<void> {
    const apiKey = await this.findOne(apiKeyId);
    const allowedSessions = [...new Set([...(apiKey.allowedSessions ?? []), sessionId])];
    await this.apiKeyRepository.update(apiKeyId, { allowedSessions });
  }

  private hashKey(rawKey: string): string {
    return hashApiKey(rawKey, process.env.API_KEY_PEPPER);
  }

  private isIpAllowed(clientIp: string, allowedIps: string[]): boolean {
    // Delegate to the shared, hardened matcher (also used by the throttler and the API-key guard's IP
    // resolution): it handles both an exact IP entry and CIDR notation, and — unlike the previous local
    // parser — rejects a malformed octet instead of coercing it into range.
    return allowedIps.some(entry => ipMatches(clientIp, entry));
  }

  hasPermission(apiKey: ApiKey, requiredRole: ApiKeyRole): boolean {
    const roleHierarchy: Record<ApiKeyRole, number> = {
      [ApiKeyRole.VIEWER]: 1,
      [ApiKeyRole.OPERATOR]: 2,
      [ApiKeyRole.ADMIN]: 3,
    };

    return roleHierarchy[apiKey.role] >= roleHierarchy[requiredRole];
  }
}
