import { canCreateRequests, canReadRequests } from './requestAccess';

export const SHARED_READ_PERMISSIONS = [
  'dashboard', 'dispositivos', 'linhas', 'colaboradores',
  'movimentacoes', 'termos', 'relatorios', 'configuracoes',
] as const;

export type NavTab = typeof SHARED_READ_PERMISSIONS[number] | 'computadores' | 'solicitacoes';

type ModuleUser = { role: string; permissions?: string[] | null };

export function canReadSharedData(user?: ModuleUser | null): boolean {
  return !!user && (user.role === 'admin' || !!user.permissions?.some(
    (permission) => permission === 'all' || SHARED_READ_PERMISSIONS.some((module) => module === permission),
  ));
}

export function canAccessModule(user: ModuleUser | null | undefined, tab: NavTab): boolean {
  if (!user) return false;
  if (tab === 'solicitacoes') {
    return canReadRequests(user.role, user.permissions) || canCreateRequests(user.permissions);
  }
  const permission = tab === 'computadores' ? 'dispositivos' : tab;
  return user.role === 'admin' || !!user.permissions?.some((item) => item === 'all' || item === permission);
}
