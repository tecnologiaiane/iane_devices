import { DownloadMenu, type ExportColumn } from '../components/DownloadMenu';
import { ComputerDetail } from '../components/ComputerDetail';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Loader2, Monitor, RefreshCw, Search } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { Button } from '../components/button';
import { FilterDropdown, FilterField, FilterTrigger } from '../components/FilterDropdown';
import { DataTable } from '../components/DataTable';

interface Computer {
  id: string;
  name?: string;
  user?: string;
  os?: string;
  ip?: string;
}

const exportColumns: ExportColumn<Computer>[] = [
  {header: 'Computador', value: computer => computer.name || ''},
  {header: 'Usuário', value: computer => computer.user || ''},
  {header: 'Sistema operacional', value: computer => computer.os || ''},
  {header: 'IP', value: computer => computer.ip || ''},
];

const PAGE_SIZE = 20;
const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR').trim();

export function ComputersView() {
  const [selected, setSelected] = useState<Computer | null>(null);
  const [rows, setRows] = useState<Computer[]>([]);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [nameFilter, setNameFilter] = useState('');
  const [osFilter, setOsFilter] = useState('todos');
  const [ipFilter, setIpFilter] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterPosition, setFilterPosition] = useState<{top: number; left: number} | null>(null);
  const filterButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!filtersOpen || !filterButton.current) { setFilterPosition(null); return; }
    const rect = filterButton.current.getBoundingClientRect();
    setFilterPosition({top: rect.bottom + 4, left: Math.max(0, Math.min(rect.right - 320, window.innerWidth - 320))});
    const closeOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (!filterButton.current?.contains(target) && !target.closest('[data-slot="filter-dropdown"]')) setFiltersOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setFiltersOpen(false); };
    const closeOnResize = () => setFiltersOpen(false);
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('resize', closeOnResize);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [filtersOpen]);
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setBusy(true);
    setError('');
    try {
      // Os filtros abrangem todas as páginas do inventário, inclusive as ainda não exibidas.
      const inventory: Computer[] = [];
      const seen = new Set<string>();
      let offset = 0;
      while (true) {
        const {data} = await apiClient.instance.get<Computer[]>('/api/ocs/computers', {params: {start: offset}});
        if (currentRequest !== requestId.current) return;
        if (!Array.isArray(data)) throw new Error();
        for (const computer of data) {
          if (!computer || typeof computer.id !== 'string' || seen.has(computer.id)) throw new Error();
          seen.add(computer.id);
          inventory.push(computer);
        }
        if (data.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }
      setRows(inventory);
      setPage(1);
      setLoaded(true);
    } catch (error: any) {
      if (currentRequest !== requestId.current) return;
      setError(error.response?.data?.message || 'Não foi possível consultar o inventário OCS.');
    } finally {
      if (currentRequest === requestId.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { requestId.current++; };
  }, [load]);

  const searchTerm = normalize(search);
  const nameTerm = normalize(nameFilter);
  const ipTerm = normalize(ipFilter);
  const filteredRows = rows.filter(computer => {
    const matchesSearch = [computer.name, computer.os, computer.ip].some(value => normalize(value || '').includes(searchTerm));
    return matchesSearch
      && normalize(computer.name || '').includes(nameTerm)
      && (osFilter === 'todos' || computer.os === osFilter)
      && normalize(computer.ip || '').includes(ipTerm);
  });
  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const start = (currentPage - 1) * PAGE_SIZE;
  const pageRows = filteredRows.slice(start, start + PAGE_SIZE);
  const osOptions = [...new Set(rows.map(computer => computer.os).filter((os): os is string => Boolean(os)))]
    .sort((a, b) => a.localeCompare(b, 'pt-BR')).map(os => ({label: os, value: os}));
  const activeCount = [Boolean(nameFilter.trim()), osFilter !== 'todos', Boolean(ipFilter.trim())].filter(Boolean).length;

  return <div className="space-y-5" aria-busy={busy}>
    <div className="radius-lg border border-border-subtle bg-surface-card shadow-sm p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-text-muted absolute left-3 top-2.5" aria-hidden="true" />
          <input type="search" aria-label="Buscar computadores" placeholder="Buscar por nome, sistema operacional ou IP..."
            className="w-full h-9 pl-9 pr-3 text-xs field" value={search}
            onChange={event => {setSearch(event.target.value); setPage(1);}} />
        </div>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => load()}>
          <RefreshCw className={busy ? 'animate-spin' : ''} aria-hidden="true" />
          {busy ? 'Carregando…' : error ? 'Tentar novamente' : 'Atualizar'}
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 w-full pt-2 border-t border-border-subtle text-xs">
        <p role="status" className="text-[11px] text-text-muted">
          {busy ? 'Carregando computadores do OCS…' : loaded
            ? `Exibindo ${Math.min(start + PAGE_SIZE, filteredRows.length)} de ${filteredRows.length} computadores`
            : 'Inventário OCS indisponível'}
        </p>
        <div className="flex items-center gap-3">
          <DownloadMenu fileName="computadores" data={filteredRows} exportColumns={exportColumns}
            pdfTitle="Computadores — Inventário OCS" disabled={busy || !loaded || filteredRows.length === 0} />
          <FilterTrigger ref={filterButton} isOpen={filtersOpen} activeCount={activeCount}
            onToggle={() => setFiltersOpen(open => !open)} />
        </div>
        <FilterDropdown isOpen={filtersOpen} position={filterPosition} activeCount={activeCount}
          onClose={() => setFiltersOpen(false)}
          onClear={() => {setNameFilter(''); setOsFilter('todos'); setIpFilter(''); setPage(1);}}>
          <label className="block space-y-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">Nome do computador</span>
            <input className="w-full h-9 text-xs field px-2.5 py-1.5" value={nameFilter}
              onChange={event => {setNameFilter(event.target.value); setPage(1);}} placeholder="Parte do nome" />
          </label>
          <FilterField label="Sistema operacional" value={osFilter} options={osOptions}
            onChange={value => {setOsFilter(value); setPage(1);}} />
          <label className="block space-y-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">Endereço IP</span>
            <input className="w-full h-9 text-xs field px-2.5 py-1.5" value={ipFilter}
              onChange={event => {setIpFilter(event.target.value); setPage(1);}} placeholder="IP completo ou parcial" />
          </label>
        </FilterDropdown>
      </div>
    </div>

    {error && <div role="alert" className="radius-lg border border-status-danger-border bg-status-danger-bg p-3 text-xs text-status-danger-fg flex items-center gap-2">
      <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span>{error}</span>
    </div>}

    <DataTable onRowClick={setSelected} columns={[
      {key: 'name', header: 'Computador', render: row => <button type="button"
        className="text-left font-semibold text-brand-blue-action hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-blue-action"
        aria-label={`Ver detalhes de ${row.name || row.id}`}
        onClick={event => {event.stopPropagation(); setSelected(row);}}>{row.name || '—'}</button>},
      {key: 'user', header: 'Usuário', render: row => row.user || '—'},
      {key: 'os', header: 'Sistema operacional', render: row => row.os || '—'},
      {key: 'ip', header: 'IP', render: row => row.ip || '—'},
    ]} rows={pageRows} rowKey={row => row.id} caption="Computadores do OCS"
      empty={<div className="p-10 text-center text-text-muted">
        {busy ? <Loader2 className="w-10 h-10 mx-auto mb-2 animate-spin" aria-hidden="true" />
          : <Monitor className="w-10 h-10 text-border-strong mx-auto mb-2" aria-hidden="true" />}
        <p className="font-semibold text-text-primary">
          {busy ? 'Carregando computadores' : error ? 'Não foi possível carregar os computadores' : 'Nenhum computador encontrado'}
        </p>
        <p className="text-[11px] text-text-muted mt-1">
          {busy ? 'Consultando o inventário OCS.' : error ? 'Confira a integração OCS em Configurações e tente novamente.' : search || activeCount ? 'Ajuste a busca ou limpe os filtros para visualizar outros registros.' : 'O OCS retornou o inventário sem equipamentos.'}
        </p>
      </div>} />

    {loaded && totalPages > 1 && <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="text-[11px] text-text-muted">Página {currentPage} de {totalPages}</span>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="sm" disabled={busy || currentPage === 1} onClick={() => setPage(currentPage - 1)} aria-label="Página anterior">
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || currentPage === totalPages} onClick={() => setPage(currentPage + 1)} aria-label="Próxima página">
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </div>}
    {selected && <ComputerDetail key={selected.id} id={selected.id} name={selected.name || selected.id} onClose={() => setSelected(null)} />}
  </div>;
}
