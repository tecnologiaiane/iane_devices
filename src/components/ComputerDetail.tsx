import { useEffect, useState } from 'react';
import { AlertTriangle, Search } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { Modal } from './Modal';
import { Button } from './button';
import { DeviceTabs } from './device-tabs';
import { InfoItem } from './device-general-info';
import { DataTable } from './DataTable';
import { ScreenLoading } from './ScreenLoading';
import { OCS_DETAIL_SECTIONS, type OcsComputerDetail, type OcsRecord, type OcsValue } from '../types/ocs';
import { formatDate } from '../utils/formatters';

const GROUPS = [
  {id: 'ocs-general', label: 'Informações gerais', sections: ['hardware', 'bios', 'accountinfo']},
  {id: 'ocs-hardware', label: 'Hardware', sections: ['memories', 'storages', 'drives']},
  {id: 'ocs-network', label: 'Rede', sections: ['networks']},
  {id: 'ocs-software', label: 'Programas', sections: ['softwares']},
];

function display(value: OcsValue | undefined, field: string) {
  if (value === null || value === undefined || value === '') return '—';
  if (['LASTDATE', 'LASTCOME', 'INSTALLDATE', 'BDATE'].includes(field)) {
    return formatDate(String(value));
  }
  return String(value);
}

export function ComputerDetail({id, name, onClose}: {id: string; name: string; onClose: () => void}) {
  const [detail, setDetail] = useState<OcsComputerDetail | null>(null);
  const [activeTab, setActiveTab] = useState(GROUPS[0].id);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [softwareSearch, setSoftwareSearch] = useState('');

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    apiClient.instance.get<OcsComputerDetail>(`/api/ocs/computers/${encodeURIComponent(id)}`, {timeout: 20000})
      .then(({data}) => {
        if (data.id !== id || !data.sections) throw new Error();
        if (active) setDetail(data);
      })
      .catch(error => {
        if (active) setError(error.response?.data?.message || 'Não foi possível carregar os detalhes do computador.');
      })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [id, attempt]);

  const searchTerm = softwareSearch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR').trim();
  const bios = detail?.sections.bios?.[0];
  const group = GROUPS.find(group => group.id === activeTab)!;
  return <Modal isOpen onClose={onClose} title={name}
    subtitle={bios ? `${bios.SMANUFACTURER || 'Fabricante não informado'} · ${bios.SMODEL || 'Modelo não informado'} · Nº de série: ${bios.SSN || '—'}` : `ID OCS ${id}`}
    maxWidth="4xl" className="max-w-4xl sm:max-w-4xl md:max-w-4xl lg:max-w-4xl xl:max-w-4xl [&_[data-slot=modal-header]]:bg-surface-subtle">
    {busy ? <ScreenLoading label="Carregando detalhes do computador" /> : error ? (
      <div role="alert" className="space-y-3">
        <p className="flex items-center gap-2 text-xs text-status-danger-fg">
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />{error}
        </p>
        <Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>Tentar novamente</Button>
      </div>
    ) : detail && <>
      <DeviceTabs tabs={GROUPS} activeId={activeTab} onTabChange={setActiveTab} className="-mx-5 -mt-5 sm:-mx-6 sm:-mt-6" />
      <div role="tabpanel" id={`device-tabpanel-${activeTab}`} aria-labelledby={`device-tab-${activeTab}`}
        tabIndex={0} className="space-y-5 pt-5 focus-visible:outline-none">
        {OCS_DETAIL_SECTIONS.filter(section => group.sections.includes(section.id)).map(section => {
          const allRecords = detail.sections[section.id] || [];
          const isSoftware = section.id === 'softwares';
          const records = isSoftware ? allRecords.filter(record =>
            ['NAME', 'VERSION', 'PUBLISHER'].some(field =>
              String(record[field] ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR').includes(searchTerm)
            )
          ) : allRecords;
          return <section key={section.id} className="space-y-3">
            <h3 className="text-xs font-semibold text-text-primary">{section.label}</h3>
            {isSoftware && <>
              <div className="radius-lg border border-border-subtle bg-surface-card shadow-sm p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="relative flex-1 max-w-md">
                    <Search className="w-4 h-4 text-text-muted absolute left-3 top-2.5" aria-hidden="true" />
                    <input type="search" aria-label="Buscar programas" placeholder="Buscar por nome, versão ou fabricante..."
                      className="w-full h-9 pl-9 pr-3 text-xs field" value={softwareSearch}
                      onChange={event => setSoftwareSearch(event.target.value)} />
                  </div>
                  {softwareSearch && <Button variant="ghost" size="sm" onClick={() => setSoftwareSearch('')}>Limpar busca</Button>}
                </div>
                <p role="status" className="pt-2 border-t border-border-subtle text-[11px] text-text-muted">
                  Exibindo {records.length} de {allRecords.length} programas
                </p>
              </div>
              {detail.softwareWarning && <div role="alert" className="space-y-2 text-xs text-status-warning-fg">
                <p>{detail.softwareWarning}</p>
                <Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>Tentar novamente</Button>
              </div>}
            </>}
            {activeTab === 'ocs-general' ? (
              records.length ? records.map((record, index) => <dl key={index} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Object.entries(section.fields).map(([field, label]) => <InfoItem key={field} label={label}>{display(record[field], field)}</InfoItem>)}
              </dl>) : <p className="text-xs text-text-muted">Informação não enviada pelo OCS.</p>
            ) : <DataTable<OcsRecord> rows={records.map((record, index) => ({...record, rowKey: index}))} rowKey={record => String(record.rowKey)}
                columns={Object.entries(section.fields).map(([field, label]) => ({
                  key: field, header: label, render: record => isSoftware && field === 'NAME' && !record[field] ? 'Nome não informado pelo OCS' : display(record[field], field),
                }))}
                empty={<p className="p-4 text-xs text-text-muted">{isSoftware && searchTerm ? 'Nenhum programa corresponde à busca.' : 'Informação não enviada pelo OCS.'}</p>} />}
          </section>;
        })}
      </div>
    </>}
  </Modal>;
}
