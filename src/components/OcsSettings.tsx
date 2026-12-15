import { useEffect, useState } from 'react';
import { Button } from './button';
import { Loader2, Plug, Save } from 'lucide-react';
import { apiClient } from '../services/apiClient';

function operationError(error: any, action: string) {
  const status = error.response?.status;
  if (status === 404 || status === 405) return 'Esta versão do servidor não oferece esta operação. Abra o servidor atualizado do IANE.';
  if (status === 401) return 'Sua sessão do IANE expirou. Entre novamente.';
  if (typeof error.response?.data?.message === 'string') return error.response.data.message;
  if (error.code === 'ECONNABORTED') return 'O servidor do IANE excedeu o tempo limite da conexão.';
  if (!error.response && error.isAxiosError) return 'Não foi possível alcançar o servidor do IANE. Confira o endereço e sua conexão.';
  return 'Resposta inesperada do servidor ao ' + action + (status ? ' (HTTP ' + status + ').' : '.');
}

export function OcsSettings() {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [stored, setStored] = useState({url: "", username: "", hasPassword: false});
  const reuse = stored.hasPassword && stored.url === url.trim() && stored.username === username.trim();
  const [available, setAvailable] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<'success' | 'error'>();

  async function testConnection() {
    setTesting(true);
    setResult(undefined);
    setMessage('Consultando a API do OCS…');
    try {
      const {data} = await apiClient.instance.post('/api/settings/ocs/test', {url: url.trim(), username: username.trim(), password});
      if (data?.success !== true) throw new Error();
      setResult('success');
      setMessage(!data.empty ? 'Conexão confirmada. O servidor leu o inventário do OCS.' : 'Conexão confirmada. A API retornou um inventário vazio.');
    } catch (error: any) {
      setResult('error');
      setMessage(operationError(error, 'testar a conexão'));
    } finally {
      setTesting(false);
    }
  }

  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    apiClient.instance.get('/api/settings/ocs').then(({data}) => {
      if (!active) return;
      if (typeof data?.url !== 'string' || typeof data.hasPassword !== 'boolean') {
        setMessage('Este servidor usa uma versão anterior da integração OCS. Abra a versão atualizada do IANE para salvar e testar credenciais.');
        setResult('error');
        return;
      }
      setAvailable(true);
      setUrl(data.url);
      setUsername(data.username || '');
      setStored(data);
    }).catch(error => { if (active) {setResult('error'); setMessage(operationError(error, 'carregar a configuração'));} })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);
  return <form className="space-y-3 p-4" onSubmit={async e => {
      e.preventDefault();
      setResult(undefined);
      setBusy(true);
      try {
        const {data} = await apiClient.instance.put('/api/settings/ocs', {url: url.trim(), username: username.trim(), password});
        if (typeof data?.url !== 'string') throw new Error();
        setUrl(data.url);
        setUsername(data.username);
        setStored(data);
        setPassword('');
        setMessage('Configuração salva.');
      } catch (error: any) { setMessage(operationError(error, 'salvar a configuração')); }
      finally { setBusy(false); }
    }}>
      <label className="block space-y-1">
        <span className="text-xs font-medium text-text-primary">CS_API_URL</span>
        <input className="w-full h-10 text-xs field px-3 py-2" type="url" required disabled={!available || busy || testing} value={url}
          placeholder="https://servidor/ocsapi/v1" onChange={e => {setUrl(e.target.value); setMessage(''); setResult(undefined);}} />
      </label>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-text-primary">Usuário OCS</span>
          <input className="w-full h-10 text-xs field px-3 py-2" autoComplete="off" disabled={!available || busy || testing}
            value={username} onChange={e => {setUsername(e.target.value); setMessage(''); setResult(undefined);}} />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-text-primary">Senha OCS</span>
          <input className="w-full h-10 text-xs field px-3 py-2" type="password" autoComplete="off" disabled={!available || busy || testing}
            placeholder={reuse ? "Senha salva" : undefined} value={password} onChange={e => {setPassword(e.target.value); setMessage(''); setResult(undefined);}} />
        </label>
      </div>
      <p className="text-xs text-text-muted">Para trocar a senha salva, digite uma nova senha.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={!available || busy || testing}><Save aria-hidden="true" />Salvar configuração</Button>
        <Button type="button" variant="secondary" size="sm" disabled={!available || busy || testing || !url.trim()} onClick={testConnection}>
          {testing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plug aria-hidden="true" />}
          {testing ? 'Testando…' : 'Testar conexão'}
        </Button>
      </div>
      <p role="status" className={`text-xs ${result === 'error' ? 'text-status-danger-fg' : result === 'success' ? 'text-status-success-fg' : 'text-text-muted'}`}>
        {message}
      </p>
    </form>;
}
