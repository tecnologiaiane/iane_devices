import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { authService } from '../services/authService';
import type { PreventiveMaintenance } from '../types/ocs';
import { formatDate } from '../utils/formatters';
import { todayISO } from '../utils/dates';
import { Button } from './button';
import { DataTable } from './DataTable';
import { InfoItem } from './device-general-info';
import { ScreenLoading } from './ScreenLoading';
import { useToast } from './ToastProvider';

export function ComputerMaintenances({computerId, canWrite}: {computerId: string; canWrite: boolean}) {
  const [records, setRecords] = useState<PreventiveMaintenance[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [showForm, setShowForm] = useState(false);
  const [performedOn, setPerformedOn] = useState(todayISO);
  const [technician, setTechnician] = useState(() => authService.getCurrentUser()?.fullName || '');
  const [service, setService] = useState('');
  const [nextMaintenanceOn, setNextMaintenanceOn] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const submitting = useRef(false);
  const toast = useToast();
  const endpoint = `/api/computers/${encodeURIComponent(computerId)}/maintenances`;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    apiClient.instance.get<PreventiveMaintenance[]>(endpoint)
      .then(({data}) => {
        if (!Array.isArray(data)) throw new Error();
        if (active) setRecords(data);
      })
      .catch(error => {
        if (active) setLoadError(error.response?.data?.message || 'Não foi possível carregar as manutenções preventivas.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [endpoint, attempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    setSaveError('');
    if (nextMaintenanceOn < performedOn) {
      setSaveError('A próxima manutenção deve ser igual ou posterior à data realizada.');
      return;
    }
    if (!technician.trim() || !service.trim()) {
      setSaveError('Informe o técnico e o serviço realizado.');
      return;
    }
    submitting.current = true;
    setSaving(true);
    try {
      const {data} = await apiClient.instance.post<PreventiveMaintenance>(endpoint,
        {performedOn, technician: technician.trim(), service: service.trim(), nextMaintenanceOn}, {timeout: 20000});
      setRecords(previous => [data, ...previous].sort((a, b) =>
        b.performedOn.localeCompare(a.performedOn) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)));
      setShowForm(false);
      setPerformedOn(todayISO());
      setService('');
      setNextMaintenanceOn('');
      toast.success('Manutenção preventiva registrada.');
    } catch (error: any) {
      setSaveError(error.response?.data?.message || 'Não foi possível registrar a manutenção. Confira os dados e tente novamente.');
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  if (loading) return <ScreenLoading label="Carregando manutenções preventivas" />;
  if (loadError) return <div role="alert" className="space-y-3">
    <p className="flex items-center gap-2 text-xs text-status-danger-fg"><AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />{loadError}</p>
    <Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>Tentar novamente</Button>
  </div>;

  return <div className="space-y-5">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <h3 className="text-xs font-semibold text-text-primary">Histórico de manutenções preventivas</h3>
      {canWrite && !showForm && <Button size="sm" onClick={() => {setSaveError(''); setShowForm(true);}}><Plus aria-hidden="true" />Registrar manutenção</Button>}
    </div>
    {records.length > 0 && <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <InfoItem label="Última preventiva">{formatDate(records[0].performedOn)}</InfoItem>
      <InfoItem label="Próxima manutenção">{formatDate(records[0].nextMaintenanceOn)}</InfoItem>
    </dl>}
    {showForm && canWrite && <form onSubmit={save} className="radius-lg border border-border-subtle bg-surface-card p-4 space-y-4">
      <h4 className="text-xs font-semibold text-text-primary">Registrar manutenção preventiva</h4>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block space-y-1.5 text-xs font-medium text-text-muted">Data da manutenção
          <input type="date" required className="w-full h-10 text-xs field px-3 py-2" value={performedOn}
            disabled={saving} onChange={event => setPerformedOn(event.target.value)} />
        </label>
        <label className="block space-y-1.5 text-xs font-medium text-text-muted">Técnico responsável
          <input required maxLength={150} className="w-full h-10 text-xs field px-3 py-2" value={technician}
            disabled={saving} onChange={event => setTechnician(event.target.value)} placeholder="Nome do técnico" />
        </label>
        <label className="block space-y-1.5 text-xs font-medium text-text-muted sm:col-span-2">Serviço realizado
          <textarea required maxLength={5000} rows={4} className="w-full text-xs field px-3 py-2 resize-y" value={service}
            disabled={saving} onChange={event => setService(event.target.value)} placeholder="Descreva os serviços realizados na preventiva" />
        </label>
        <label className="block space-y-1.5 text-xs font-medium text-text-muted">Próxima manutenção
          <input type="date" required min={performedOn || undefined} className="w-full h-10 text-xs field px-3 py-2" value={nextMaintenanceOn}
            disabled={saving} onChange={event => setNextMaintenanceOn(event.target.value)} />
        </label>
      </div>
      {saveError && <p role="alert" className="text-xs text-status-danger-fg">{saveError}</p>}
      <div className="flex justify-end gap-2 border-t border-border-subtle pt-4">
        <Button variant="secondary" size="sm" disabled={saving} onClick={() => setShowForm(false)}>Cancelar</Button>
        <Button type="submit" size="sm" disabled={saving}>{saving ? 'Salvando…' : 'Salvar manutenção'}</Button>
      </div>
    </form>}
    <DataTable<PreventiveMaintenance> rows={records} rowKey={record => record.id} caption="Manutenções preventivas do computador"
      columns={[
        {key: 'performedOn', header: 'Data', cellClassName: 'whitespace-nowrap', render: record => formatDate(record.performedOn)},
        {key: 'technician', header: 'Técnico', render: record => record.technician},
        {key: 'service', header: 'Serviço realizado', cellClassName: 'whitespace-pre-wrap break-words min-w-[220px] max-w-md', render: record => record.service},
        {key: 'nextMaintenanceOn', header: 'Próxima manutenção', cellClassName: 'whitespace-nowrap', render: record => formatDate(record.nextMaintenanceOn)},
      ]}
      empty={<div className="p-8 text-center text-xs text-text-muted">Nenhuma manutenção preventiva registrada para este computador.</div>} />
  </div>;
}
