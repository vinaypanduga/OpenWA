import { ApiKey, ApiKeyRole } from './entities/api-key.entity';

export const PROGRAM_DASHBOARD_KEY_PREFIX = 'dash_login_3';
export const dashboardRoles = [...Object.values(ApiKeyRole), 'program'] as const;
export type DashboardRole = (typeof dashboardRoles)[number];

export function dashboardRole(key: Pick<ApiKey, 'keyPrefix' | 'role'>): DashboardRole {
  return key.keyPrefix === PROGRAM_DASHBOARD_KEY_PREFIX ? 'program' : key.role;
}

const dashboardRoutes = new Set([
  'POST /api/auth/validate',
  'GET /api/health',
  'GET /api/infra/engines/current',
  'GET /api/search',
  'GET /api/sessions',
  'GET /api/sessions/stats/overview',
  'GET /api/stats/overview',
  'GET /api/stats/messages',
  'POST /api/stats/messages',
  'GET /api/stats/messages/export',
  'POST /api/stats/messages/export',
]);

const sessionPrefix = '/api/sessions/:sessionId';
const sessionRoutes = new Set([
  'GET',
  'GET /groups',
  'GET /chats',
  'POST /chats/read',
  'GET /contacts',
  'GET /contacts/check/:number',
  'GET /contacts/profile-pictures',
  'GET /contacts/:contactId/profile-picture',
  'GET /contacts/:contactId/phone',
  'GET /channels',
  'GET /channels/:channelId/messages',
  'GET /status',
  'GET /status/:statusId/media',
  'POST /status/send-text',
  'POST /status/send-image',
  'GET /messages',
  'GET /messages/:chatId/history',
  'GET /messages/:chatId/:messageId/media',
  'GET /messages/:chatId/:messageId/reactions',
  'GET /messages/batch/:batchId',
  'POST /messages/batch/:batchId/cancel',
  'POST /messages/send-bulk',
  'POST /messages/send-text',
  'POST /messages/send-image',
  'POST /messages/send-video',
  'POST /messages/send-audio',
  'POST /messages/send-document',
  'POST /messages/send-sticker',
  'POST /messages/send-location',
  'POST /messages/send-contact',
  'POST /messages/send-poll',
  'POST /messages/react',
  'POST /messages/reply',
  'POST /messages/forward',
  'POST /messages/delete',
  'GET /custom-groups',
  'POST /custom-groups',
  'POST /custom-groups/supabase-source/query',
  'GET /custom-groups/:id',
  'PUT /custom-groups/:id',
  'DELETE /custom-groups/:id',
  'GET /scheduled-messages',
  'POST /scheduled-messages',
  'POST /scheduled-messages/custom-dates',
  'GET /scheduled-messages/:id',
  'PATCH /scheduled-messages/:id',
  'DELETE /scheduled-messages/:id',
  'DELETE /scheduled-messages/:id/record',
]);

export function isProgramDashboardRoute(method: string, route: unknown): boolean {
  if (typeof route !== 'string') return false;
  if (dashboardRoutes.has(`${method} ${route}`)) return true;
  if (route === sessionPrefix) return sessionRoutes.has(method);
  return route.startsWith(`${sessionPrefix}/`) && sessionRoutes.has(`${method} ${route.slice(sessionPrefix.length)}`);
}
