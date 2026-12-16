import { Loader2 } from 'lucide-react';

export function ScreenLoading({label = 'Carregando dados'}: {label?: string}) {
  return <div role="status" aria-live="polite" aria-busy="true"
    className="radius-lg border border-border-subtle bg-surface-card shadow-sm p-10 text-center text-text-muted">
    <Loader2 className="w-10 h-10 mx-auto mb-2 animate-spin motion-reduce:animate-none" aria-hidden="true" />
    <p className="font-semibold text-text-primary">{label}</p>
    <p className="text-[11px] text-text-muted mt-1">Aguarde enquanto as informações são carregadas.</p>
  </div>;
}
