import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Copy, Monitor, Pencil } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { normalizeRustDeskId } from '../config/ocsTelemetry';
import type { ComputerRemoteAccess, OcsTelemetry } from '../types/ocs';
import { formatDateTime } from '../utils/formatters';
import { Button } from './button';
import { useToast } from './ToastProvider';

export function ComputerOperationalInfo({computerId, telemetry, loading, canRemote}: {
  computerId: string; telemetry?: OcsTelemetry; loading: boolean; canRemote: boolean;
}) {
  const [saved, setSaved] = useState<ComputerRemoteAccess | null>(null);
  const [fetching, setFetching] = useState(canRemote);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const submitting = useRef(false);
  const toast = useToast();
  const endpoint = `/api/computers/${encodeURIComponent(computerId)}/rustdesk`;
  const manualId = normalizeRustDeskId(saved?.rustdeskId);
  const id = !fetching && !error ? manualId || normalizeRustDeskId(telemetry?.rustdeskId) : null;

  useEffect(() => {
    if (!canRemote) return;
    let active = true;
    setFetching(true);
    setError('');
    apiClient.instance.get<ComputerRemoteAccess>(endpoint).then(({data}) => {
      if (typeof data.rustdeskId !== 'string') throw new Error();
      if (active) setSaved(data);
    }).catch(error => {
      if (active) setError(error.response?.data?.message || 'Não foi possível consultar o vínculo RustDesk.');
    }).finally(() => { if (active) setFetching(false); });
    return () => { active = false; };
  }, [canRemote, endpoint, attempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    setSaveError('');
    if (input.trim() && !normalizeRustDeskId(input)) {
      setSaveError('Informe apenas o ID RustDesk, sem endereço ou senha.');
      return;
    }
    submitting.current = true;
    setSaving(true);
    try {
      const {data} = await apiClient.instance.put<ComputerRemoteAccess>(endpoint, {rustdeskId: input}, {timeout: 20000});
      setSaved(data);
      setEditing(false);
      toast.success('Vínculo RustDesk salvo.');
    } catch (error: any) {
      setSaveError(error.response?.data?.message || 'Não foi possível salvar o vínculo RustDesk.');
    } finally { submitting.current = false; setSaving(false); }
  }

  async function copy() {
    if (!id) return;
    try {
      if (window.isSecureContext && navigator.clipboard) await navigator.clipboard.writeText(id);
      else {
        const previousFocus = document.activeElement;
        const field = document.createElement('textarea');
        field.value = id;
        field.setAttribute('aria-hidden', 'true');
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.appendChild(field);
        try { field.select(); if (!document.execCommand('copy')) throw new Error(); }
        finally { field.remove(); if (previousFocus instanceof HTMLElement) previousFocus.focus(); }
      }
      toast.success('ID RustDesk copiado.');
    } catch { toast.error('Não foi possível copiar. Selecione o ID e copie manualmente.'); }
  }

  return <div className={`grid grid-cols-1 ${canRemote ? 'lg:grid-cols-2' : ''} gap-4 p-5 sm:p-6 border-b border-border-subtle`}>
    <section className="radius-lg border border-border-subtle bg-surface-card p-4 space-y-2">
      <h3 className="text-xs font-semibold text-text-primary">Última inicialização</h3>
      <p className="text-sm font-semibold text-text-primary">{loading ? 'Carregando…' : telemetry?.lastBootAt ? formatDateTime(telemetry.lastBootAt) : 'Não informado pelo OCS'}</p>
      <p className="text-[11px] text-text-muted">{telemetry?.collectedAt ? `Informado na coleta de ${formatDateTime(telemetry.collectedAt)}.` : 'Aguardando coleta pelo OCS.'}</p>
    </section>
    {canRemote && <section className="radius-lg border border-border-subtle bg-surface-card p-4 space-y-3">
      <h3 className="text-xs font-semibold text-text-primary">Acesso remoto · RustDesk</h3>
      {fetching ? <p role="status" className="text-xs text-text-muted">Carregando vínculo RustDesk…</p> : error ? <div className="space-y-2">
        <p role="alert" className="text-xs text-status-danger-fg">{error}</p>
        <Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>Tentar novamente</Button>
      </div> : <>
        <p className="text-xs text-text-primary font-code break-all">{id ? `ID: ${id}` : 'ID não informado'}</p>
        <p className="text-[11px] text-text-muted">{id ? manualId ? 'Vinculado no IANE.' : 'Coletado pelo OCS.' : 'Vincule o ID ou aguarde a coleta pelo OCS.'} Abre o cliente RustDesk instalado neste computador.</p>
        <div className="flex flex-wrap gap-2">
          {id ? <Button asChild size="sm"><a href={`rustdesk://connect/${encodeURIComponent(id)}`}><Monitor aria-hidden="true" />Abrir RustDesk</a></Button>
            : <Button size="sm" disabled><Monitor aria-hidden="true" />Abrir RustDesk</Button>}
          <Button variant="secondary" size="sm" disabled={!id} onClick={copy}><Copy aria-hidden="true" />Copiar ID</Button>
          {!editing && <Button variant="ghost" size="sm" onClick={() => {setInput(saved?.rustdeskId || ''); setSaveError(''); setEditing(true);}}><Pencil aria-hidden="true" />{id ? 'Alterar vínculo' : 'Vincular ID'}</Button>}
        </div>
        {editing && <form onSubmit={save} className="space-y-3 border-t border-border-subtle pt-3">
          <label className="block space-y-1.5 text-xs font-medium text-text-muted">ID RustDesk
            <input className="w-full h-9 field text-xs px-3 py-2" maxLength={80} value={input} disabled={saving}
              onChange={event => setInput(event.target.value)} placeholder="Ex.: 123 456 789" />
          </label>
          <p className="text-[11px] text-text-muted">Deixe vazio para usar o ID coletado pelo OCS.</p>
          {saveError && <p role="alert" className="text-xs text-status-danger-fg">{saveError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={saving} onClick={() => setEditing(false)}>Cancelar</Button>
            <Button type="submit" size="sm" disabled={saving}>{saving ? 'Salvando…' : 'Salvar ID'}</Button>
          </div>
        </form>}
      </>}
    </section>}
  </div>;
}
