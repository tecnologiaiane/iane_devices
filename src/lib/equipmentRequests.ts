// Exclusivo do backend. As URLs e a credencial são lidas em runtime.
import type { RequestStatus } from '../types';

const statuses: readonly RequestStatus[] = [
  'Pendente de aprovação', 'Aprovada', 'Em andamento', 'Aguardando',
  'Aguardando finalização', 'Concluída', 'Recusada', 'Cancelada',
];
const publicIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export type TicketProgress = {
  ticketId: number;
  publicId: string;
  status: RequestStatus;
  updatedAt: string;
  checklist: { total: number; completed: number };
  rejectionReason: string | null;
};

export type TicketOpening = { requesterEmail: string; type: string; description: string };

export class TicketSyncError extends Error {
  constructor(message: string, readonly retryAfterSeconds = 0) {
    super(message);
  }
}

function ticketBase(value: string | undefined): URL {
  let url: URL;
  try {
    url = new URL(value || '');
  } catch {
    throw new TicketSyncError('Endereço do sistema de chamados inválido ou ausente.');
  }
  if (url.username || url.password || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && process.env.REQUESTS_ALLOW_HTTP === 'true'))) {
    throw new TicketSyncError('Configure um endereço HTTPS para a integração.');
  }
  return url;
}

export function ticketPortalLink(publicId: unknown): string | undefined {
  if (typeof publicId !== 'string' || !publicIdPattern.test(publicId)) return;
  try {
    return new URL('/chamados/' + publicId, ticketBase(process.env.REQUESTS_TICKET_PUBLIC_URL || process.env.REQUESTS_TICKET_URL)).href;
  } catch {
    return;
  }
}

export function parseTicketProgress(value: unknown, externalId: string): TicketProgress {
  if (!value || typeof value !== 'object') throw new TicketSyncError('Resposta de integração inválida.');
  const row = value as Record<string, unknown>;
  const { ticketId, publicId, updatedAt, checklistTotal, checklistCompleted, rejectionReason } = row;
  const status = statuses.find((item) => item === row.status);
  if (row.externalId !== externalId ||
    typeof ticketId !== 'number' || !Number.isSafeInteger(ticketId) || ticketId < 1 ||
    typeof publicId !== 'string' || !publicIdPattern.test(publicId) || !status ||
    typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) ||
    typeof checklistTotal !== 'number' || !Number.isSafeInteger(checklistTotal) || checklistTotal < 0 ||
    typeof checklistCompleted !== 'number' || !Number.isSafeInteger(checklistCompleted) ||
    checklistCompleted < 0 || checklistCompleted > checklistTotal ||
    (rejectionReason !== null && typeof rejectionReason !== 'string')) {
    throw new TicketSyncError('Resposta de integração inválida.');
  }
  return { ticketId, publicId, status, updatedAt, checklist: { total: checklistTotal, completed: checklistCompleted }, rejectionReason };
}

export async function requestTicketProgress(externalId: string, opening?: TicketOpening): Promise<TicketProgress> {
  const secret = process.env.REQUESTS_TICKET_TOKEN;
  if (!secret) throw new TicketSyncError('Integração com chamados sem credencial configurada.');
  const url = new URL('/api/v1/integracoes/solicitacoes', ticketBase(process.env.REQUESTS_TICKET_URL));
  if (!opening) url.searchParams.set('externalId', externalId);
  let response: Response;
  try {
    response = await fetch(url, {
      method: opening ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + secret, ...(opening && { 'Content-Type': 'application/json' }) },
      body: opening ? JSON.stringify({ externalId, ...opening }) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new TicketSyncError('Não foi possível conectar ao sistema de chamados.');
  }
  if (!response.ok) {
    const retryAfter = response.status === 429 ? Number(response.headers.get('Retry-After')) || 60 : 0;
    let message = 'Falha de comunicação com o sistema de chamados (HTTP ' + response.status + ').';
    if (response.status === 403) {
      message = 'Confira se o e-mail da Gestão corresponde a uma única conta ativa vinculada ao departamento da integração em Chamados e se o departamento permite abertura por solicitantes.';
    } else if (response.status === 503 && opening?.type === 'Entrega') {
      const body = await response.json().catch(() => null);
      if (body?.error?.code === 'delivery_not_configured') message = 'Entrega não configurada na integração. Confira a subcategoria de Entrega no Chamados.';
    }
    throw new TicketSyncError(message, retryAfter);
  }
  const data: unknown = await response.json().catch(() => null);
  return parseTicketProgress(data, externalId);
}
