/** Gestores e administradores consultam a lista global; operadores veem apenas os próprios registros. */
export function canViewAllRequests(role?: string | null): boolean {
  return role === 'admin' || role === 'gestor';
}

/** A abertura nunca é liberada implicitamente pelo perfil ou pela permissão all. */
export function canCreateRequests(permissions?: string[] | null): boolean {
  return Array.isArray(permissions) && permissions.includes("solicitacoes_criar");
}
export function canReadRequests(role?: string | null, permissions?: string[] | null): boolean {
  return role === "admin" || !!permissions?.some(p => p === "all" || p === "solicitacoes");
}
