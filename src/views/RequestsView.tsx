import { ScreenLoading } from '../components/ScreenLoading';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { RequestRecord, RequestType, User } from '../types';
import { canCreateRequests, canReadRequests } from '../config/requestAccess';
import { apiClient } from '../services/apiClient';
import { dataService } from '../services/dataStorage';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { Button } from '../components/button';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { FilterDropdown, FilterField, FilterTrigger } from '../components/FilterDropdown';
import { formatDate, formatDateTime } from '../utils/formatters';
import { toDateInputValue } from '../utils/dates';
import { useToast } from '../components/ToastProvider';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Plus,
  Search,
  RefreshCw,
  Eye,
} from 'lucide-react';

type RequestFlow = 'devolucao' | 'transferencia' | 'troca';

const FLOW_OPTIONS: { flow: RequestFlow; label: RequestType }[] = [
  { flow: 'devolucao', label: 'Devolução' },
  { flow: 'transferencia', label: 'Transferência' },
  { flow: 'troca', label: 'Substituição' },
];

interface RequestsViewProps {
  currentUser: User;
}

const summaryStatuses = [
  ['Total de solicitações', null],
  ['Pendentes de aprovação', 'Pendente de aprovação'],
  ['Em andamento', 'Em andamento'],
  ['Concluídas', 'Concluída'],
  ['Recusadas', 'Recusada'],
] as const;

function requestCollaborator({ data }: RequestRecord): string {
  return data.collaboratorName || data.originCollaboratorName || data.employeeName || '';
}

function requestEquipment({ data }: RequestRecord): string {
  return [data.deviceTag || data.oldDeviceTag || data.imei, data.deviceName || data.oldDeviceName].filter(Boolean).join(' · ')
    || (Array.isArray(data.devices) ? data.devices.map((device) => [device.assetTag, device.model].filter(Boolean).join(' · ')).join(', ') : '')
    || data.lineNumber || '';
}

function storedDeviceModel(data: Record<string, any>, nameKey: string, idKey: string): string {
  const device = data?.[idKey] ? dataService.getDevices().find((item) => item.id === data[idKey]) : undefined;
  return device?.model || String(data?.[nameKey] || '');
}

function getRequestDetails(request: RequestRecord): string[] {
  const data = request.data || {};
  if (data.integration?.managed) {
    return [
      requestCollaborator(request), requestEquipment(request),
      data.destinationCollaboratorName && `Colaborador de destino: ${data.destinationCollaboratorName}`,
      data.reason && `Motivo: ${data.reason}`,
      data.notes && `Observações: ${data.notes}`,
    ].filter(Boolean);
  }
  if (request.type === 'Entrega') {
    return [
      data.employeeName,
      data.position,
      data.deliveryDate && `Data de entrega: ${formatDate(data.deliveryDate)}`,
      data.isNewLine === 'Sim' ? 'Linha nova' : data.lineNumber,
      data.lineCarrier && `Operadora: ${data.lineCarrier}`,
    ].filter(Boolean);
  }
  if (request.type === 'Devolução') {
    return [
      data.collaboratorName,
      data.devices?.map((item: any) => `${item.assetTag} ${item.model}`.trim()).join(', ') || 'Nenhum aparelho',
      data.lines?.map((item: any) => item.phoneNumber).join(', ') || 'Nenhuma linha',
      data.plannedReturnDate && `Devolução prevista: ${data.plannedReturnDate}`,
      data.reason,
    ].filter(Boolean);
  }
  if (request.type === 'Transferência') {
    return [
      `${data.originCollaboratorName || 'Origem'} → ${data.destinationCollaboratorName || 'Destino'}`,
      `${data.deviceTag || ''} ${storedDeviceModel(data, 'deviceName', 'deviceId')}`.trim(),
      data.reason,
    ].filter(Boolean);
  }
  if (request.type === 'Substituição') return [data.collaboratorName, `${data.oldDeviceTag || ''} ${data.oldDeviceName || ''}`.trim(), data.reason].filter(Boolean);
  return [
    data.collaboratorName,
    `${data.oldDeviceTag || ''} ${storedDeviceModel(data, 'oldDeviceName', 'oldDeviceId')} → ${data.newDeviceTag || ''} ${storedDeviceModel(data, 'newDeviceName', 'newDeviceId')}`.trim(),
    data.reason,
  ].filter(Boolean);
}

