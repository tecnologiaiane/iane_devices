import type { OcsTelemetry } from '../types/ocs';

export function normalizeRustDeskId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().replace(/\s/g, '');
  return /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(id) ? id : null;
}

// Mantém datas sem fuso como horário local do equipamento, sem inventar um offset.
export function ocsTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== `${year}-${month}-${day}T${hour}:${minute}:${second}`
    || Number.isNaN(Date.parse(text.replace(' ', 'T')))) return null;
  return text;
}

export function ocsTelemetry(computer: Record<string, any>, allowRemote: boolean): OcsTelemetry {
  const entries = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value : value ? [value] : [])
    .filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry));
  const registry = entries(computer.registry);
  const reg = (name: string) => registry.find(entry => entry.NAME === name)?.REGVALUE;
  const registryBoot = ocsTimestamp(reg('IANE.LastBootUpTime'));
  const uptimeBoots = entries(computer.uptime).map(entry => ocsTimestamp(entry.LOG_DATE)).filter((date): date is string => Boolean(date));
  uptimeBoots.sort((a, b) => Date.parse(b.replace(' ', 'T')) - Date.parse(a.replace(' ', 'T')));
  const hardwareBoot = ocsTimestamp(computer.hardware?.LASTBOOTUPTIME);
  const candidates = [registryBoot, uptimeBoots[0], hardwareBoot].filter((date): date is string => Boolean(date));
  candidates.sort((a, b) => Date.parse(b.replace(' ', 'T')) - Date.parse(a.replace(' ', 'T')));
  const lastBootAt = candidates[0] || null;
  const collectedAt = (registryBoot && lastBootAt === registryBoot ? ocsTimestamp(reg('IANE.CollectedAt')) : null)
    || ocsTimestamp(computer.hardware?.LASTDATE);
  const result: OcsTelemetry = {lastBootAt, collectedAt};
  if (allowRemote) {
    const rustdesk = entries(computer.rustdesk)[0];
    result.rustdeskId = normalizeRustDeskId(reg('IANE.RustDeskID'))
      || normalizeRustDeskId(rustdesk?.RUSTDESK_ID) || normalizeRustDeskId(rustdesk?.RUSTDESKID)
      || normalizeRustDeskId(computer.hardware?.RUSTDESKID);
  }
  return result;
}
