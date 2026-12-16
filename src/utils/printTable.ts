/** Abre um relatório tabular para impressão ou salvamento em PDF pelo navegador. */
export function printTable(title: string, fileName: string, rows: (string | number)[][]): boolean {
  const report = window.open('', '_blank');
  if (!report) return false;

  const doc = report.document;
  doc.documentElement.lang = 'pt-BR';
  doc.title = fileName;
  const style = doc.createElement('style');
  style.textContent = `
    @page { size: A4 landscape; margin: 14mm; }
    body { font-family: "IBM Plex Sans", system-ui, sans-serif; color: #0A2540; margin: 24px; font-size: 11px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { color: #64748B; margin: 0 0 18px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { text-align: left; padding: 8px; border: 1px solid #E3E8EE; overflow-wrap: anywhere; }
    th { background: #f1f5f9; font-size: 10px; text-transform: uppercase; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    @media print { body { margin: 0; } }
  `;
  doc.head.append(style);
  const heading = doc.createElement('h1');
  heading.textContent = title;
  const description = doc.createElement('p');
  description.textContent = `Gerado em ${new Date().toLocaleString('pt-BR')} · ${rows.length - 1} computador(es)`;
  const table = doc.createElement('table');
  const head = table.createTHead().insertRow();
  for (const value of rows[0]) {
    const cell = doc.createElement('th');
    cell.scope = 'col';
    cell.textContent = String(value);
    head.append(cell);
  }
  const body = table.createTBody();
  for (const values of rows.slice(1)) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = String(value);
  }
  doc.body.replaceChildren(heading, description, table);
  report.opener = null;
  report.addEventListener('afterprint', () => report.close(), {once: true});
  report.focus();
  report.print();
  return true;
}
