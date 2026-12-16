export type OcsValue = string | number | null;
export type OcsRecord = Record<string, OcsValue>;
export interface OcsComputerDetail {
  id: string;
  sections: Record<string, OcsRecord[]>;
  softwareWarning?: string;
  telemetry?: OcsTelemetry;
}
export interface OcsTelemetry {
  lastBootAt: string | null;
  collectedAt: string | null;
  rustdeskId?: string | null;
}
export interface ComputerRemoteAccess {
  rustdeskId: string;
  updatedBy?: string;
  updatedAt?: string;
}
export interface PreventiveMaintenance {
  id: string;
  computerId: string;
  performedOn: string;
  technician: string;
  service: string;
  nextMaintenanceOn: string;
  createdBy: string;
  createdAt: string;
}
export interface OcsSection {
  id: string;
  label: string;
  fields: Record<string, string>;
}

export const OCS_DETAIL_SECTIONS: OcsSection[] = [
  {id: 'hardware', label: 'Sistema', fields: {
    NAME: 'Computador', OSNAME: 'Sistema operacional', OSVERSION: 'Versão do sistema',
    ARCH: 'Arquitetura', PROCESSORT: 'Processador', PROCESSORN: 'Quantidade de processadores',
    PROCESSORS: 'Frequência do processador (MHz)', MEMORY: 'Memória RAM (MB)',
    IPADDR: 'Endereço IP', USERID: 'Usuário identificado', WORKGROUP: 'Domínio / grupo de trabalho',
    LASTDATE: 'Último inventário', LASTCOME: 'Último contato', UUID: 'UUID',
  }},
  {id: 'bios', label: 'Identificação e BIOS', fields: {
    SMANUFACTURER: 'Fabricante', SMODEL: 'Modelo', SSN: 'Número de série', ASSETTAG: 'Patrimônio',
    BMANUFACTURER: 'Fabricante da BIOS', BVERSION: 'Versão da BIOS', BDATE: 'Data da BIOS',
  }},
  {id: 'accountinfo', label: 'Identificação OCS', fields: {TAG: 'TAG'}},
  {id: 'memories', label: 'Módulos de memória', fields: {
    CAPACITY: 'Capacidade (MB)', TYPE: 'Tipo', SPEED: 'Velocidade', DESCRIPTION: 'Descrição', NUMSLOTS: 'Slot',
  }},
  {id: 'storages', label: 'Armazenamento físico', fields: {
    NAME: 'Nome', MODEL: 'Modelo', MANUFACTURER: 'Fabricante', TYPE: 'Tipo',
    DISKSIZE: 'Capacidade (MB)', SERIALNUMBER: 'Número de série',
  }},
  {id: 'drives', label: 'Volumes', fields: {
    LETTER: 'Unidade', LABEL: 'Rótulo', FILESYSTEM: 'Sistema de arquivos',
    TOTAL: 'Capacidade (MB)', FREE: 'Espaço livre (MB)',
  }},
  {id: 'networks', label: 'Interfaces de rede', fields: {
    DESCRIPTION: 'Interface', TYPE: 'Tipo', IPADDRESS: 'IP', IPMASK: 'Máscara',
    IPGATEWAY: 'Gateway', MACADDR: 'MAC', SPEED: 'Velocidade', STATUS: 'Estado',
  }},
  {id: 'softwares', label: 'Programas instalados', fields: {
    NAME: 'Nome', VERSION: 'Versão', PUBLISHER: 'Fabricante', INSTALLDATE: 'Data de instalação',
  }},
];
