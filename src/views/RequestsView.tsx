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
import { FilterDropdown, FilterTrigger } from '../components/FilterDropdown';
import { SearchableSelect, type SearchableOption } from '../components/SearchableSelect';
import { fieldClass } from '../components/field';
import { deliveryLimits, maskDeliveryCpf, validateDeliveryFields } from '../config/requestDelivery';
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

type RequestFlow = 'entrega' | 'devolucao' | 'transferencia' | 'troca';

const FLOW_OPTIONS: { flow: RequestFlow; label: RequestType }[] = [
  { flow: 'entrega', label: 'Entrega' },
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
  if (request.type === 'Entrega') {
    const cpf = maskDeliveryCpf(data.cpf);
    return [
      data.employeeName, cpf && `CPF: ${cpf}`, data.position, data.department,
      data.deliveryDate && `Data de entrega: ${formatDate(data.deliveryDate)}`,
      data.isNewLine === 'Sim' ? 'Linha nova' : data.lineNumber,
      data.lineCarrier && `Operadora: ${data.lineCarrier}`,
      data.notes && `Observações: ${data.notes}`,
    ].filter(Boolean);
  }
  if (data.integration?.managed) {
    return [
      requestCollaborator(request), requestEquipment(request),
      data.destinationCollaboratorName && `Colaborador de destino: ${data.destinationCollaboratorName}`,
      data.reason && `Motivo: ${data.reason}`,
      data.notes && `Observações: ${data.notes}`,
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
              className={`w-full h-9 pl-9 pr-3 text-xs ${fieldClass}`}
            />
          </div>}
          {readAllowed && (
            <Button variant="secondary" size="sm" disabled={isRefreshing} onClick={() => void refresh()}>
              <RefreshCw className="w-3.5 h-3.5" /> {isRefreshing ? 'Atualizando…' : 'Atualizar'}
            </Button>
          )}
          {createAllowed && <div className="relative shrink-0" ref={menuRef}>
            <button type="button" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}
              className="inline-flex items-center gap-1.5 px-3 py-2 radius-lg text-xs font-medium text-brand-blue-action bg-surface-subtle border border-border-subtle hover:bg-surface-card transition-colors">
              <Plus className="w-3.5 h-3.5" /> Nova solicitação <ChevronDown className="w-3 h-3" />
            </button>
            {menuOpen && (
              <div role="menu" className="absolute right-0 mt-1 w-44 bg-surface-card border border-border-subtle shadow-lg z-20 py-1 text-left">
                {FLOW_OPTIONS.map((option) => (
                  <button
                    key={option.flow}
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuOpen(false); setActiveFlow(option.flow); }}
                    className="w-full px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-subtle transition-colors text-left"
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
                  className={`w-full h-9 text-xs ${fieldClass} px-2.5 py-1.5 font-code`}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-text-muted">Até</label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => { setEndDate(e.target.value); setCurrentPage(1); }}
                  className={`w-full h-9 text-xs ${fieldClass} px-2.5 py-1.5 font-code`}
                />
              </div>
            </FilterDropdown>
            <div className="flex items-center gap-2">
              <label htmlFor="requests-page-size" className="text-[11px] text-text-muted">Por página</label>
              <div className="w-20">
                <SearchableSelect id="requests-page-size" value={String(pageSize)} placeholder="Por página"
                  onChange={(value) => { setPageSize(Number(value)); setCurrentPage(1); }}
                  options={pageSizes.map((size) => ({ value: String(size), label: String(size) }))} />
              </div>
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
            <span className="font-code text-text-primary break-all">{request.id}</span>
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
  collaborators?: { id: string; fullName: string; department: string; active: boolean }[];
  devices?: { id: string; assetTag: string; brand: string; model: string; imei?: string; currentCollaboratorId: string }[];
  departments?: { id: string; name: string }[];
  lines?: { id: string; phoneNumber: string; carrier: string }[];
};

const formLabel = 'block text-xs font-medium text-text-muted mb-1.5';
const formInput = `${fieldClass} h-10 px-3 py-2`;

function FilterField({ label, value, onChange, options }: {
  label: string; value: string; onChange: (value: string) => void; options: SearchableOption[];
}) {
  const id = useId();
  return (
    <div>
      <label className={formLabel} htmlFor={id}>{label}</label>
      <SearchableSelect id={id} value={value} onChange={onChange} placeholder="Todos"
        options={[{ value: 'todos', label: 'Todos' }, ...options]} />
    </div>
  );
}

const initialRequestFields = {
  employeeName: '', cpf: '', position: '', department: '', deliveryDate: '', isNewLine: '', lineId: '',
  collaboratorId: '', deviceId: '', destinationCollaboratorId: '', reason: '', notes: '',
};
type RequestField = keyof typeof initialRequestFields;

function IntegratedRequestForm({ flow, onClose, onCreated }: {
  flow: RequestFlow;
  onClose: () => void;
  onCreated: (request: RequestRecord) => void;
}) {
  const type = FLOW_OPTIONS.find((option) => option.flow === flow)!.label;
  const isDelivery = flow === 'entrega';
  const fieldPrefix = useId();
  const [requestKey] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  const [options, setOptions] = useState<OptionData>();
  const [loading, setLoading] = useState(true);
  const [fields, setFields] = useState(initialRequestFields);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RequestField, string>>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let mounted = true;
    apiClient.get<OptionData>('/api/requests/options', isDelivery ? { type } : undefined)
      .then((response) => {
        if (!mounted) return;
        if (response.success && response.data) setOptions(response.data);
        else setError(response.message || 'Não foi possível carregar os dados da solicitação.');
      })
      .catch(() => { if (mounted) setError('Não foi possível carregar os dados da solicitação.'); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [isDelivery, type]);

  function change(key: RequestField, value: string, reset: Partial<typeof initialRequestFields> = {}) {
    setFields((previous) => ({ ...previous, ...reset, [key]: value }));
    setFieldErrors((previous) => ({ ...previous, [key]: undefined }));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    const { employeeName, cpf, position, department, deliveryDate, isNewLine, lineId,
      collaboratorId, deviceId, destinationCollaboratorId, reason, notes } = fields;
    const data = isDelivery
      ? { employeeName, cpf, position, department, deliveryDate, isNewLine, lineId, notes }
      : { collaboratorId, deviceId, destinationCollaboratorId, reason, notes };
    const errors: Partial<Record<RequestField, string>> = isDelivery ? validateDeliveryFields(fields) : {};
    if (!isDelivery) {
      if (!collaboratorId) errors.collaboratorId = 'Selecione o colaborador responsável.';
      if (!deviceId) errors.deviceId = 'Selecione um aparelho vinculado.';
      if (flow === 'transferencia' && !destinationCollaboratorId) errors.destinationCollaboratorId = 'Selecione o novo responsável.';
      if (reason.trim().length < 5) errors.reason = 'Informe um motivo com pelo menos 5 caracteres.';
    }
    setFieldErrors(errors);
    setError('');
    if (Object.keys(errors).length > 0) return;

    setSaving(true);
    try {
      const result = await dataService.createRequest(type, data, requestKey);
      if (result.success && result.request) onCreated(result.request);
      else if (isDelivery && result.message === 'Selecione uma linha disponível.') {
        setFieldErrors({ lineId: result.message });
      } else setError(result.message);
    } catch {
      setError('Não foi possível enviar. Tente novamente.');
    } finally {
      setSaving(false);
    }
  }

  const owners = new Set(options?.devices?.map((device) => device.currentCollaboratorId));
  const collaborators = options?.collaborators ?? [];
  const collaboratorOptions = (users: typeof collaborators) => users.map((user) => ({
    value: user.id, label: [user.fullName, user.department].filter(Boolean).join(' · '),
  }));
  const devices = options?.devices?.filter((device) => device.currentCollaboratorId === fields.collaboratorId) ?? [];
  const inputProps = (key: RequestField) => ({
    id: fieldPrefix + '-' + key, 'aria-invalid': !!fieldErrors[key],
    'aria-describedby': fieldErrors[key] ? fieldPrefix + '-' + key + '-error' : undefined,
  });
  const field = (key: RequestField, label: string, control: React.ReactNode, required = true) => (
    <div>
      <label className={formLabel} htmlFor={inputProps(key).id}>
        {label}{required && <span className="text-status-danger-fg"> *</span>}
      </label>
      {control}
      {fieldErrors[key] && <p id={inputProps(key)['aria-describedby']} role="alert" className="mt-1 text-xs text-status-danger-fg">{fieldErrors[key]}</p>}
    </div>
  );
  const input = (key: RequestField, label: string, props?: React.InputHTMLAttributes<HTMLInputElement>) =>
    field(key, label, <input {...props} {...inputProps(key)} required className={formInput} value={fields[key]}
      onChange={(event) => change(key, event.target.value)} />);
  const select = (key: RequestField, label: string, choices: SearchableOption[], placeholder: string,
    disabled = false, reset?: Partial<typeof initialRequestFields>) =>
    field(key, label, <SearchableSelect {...inputProps(key)} value={fields[key]} options={choices} placeholder={placeholder}
      disabled={disabled} onChange={(value) => change(key, value, reset)} />);

  return (
    <Modal isOpen onClose={() => { if (!saving) onClose(); }} title="Nova solicitação" subtitle={type} maxWidth="4xl">
      {loading && <ScreenLoading label="Carregando dados da solicitação" />}
      {error && <p role="alert" className="mb-3 text-xs text-status-danger-fg">{error}</p>}
      {!loading && options && (
        <form noValidate onSubmit={submit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {isDelivery ? <>
              {input('employeeName', 'Nome do funcionário', { maxLength: deliveryLimits.employeeName })}
              {input('cpf', 'CPF', { type: 'password', inputMode: 'numeric', autoComplete: 'off', maxLength: 14 })}
              {input('position', 'Cargo', { maxLength: deliveryLimits.position })}
              {select('department', 'Departamento', (options.departments ?? []).map(({ name }) => ({ value: name, label: name })), 'Selecione o departamento')}
              {input('deliveryDate', 'Data de entrega desejada', { type: 'date' })}
              {select('isNewLine', 'Linha nova?', ['Sim', 'Não'].map((value) => ({ value, label: value })), 'Selecione Sim ou Não', false, { lineId: '' })}
              {fields.isNewLine === 'Não' && select('lineId', 'Linha disponível', (options.lines ?? []).map((line) => ({
                value: line.id, label: [line.phoneNumber, line.carrier].filter(Boolean).join(' · '), phoneSearch: line.phoneNumber,
              })), 'Selecione a linha')}
            </> : <>
              {select('collaboratorId', 'Colaborador responsável', collaboratorOptions(collaborators.filter((user) => owners.has(user.id))),
                'Selecione o colaborador', false, { deviceId: '', destinationCollaboratorId: '' })}
              {select('deviceId', 'Equipamento', devices.map((device) => ({
                value: device.id, label: [device.assetTag || device.imei || device.id, [device.brand, device.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
              })), 'Selecione o aparelho', !fields.collaboratorId)}
              {flow === 'transferencia' && select('destinationCollaboratorId', 'Novo responsável',
                collaboratorOptions(collaborators.filter((user) => user.active && user.id !== fields.collaboratorId)),
                'Selecione o colaborador', !fields.collaboratorId)}
            </>}
          </div>
          {!isDelivery && field('reason', 'Motivo', <textarea {...inputProps('reason')} required maxLength={1500} value={fields.reason}
            onChange={(event) => change('reason', event.target.value)} rows={3} className={`${fieldClass} h-24 px-3 py-2`} />)}
          {field('notes', 'Observações gerais (opcional)', <textarea {...inputProps('notes')} maxLength={deliveryLimits.notes} value={fields.notes}
            onChange={(event) => change('notes', event.target.value)} rows={2} className={`${fieldClass} h-24 px-3 py-2`} />, false)}
          {flow === 'troca' && <p className="text-xs text-text-muted">O equipamento substituto será definido pela TI.</p>}
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" className="h-auto px-4 py-2 text-sm font-semibold" onClick={onClose} disabled={saving}>Cancelar</Button>
            <Button type="submit" variant="primary" className="h-auto px-4 py-2 text-sm font-semibold" disabled={saving}>{saving ? 'Enviando…' : 'Enviar solicitação'}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
