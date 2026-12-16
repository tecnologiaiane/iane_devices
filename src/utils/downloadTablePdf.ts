export interface PdfFonts {
  regular: string;
  semibold: string;
}

const MARGIN = 28;

/** Gera a tabela com texto nativo e fontes incorporadas ao documento. */
export async function createTablePdf(title: string, rows: (string | number)[][], fonts: PdfFonts): Promise<Blob> {
  if (!rows[0]?.length) throw new Error('O relatório precisa de colunas.');
  const [{jsPDF}, {autoTable}] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const pdf = new jsPDF({orientation: 'landscape', unit: 'pt', format: 'a4', compress: true, putOnlyUsedFonts: true});
  pdf.addFileToVFS('IBMPlexSans-Regular.ttf', fonts.regular);
  pdf.addFont('IBMPlexSans-Regular.ttf', 'IBMPlexSans', 'normal');
  pdf.addFileToVFS('IBMPlexSans-SemiBold.ttf', fonts.semibold);
  pdf.addFont('IBMPlexSans-SemiBold.ttf', 'IBMPlexSans', 'bold');
  pdf.setProperties({title, subject: 'Inventário OCS', creator: 'IANE'});
  pdf.setLanguage('pt-BR');
  pdf.setFont('IBMPlexSans', 'bold');
  pdf.setFontSize(16);
  const titleLines: string[] = pdf.splitTextToSize(title, pdf.internal.pageSize.getWidth() - MARGIN * 2);
  const tableTop = MARGIN + titleLines.length * 20 + 34;
  const description = `Gerado em ${new Date().toLocaleString('pt-BR')} · ${rows.length - 1} computador(es)`;

  autoTable(pdf, {
    head: [rows[0].map(String)],
    body: rows.slice(1).map(row => rows[0].map((_, index) => String(row[index] ?? ''))),
    startY: tableTop,
    margin: {top: tableTop, right: MARGIN, bottom: 35, left: MARGIN},
    theme: 'grid',
    showHead: 'everyPage',
    rowPageBreak: 'avoid',
    styles: {
      font: 'IBMPlexSans', fontStyle: 'normal', fontSize: 10,
      cellPadding: 7, minCellHeight: 27, overflow: 'linebreak',
      textColor: [10, 37, 64], lineColor: [227, 232, 238], lineWidth: 0.5,
    },
    headStyles: {fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [10, 37, 64]},
    willDrawPage: () => {
      pdf.setFont('IBMPlexSans', 'bold');
      pdf.setFontSize(16);
      pdf.setTextColor(10, 37, 64);
      pdf.text(titleLines, MARGIN, MARGIN + 16, {lineHeightFactor: 1.25});
      pdf.setFont('IBMPlexSans', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(100, 116, 139);
      pdf.text(description, MARGIN, MARGIN + titleLines.length * 20 + 10);
    },
  });
  const pageCount = pdf.getNumberOfPages();
  for (let page = 1; page <= pageCount; page++) {
    pdf.setPage(page);
    pdf.setFont('IBMPlexSans', 'normal');
    pdf.setFontSize(9);
    pdf.setTextColor(100, 116, 139);
    pdf.text(`Página ${page} de ${pageCount}`, MARGIN, pdf.internal.pageSize.getHeight() - 16);
  }
  return pdf.output('blob');
}

async function loadFont(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Não foi possível carregar a fonte do relatório.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function downloadTablePdf(title: string, fileName: string, rows: (string | number)[][]) {
  const [regular, semibold] = await Promise.all([
    loadFont(new URL('../assets/fonts/IBMPlexSans-Regular.ttf', import.meta.url).href),
    loadFont(new URL('../assets/fonts/IBMPlexSans-SemiBold.ttf', import.meta.url).href),
  ]);
  const blob = await createTablePdf(title, rows, {regular, semibold});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${fileName}.pdf`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}