export const RequestsView: React.FC<RequestsViewProps> = ({ currentUser }) => {
  const toast = useToast();
  const readAllowed = canReadRequests(currentUser.role, currentUser.permissions);
  const createAllowed = canCreateRequests(currentUser.permissions);
  const [isLoading, setIsLoading] = useState(true);
  const [requests, setRequests] = useState<RequestRecord[]>(() => dataService.getRequests());
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('todos');
  const [statusFilter, setStatusFilter] = useState('todos');
  const [collaboratorFilter, setCollaboratorFilter] = useState('todos');
  const [equipmentFilter, setEquipmentFilter] = useState('todos');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [activeFlow, setActiveFlow] = useState<RequestFlow | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedRequest = requests.find((request) => request.id === selectedId);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshing = useRef(false);
  const revision = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const filterMenuRef = useRef<HTMLButtonElement>(null);

  const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false);
  const [filterPosition, setFilterPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const pageSizes = [10, 25, 50, 100];

  const refresh = useCallback(async (requestId?: string) => {
    if (refreshing.current) return;
    const before = revision.current;
    refreshing.current = true;
    setIsRefreshing(true);
    try {
      const records = await dataService.refreshRequests(requestId);
      if (revision.current === before) setRequests(records);
      setLoadError('');
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Não foi possível atualizar as solicitações.');
    } finally {
      refreshing.current = false;
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!readAllowed) return;
    void refresh();
    const interval = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(interval);
  }, [readAllowed, refresh]);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [menuOpen]);

  useEffect(() => {
    if (!isFilterMenuOpen || !filterMenuRef.current) {
      setFilterPosition(null);
      return;
    }
    const rect = filterMenuRef.current.getBoundingClientRect();
    const top = Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - 440));
    setFilterPosition({
      top,
      left: Math.max(0, Math.min(rect.left, window.innerWidth - 324)),
      maxHeight: window.innerHeight - top - 8,
    });
  }, [isFilterMenuOpen]);

  // Fecha o dropdown de filtros ao clicar fora ou pressionar Esc
  useEffect(() => {
    if (!isFilterMenuOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(event.target as Node)) {
        setIsFilterMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsFilterMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isFilterMenuOpen]);

  const visibleRequests = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('pt-BR');
    return requests
      .filter((request) => {
        if (typeFilter !== 'todos' && request.type !== typeFilter) return false;
        if (statusFilter !== 'todos' && request.status !== statusFilter) return false;
        if (collaboratorFilter !== 'todos' && requestCollaborator(request) !== collaboratorFilter) return false;
        if (equipmentFilter !== 'todos' && requestEquipment(request) !== equipmentFilter) return false;
        const requestDate = toDateInputValue(request.createdAt);
        if (startDate && requestDate < startDate) return false;
        if (endDate && requestDate > endDate) return false;
        if (!query) return true;
        return [request.id, request.data.integration?.ticketId, request.type, request.requesterName, ...getRequestDetails(request)]
          .some((value) => String(value || '').toLocaleLowerCase('pt-BR').includes(query));
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }, [requests, search, typeFilter, statusFilter, collaboratorFilter, equipmentFilter, startDate, endDate]);

  const totalPages = Math.ceil(visibleRequests.length / pageSize) || 1;
  const page = Math.min(currentPage, totalPages);
  const paginatedRequests = visibleRequests.slice((page - 1) * pageSize, page * pageSize);
  const activeFilters = [typeFilter !== 'todos', statusFilter !== 'todos', collaboratorFilter !== 'todos',
    equipmentFilter !== 'todos', Boolean(startDate), Boolean(endDate)].filter(Boolean).length;

  const filterOptions = useMemo(() => {
    const options = (values: string[]) => [...new Set(values.filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'pt-BR')).map((value) => ({ label: value, value }));
    return {
      collaborators: options(requests.map(requestCollaborator)),
      equipment: options(requests.map(requestEquipment)),
    };
  }, [requests]);

  const handleCreated = (request: RequestRecord) => {
    revision.current += 1;
    if (readAllowed) setRequests((previous) => [request, ...previous.filter((item) => item.id !== request.id)]);
    toast.success(request.status === 'Aguardando integração' ? 'Solicitação registrada; aguardando envio ao sistema de chamados.' : `Solicitação ${request.id} registrada com sucesso.`);
    setActiveFlow(null);
  };

  const columns: DataTableColumn<RequestRecord>[] = [
    {
      key: 'code',
      header: 'Código / Data',
      cellClassName: 'whitespace-nowrap',
      render: (request) => (
        <>
          <span title={request.id} className="font-code font-bold text-text-primary block max-w-36 truncate">{request.id}</span>
          <span className="text-[11px] font-code text-text-muted">{formatDateTime(request.createdAt)}</span>
        </>
      ),
    },
    {
      key: 'type',
      header: 'Tipo',
      render: (request) => <span className="font-medium text-text-primary block">{request.type}</span>,
    },
    {
      key: 'requester',
      header: 'Solicitante',
      render: (request) => <span className="font-medium text-text-primary block">{request.requesterName}</span>,
    },
    {
      key: 'equipment',
      header: 'Equipamento',
      render: (request) => requestEquipment(request) || '—',
    },
    {
      key: 'collaborator',
      header: 'Colaborador',
      render: (request) => requestCollaborator(request) || '—',
    },
    {
      key: 'ticket',
      header: 'Chamado',
      render: (request) => request.data.integration?.ticketId ? '#' + request.data.integration.ticketId : '—',
    },
    {
      key: 'status',
      header: 'Status',
      render: (request) => (
        <div className="space-y-1">
          <StatusBadge status={request.status} type="request" />
          {request.data.integration?.syncError && <div className="text-[11px] text-status-warning-fg">Sincronização pendente</div>}
        </div>
      ),
    },
    {
      key: 'progress',
      header: 'Checklist',
      render: (request) => request.data.integration?.checklist
        ? `${request.data.integration.checklist.completed}/${request.data.integration.checklist.total}` : '—',
    },
    {
      key: 'updatedAt',
      header: 'Última atualização',
      cellClassName: 'whitespace-nowrap',
      render: (request) => {
        const updatedAt = request.data.integration?.updatedAt || request.decidedAt;
        return updatedAt ? formatDateTime(updatedAt) : '—';
      },
    },
    {
      key: 'actions',
      header: 'Ação',
      headerClassName: 'text-right',
      cellClassName: 'text-right',
      render: (request) => (
        <button
          onClick={(event) => { event.stopPropagation(); setSelectedId(request.id); }}
          title="Ver solicitação"
          className="p-1.5 text-text-muted hover:text-brand-blue-action hover:bg-surface-subtle radius-base transition-colors"
        >
          <Eye className="w-3.5 h-3.5" />
        </button>
      ),
    },
  ];

  if (readAllowed && isLoading) return <ScreenLoading label="Carregando solicitações" />;

  return (
    <div className="space-y-5">
      {readAllowed && loadError && <p role="alert" className="rounded-lg border border-status-danger-border bg-status-danger-bg p-3 text-xs text-status-danger-fg">{loadError}</p>}

      {readAllowed && (
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {summaryStatuses.map(([label, status]) => (
            <div key={label} className="radius-lg border border-border-subtle bg-surface-card p-3">
              <dt className="text-xs text-text-muted">{label}</dt>
              <dd className="font-code text-lg font-semibold text-text-primary tabular-nums">
                {status ? requests.filter((request) => request.status === status).length : requests.length}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="radius-lg border border-border-subtle bg-surface-card shadow-sm p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {readAllowed && <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-text-muted absolute left-3 top-2.5" />
            <input
              type="search"
              value={search}
              onChange={(event) => { setSearch(event.target.value); setCurrentPage(1); }}
              aria-label="Buscar solicitações"
              placeholder="Buscar solicitações..."
              className="w-full h-9 pl-9 pr-3 text-xs field"
            />
          </div>}
          {readAllowed && (
            <Button variant="secondary" size="sm" disabled={isRefreshing} onClick={() => void refresh()}>
              <RefreshCw className="w-3.5 h-3.5" /> {isRefreshing ? 'Atualizando…' : 'Atualizar'}
            </Button>
          )}
          {createAllowed && <div className="relative shrink-0" ref={menuRef}>
            <Button variant="primary" size="sm" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)} className="flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5" /> Nova solicitação <ChevronDown className="w-3.5 h-3.5" />
            </Button>
            {menuOpen && (
              <div role="menu" className="absolute right-0 z-20 mt-1 w-56 overflow-hidden radius-lg border border-border-subtle bg-surface-card py-1 shadow-md">
                {FLOW_OPTIONS.map((option) => (
                  <button
                    key={option.flow}
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuOpen(false); setActiveFlow(option.flow); }}
                    className="block w-full px-3 py-2 text-xs text-text-primary hover:bg-surface-subtle transition-colors text-left"
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
          </div>}
        </div>

        {readAllowed && <div className="flex items-center justify-between w-full pt-2 border-t border-border-subtle text-xs">
          <div className="flex items-center gap-1 text-text-muted">
            <span className="text-[11px]">Exibindo</span>
            <span className="text-[11px] font-semibold text-text-primary tabular-nums">{Math.min(page * pageSize, visibleRequests.length)}</span>
            <span className="text-[11px]">de</span>
            <span className="text-[11px] font-semibold text-text-primary tabular-nums">{visibleRequests.length}</span>
            <span className="text-[11px]">solicitações</span>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3">
            <FilterTrigger
              ref={filterMenuRef}
              isOpen={isFilterMenuOpen}
              activeCount={activeFilters}
              onToggle={() => setIsFilterMenuOpen((open) => !open)}
            />
            <FilterDropdown
              isOpen={isFilterMenuOpen}
              position={filterPosition}
              activeCount={activeFilters}
              onClose={() => setIsFilterMenuOpen(false)}
              onClear={() => {
                setTypeFilter('todos');
                setStatusFilter('todos');
                setCollaboratorFilter('todos');
                setEquipmentFilter('todos');
                setCurrentPage(1);
                setStartDate('');
                setEndDate('');
              }}
            >
              <FilterField
                label="Tipo"
                value={typeFilter}
                onChange={(value) => { setTypeFilter(value); setCurrentPage(1); }}
                options={[
                  { label: 'Entrega', value: 'Entrega' },
                  { label: 'Devolução', value: 'Devolução' },
                  { label: 'Transferência', value: 'Transferência' },
                  { label: 'Troca de Aparelho (histórico)', value: 'Troca de Aparelho' },
                  { label: 'Substituição', value: 'Substituição' },
                ]}
              />
              <FilterField
                label="Status"
                value={statusFilter}
                onChange={(value) => { setStatusFilter(value); setCurrentPage(1); }}
                options={[
                  { label: 'Pendente de aprovação', value: 'Pendente de aprovação' },
                  { label: 'Aprovada', value: 'Aprovada' },
                  { label: 'Recusada', value: 'Recusada' },
                  ...['Aguardando integração','Em andamento','Aguardando','Aguardando finalização','Concluída','Cancelada'].map(value => ({label:value,value})),
                ]}
              />
              <FilterField
                label="Colaborador"
                value={collaboratorFilter}
                onChange={(value) => { setCollaboratorFilter(value); setCurrentPage(1); }}
                options={filterOptions.collaborators}
              />
              <FilterField
                label="Equipamento"
                value={equipmentFilter}
                onChange={(value) => { setEquipmentFilter(value); setCurrentPage(1); }}
                options={filterOptions.equipment}
              />
              <div className="space-y-1">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-text-muted">De</label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => { setStartDate(e.target.value); setCurrentPage(1); }}
                  className="w-full h-9 text-xs field px-2.5 py-1.5 font-code"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-text-muted">Até</label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => { setEndDate(e.target.value); setCurrentPage(1); }}
                  className="w-full h-9 text-xs field px-2.5 py-1.5 font-code"
                />
              </div>
            </FilterDropdown>
            <div className="flex items-center gap-2">
              <label className="text-[11px] text-text-muted">Por página:</label>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setCurrentPage(1);
                }}
                className="w-auto h-9 text-[11px] field px-2 py-1 font-medium"
              >
                {pageSizes.map((size) => (
                  <option key={size} value={size}>{size}</option>
                ))}
              </select>
            </div>
          </div>
        </div>}
      </div>

      {readAllowed && <DataTable
        caption="Lista de solicitações"
        columns={columns}
        rows={paginatedRequests}
        rowKey={(request) => request.id}
        onRowClick={(request) => setSelectedId(request.id)}
        empty={
          <div className="p-10 text-center text-text-muted">
            <ClipboardList className="w-10 h-10 text-border-strong mx-auto mb-2" />
            <p className="font-semibold text-text-primary">Nenhuma solicitação encontrada</p>
            <p className="text-[11px] text-text-muted mt-1">Nenhuma solicitação atende aos filtros atuais.</p>
          </div>
        }
      />}

      {readAllowed && totalPages > 1 && (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2 text-[11px] text-text-muted">
            <span>Página {page} de {totalPages}</span>
          </div>

          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setCurrentPage((p) => Math.max(1, Math.min(p, totalPages) - 1))}
              disabled={page === 1}
              className="flex items-center gap-1"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </Button>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="flex items-center gap-1"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {activeFlow && createAllowed && (
        <IntegratedRequestForm flow={activeFlow} onClose={() => setActiveFlow(null)} onCreated={handleCreated} />
      )}
      {readAllowed && selectedRequest && (
        <RequestDetailsModal
          request={selectedRequest}
          onClose={() => setSelectedId(null)}
          onRefresh={selectedRequest.data.integration?.managed ? () => void refresh(selectedRequest.id) : undefined}
          isRefreshing={isRefreshing}
        />
      )}
    </div>
  );
};

interface RequestDetailsModalProps {
  request: RequestRecord;
  onClose: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

export const RequestDetailsModal: React.FC<RequestDetailsModalProps> = ({
  request,
  onClose,
  onRefresh,
  isRefreshing,
}) => {
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={`Solicitação: ${request.id}`}
      subtitle={`${request.type} · ${request.requesterName}`}
      maxWidth="lg"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-4 bg-surface-subtle radius-base text-[11px]">
          <div>
            <span className="text-text-muted block">Tipo</span>
            <span className="font-medium text-text-primary">{request.type}</span>
          </div>
          <div>
            <span className="text-text-muted block">Status</span>
            <StatusBadge status={request.status || 'Pendente de aprovação'} type="request" />
          </div>
          <div>
            <span className="text-text-muted block">Data</span>
            <span className="font-code text-text-primary">{formatDateTime(request.createdAt)}</span>
          </div>
          <div>
            <span className="text-text-muted block">Solicitante</span>
            <span className="font-medium text-text-primary">{request.requesterName}</span>
          </div>
          <div>
            <span className="text-text-muted block">Código</span>
            <span className="font-code text-text-primary">{request.id}</span>
          </div>
        </div>

        <div className="p-3 radius-base border border-border-subtle bg-surface-card">
          <span className="text-[11px] font-medium text-text-muted block mb-1">Detalhes</span>
          {getRequestDetails(request).map((detail, i) => (
            <div key={i} className="text-[11px] text-text-muted">{detail}</div>
          ))}
        </div>
        <RequestProgress request={request} />
        {onRefresh && (
          <Button variant="secondary" size="sm" onClick={onRefresh} disabled={isRefreshing}>
            <RefreshCw className="w-3.5 h-3.5" /> Tentar sincronizar
          </Button>
        )}
      </div>
    </Modal>
  )
};

function RequestProgress({ request }: { request: RequestRecord }) {
  const integration = request.data?.integration;
  if (!integration?.managed) {
    return request.rejectionReason && <p className="text-xs text-status-danger-fg">Motivo da recusa: {request.rejectionReason}</p>;
  }
  const total = integration.checklist?.total ?? 0;
  const done = integration.checklist?.completed ?? 0;
  return (
    <div className="p-3 radius-base border border-border-subtle bg-surface-card space-y-2 text-xs">
      <div className="flex justify-between gap-2">
        <strong>{integration.ticketId ? 'Chamado #' + integration.ticketId : 'Chamado aguardando criação'}</strong>
        {integration.ticketUrl && (
          <a href={integration.ticketUrl} target="_blank" rel="noopener noreferrer" className="text-brand-blue-action underline">
            Abrir chamado
          </a>
        )}
      </div>
      {total > 0 && <>
        <span>{done}/{total} itens do checklist</span>
        <progress className="w-full h-2 accent-brand-blue-action" aria-label="Progresso do checklist" value={done} max={total} />
      </>}
      {integration.updatedAt && <p className="text-text-muted">Atualizado em {formatDateTime(integration.updatedAt)}</p>}
      {integration.completionObservedAt && <p className="text-text-muted">Conclusão observada em {formatDateTime(integration.completionObservedAt)}</p>}
      {integration.syncError && <p role="status" className="text-status-warning-fg">Sincronização pendente. {integration.syncError}</p>}
      {request.rejectionReason && <p className="text-status-danger-fg">Motivo da recusa: {request.rejectionReason}</p>}
      {integration.history?.length > 0 && (
        <div className="border-t border-border-subtle pt-2 space-y-1">
          <strong>Histórico de acompanhamento</strong>
          <ul>
            {[...integration.history].reverse().map((item, index) => (
              <li key={`${item.updatedAt}-${index}`} className="text-text-muted">
                {formatDateTime(item.updatedAt)} · {item.status}
                {item.checklist && ` · ${item.checklist.completed}/${item.checklist.total} itens`}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

type OptionData = {
  collaborators: { id: string; fullName: string; department: string; active: boolean }[];
  devices: { id: string; assetTag: string; brand: string; model: string; imei?: string; currentCollaboratorId: string }[];
};

function IntegratedRequestForm({ flow, onClose, onCreated }: {
  flow: RequestFlow;
  onClose: () => void;
  onCreated: (request: RequestRecord) => void;
}) {
  const type = FLOW_OPTIONS.find((option) => option.flow === flow)!.label;
  const fields = useId();
  const [requestKey] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  const [options, setOptions] = useState<OptionData>();
  const [loading, setLoading] = useState(true);
  const [collaboratorId, setCollaborator] = useState('');
  const [deviceId, setDevice] = useState('');
  const [destinationCollaboratorId, setDestination] = useState('');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let mounted = true;
    apiClient.get<OptionData>('/api/requests/options')
      .then((response) => {
        if (!mounted) return;
        if (response.success && response.data) setOptions(response.data);
        else setError(response.message || 'Não foi possível carregar os equipamentos.');
      })
      .catch(() => { if (mounted) setError('Não foi possível carregar os equipamentos.'); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await dataService.createRequest(
        type, { collaboratorId, deviceId, destinationCollaboratorId, reason, notes }, requestKey,
      );
      if (result.success && result.request) onCreated(result.request);
      else setError(result.message);
    } catch {
      setError('Não foi possível enviar. Tente novamente.');
    } finally {
      setSaving(false);
    }
  }

  const devices = options?.devices.filter((device) => device.currentCollaboratorId === collaboratorId) ?? [];
  const owners = new Set(options?.devices.map((device) => device.currentCollaboratorId));
  const collaborators = options?.collaborators.filter((collaborator) => owners.has(collaborator.id)) ?? [];
  const destinations = options?.collaborators.filter((collaborator) => collaborator.active && collaborator.id !== collaboratorId) ?? [];

  return (
    <Modal isOpen onClose={() => { if (!saving) onClose(); }} title={type} subtitle="Aprovação pelo sistema de chamados" maxWidth="lg">
      {loading && <ScreenLoading label="Carregando equipamentos" />}
      {error && <p role="alert" className="mb-3 text-xs text-status-danger-fg">{error}</p>}
      {!loading && options && (
        <form onSubmit={submit} className="space-y-4 text-xs">
          <div className="space-y-1">
            <label htmlFor={fields + '-owner'}>Colaborador responsável</label>
            <select
              id={fields + '-owner'}
              required
              value={collaboratorId}
              onChange={(event) => {
                setCollaborator(event.target.value);
                setDevice('');
                setDestination('');
              }}
              className="field w-full h-9"
            >
              <option value="">Selecionar colaborador</option>
              {collaborators.map((collaborator) => (
                <option key={collaborator.id} value={collaborator.id}>{collaborator.fullName} · {collaborator.department}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor={fields + '-device'}>Equipamento</label>
            <select
              id={fields + '-device'}
              required
              disabled={!collaboratorId}
              value={deviceId}
              onChange={(event) => setDevice(event.target.value)}
              className="field w-full h-9"
            >
              <option value="">Selecionar equipamento</option>
              {devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.assetTag || device.imei || device.id} · {device.brand} {device.model}
                </option>
              ))}
            </select>
          </div>
          {flow === 'transferencia' && (
            <div className="space-y-1">
              <label htmlFor={fields + '-destination'}>Novo responsável</label>
              <select
                id={fields + '-destination'}
                required
                disabled={!collaboratorId}
                value={destinationCollaboratorId}
                onChange={(event) => setDestination(event.target.value)}
                className="field w-full h-9"
              >
                <option value="">Selecionar colaborador</option>
                {destinations.map((collaborator) => (
                  <option key={collaborator.id} value={collaborator.id}>{collaborator.fullName} · {collaborator.department}</option>
                ))}
              </select>
            </div>
          )}
          <label className="block space-y-1">
            <span>Motivo</span>
            <textarea required minLength={5} maxLength={1500} value={reason} onChange={(event) => setReason(event.target.value)} rows={3} className="field w-full p-2" />
          </label>
          <label className="block space-y-1">
            <span>Observações</span>
            <textarea maxLength={1500} value={notes} onChange={(event) => setNotes(event.target.value)} rows={2} className="field w-full p-2" />
          </label>
          {flow === 'troca' && <p className="text-text-muted">O equipamento substituto será definido pela TI.</p>}
          <div className="flex justify-end gap-2 border-t border-border-subtle pt-3">
            <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancelar</Button>
            <Button type="submit" variant="primary" disabled={saving || !collaboratorId || !deviceId}>
              {saving ? 'Enviando…' : 'Enviar solicitação'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
