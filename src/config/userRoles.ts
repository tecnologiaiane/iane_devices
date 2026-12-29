export const USER_ROLE_LABELS = {
  admin: 'Administrador',
  gestor: 'Gestor de Telefonia',
  operador: 'Operador de TI/RH',
  visualizador: 'Visualizador',
} as const;

export type UserRole = keyof typeof USER_ROLE_LABELS;

export const USER_ROLES = Object.keys(USER_ROLE_LABELS) as UserRole[];

export function parseUserRole(value: unknown): UserRole | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return USER_ROLES.find((role) => role === normalized);
}

export function isPrivilegedUserRole(role?: string | null): boolean {
  return role === 'admin' || role === 'gestor';
}
