import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { Button } from '../components/button';
import { DataTable } from '../components/DataTable';

interface Computer { id: string; name?: string; os?: string; ip?: string }

export function ComputersView() {
  const [rows, setRows] = useState<Computer[]>([]);
  const [start, setStart] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  async function load(offset: number) {
    setBusy(true);
    setError('');
    try {
      const {data} = await apiClient.instance.get('/api/ocs/computers', {params: {start: offset}});
      if (!Array.isArray(data)) throw new Error();
      setRows(data);
      setStart(offset);
      setLoaded(true);
    } catch (error: any) {
      setError(error.response?.data?.message || 'Não foi possível consultar o inventário OCS.');
    } finally { setBusy(false); }
  }
  return <div className="space-y-5">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy} onClick={() => load(start)}>
        <RefreshCw className={busy ? 'animate-spin' : ''} />{busy ? 'Consultando…' : 'Consultar OCS'}
      </Button>
      {start > 0 && <Button variant="secondary" size="sm" disabled={busy} onClick={() => load(start - 20)}>Anterior</Button>}
      {rows.length === 20 && <Button variant="secondary" size="sm" disabled={busy} onClick={() => load(start + 20)}>Próxima</Button>}
    </div>
    {error && <p role="alert" className="text-xs text-status-danger-fg">{error}</p>}
    <DataTable columns={[
      {key: 'id', header: 'ID OCS', render: row => row.id},
      {key: 'name', header: 'Computador', render: row => row.name || '—'},
      {key: 'os', header: 'Sistema operacional', render: row => row.os || '—'},
      {key: 'ip', header: 'IP', render: row => row.ip || '—'},
    ]} rows={rows} rowKey={row => row.id} caption="Computadores do OCS"
      empty={<p className="p-4 text-xs text-text-muted">{loaded ? 'Nenhum computador nesta página.' : 'Consulte o OCS para carregar os computadores.'}</p>} />
  </div>;
}
