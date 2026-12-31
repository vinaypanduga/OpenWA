// Role types for RBAC
export type UserRole = 'admin' | 'operator' | 'viewer' | 'program';

export const programPages = new Set(['dashboard', 'chats', 'customGroups', 'scheduledMessages', 'messageTester']);

export interface RoleContextType {
  role: UserRole | null;
  setRole: (role: UserRole | null) => void;
  isAdmin: boolean;
  isOperator: boolean;
  isViewer: boolean;
  canWrite: boolean;
}
