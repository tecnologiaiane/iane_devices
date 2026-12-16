import { ComputerDetail } from '../components/ComputerDetail';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Loader2, Monitor, RefreshCw } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { Button } from '../components/button';
import { DataTable } from '../components/DataTable';

interface Computer {
  id: string;
  name?: string;
  os?: string;
  ip?: string;
}

const PAGE_SIZE = 20;

export function ComputersView() {
  const [selected, setSelected] = useState<Computer | null>(null);
  const [rows, setRows] = useState<Computer[]>([]);
  const [start, setStart] = useState(0);
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);

  const load = useCallback(async (offset: number) => {
    const currentRequest = ++requestId.current;
    setBusy(true);
    setError('');
    try {
      const {data} = await apiClient.instance.get('/api/ocs/computers', {params: {start: offset}});
      if (!Array.isArray(data)) throw new Error();
      if (currentRequest !== requestId.current) return;
      setRows(data);
      setStart(offset);
      setLoaded(true);
    } catch (error: any) {
      if (currentRequest !== requestId.current) return;
      setError(error.response?.data?.message || 'Não foi possível consultar o inventário OCS.');
    } finally {
      if (currentRequest === requestId.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(0);
    return () => { requestId.current++; };
  }, [load]);

  return <div className="space-y-5" aria-busy={busy}>
    <div className="radius-lg border border-border-subtle bg-surface-card shadow-sm p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-[11px] text-text-muted">
          {busy ? 'Carregando computadores do OCS…' : loaded
            ? rows.length ? `Exibindo ${start + 1} a ${start + rows.length} · Inventário OCS` : 'Nenhum computador nesta página.'
            : 'Inventário OCS indisponível'}
        </p>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => load(start)}>
          <RefreshCw className={busy ? 'animate-spin' : ''} aria-hidden="true" />
          {busy ? 'Carregando…' : error ? 'Tentar novamente' : 'Atualizar'}
        </Button>
      </div>
    </div>

    {error && <div role="alert" className="radius-lg border border-status-danger-border bg-status-danger-bg p-3 text-xs text-status-danger-fg flex items-center gap-2">
      <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span>{error}</span>
    </div>}

    <DataTable onRowClick={setSelected} columns={[
      {key: 'id', header: 'ID OCS', render: row => row.id},
      {key: 'name', header: 'Computador', render: row => <button type="button"
        className="text-left font-semibold text-brand-blue-action hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-blue-action"
        aria-label={`Ver detalhes de ${row.name || row.id}`}
        onClick={event => {event.stopPropagation(); setSelected(row);}}>{row.name || '—'}</button>},
      {key: 'os', header: 'Sistema operacional', render: row => row.os || '—'},
      {key: 'ip', header: 'IP', render: row => row.ip || '—'},
    ]} rows={rows} rowKey={row => row.id} caption="Computadores do OCS"
      empty={<div className="p-10 text-center text-text-muted">
        {busy ? <Loader2 className="w-10 h-10 mx-auto mb-2 animate-spin" aria-hidden="true" />
          : <Monitor className="w-10 h-10 text-border-strong mx-auto mb-2" aria-hidden="true" />}
        <p className="font-semibold text-text-primary">
          {busy ? 'Carregando computadores' : error ? 'Não foi possível carregar os computadores' : 'Nenhum computador encontrado'}
        </p>
        <p className="text-[11px] text-text-muted mt-1">
          {busy ? 'Consultando o inventário OCS.' : error ? 'Confira a integração OCS em Configurações e tente novamente.' : 'O OCS retornou esta página sem equipamentos.'}
        </p>
      </div>} />

    {loaded && (start > 0 || rows.length === PAGE_SIZE) && <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="text-[11px] text-text-muted">Página {start / PAGE_SIZE + 1}</span>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="sm" disabled={busy || start === 0} onClick={() => load(start - PAGE_SIZE)} aria-label="Página anterior">
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || rows.length < PAGE_SIZE} onClick={() => load(start + PAGE_SIZE)} aria-label="Próxima página">
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </div>}
    {selected && <ComputerDetail key={selected.id} id={selected.id} name={selected.name || selected.id} onClose={() => setSelected(null)} />}
  </div>;
}
