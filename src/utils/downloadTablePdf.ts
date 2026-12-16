const PAGE_WIDTH = 1684;
const PAGE_HEIGHT = 1190;
const MARGIN = 56;
const LINE_HEIGHT = 26;
const CELL_PADDING = 14;
const TABLE_BOTTOM = PAGE_HEIGHT - 70;
const encoder = new TextEncoder();

/** Empacota as páginas JPEG em um documento PDF A4 horizontal. */
function assemblePdf(pages: Uint8Array[]): Blob {
  const chunks: Uint8Array[] = [];
  const offsets = [0];
  let length = 0;
  const write = (bytes: Uint8Array) => {
    chunks.push(bytes);
    length += bytes.length;
  };
  const text = (value: string) => write(encoder.encode(value));
  const object = (id: number, content: string) => {
    offsets[id] = length;
    text(`${id} 0 obj\n${content}\nendobj\n`);
  };

  text('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 3} 0 R`).join(' ')}] >>`);
  pages.forEach((jpeg, index) => {
    const pageId = 3 + index * 3;
    object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 841.89 595.28] /Resources << /XObject << /Table ${pageId + 2} 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    const content = 'q 841.89 0 0 595.28 0 0 cm /Table Do Q\n';
    object(pageId + 1, `<< /Length ${encoder.encode(content).length} >>\nstream\n${content}endstream`);
    offsets[pageId + 2] = length;
    text(`${pageId + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${PAGE_WIDTH} /Height ${PAGE_HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    write(jpeg);
    text('\nendstream\nendobj\n');
  });
  const xrefOffset = length;
  text(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  offsets.slice(1).forEach(offset => text(`${String(offset).padStart(10, '0')} 00000 n \n`));
  text(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return new Blob(chunks as BlobPart[], {type: 'application/pdf'});
}

function wrapText(context: CanvasRenderingContext2D, value: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const character of value) {
    if (character === '\r') continue;
    if (character === '\n') { lines.push(line); line = ''; continue; }
    if (line && context.measureText(line + character).width > width) {
      lines.push(line);
      line = '';
    }
    line += character;
  }
  lines.push(line);
  return lines;
}

/** Renderiza todas as linhas recebidas, com a fonte do aplicativo e sem cortar registros. */
export async function createTablePdf(title: string, rows: (string | number)[][]): Promise<Blob> {
  if (!rows[0]?.length) throw new Error('O relatório precisa de colunas.');
  await document.fonts.ready;
  const canvas = document.createElement('canvas');
  canvas.width = PAGE_WIDTH;
  canvas.height = PAGE_HEIGHT;
  const drawingContext = canvas.getContext('2d');
  if (!drawingContext) throw new Error('Não foi possível preparar o relatório.');
  const context = drawingContext;
  const pages: Uint8Array[] = [];
  const font = getComputedStyle(document.body).fontFamily || 'sans-serif';
  const columnWidth = (PAGE_WIDTH - MARGIN * 2) / rows[0].length;
  const generatedAt = new Date().toLocaleString('pt-BR');
  let y = 0;
  let pageNumber = 0;
  let dataStartY = 0;

  function drawCells(cells: string[][], start: number, count: number, header = false) {
    const height = count * LINE_HEIGHT + CELL_PADDING * 2;
    context.font = `${header ? '600' : '400'} 20px ${font}`;
    cells.forEach((lines, index) => {
      const x = MARGIN + columnWidth * index;
      context.fillStyle = header ? '#F1F5F9' : '#FFFFFF';
      context.fillRect(x, y, columnWidth, height);
      context.strokeStyle = '#E3E8EE';
      context.strokeRect(x, y, columnWidth, height);
      context.fillStyle = '#0A2540';
      lines.slice(start, start + count).forEach((line, lineIndex) => {
        context.fillText(line, x + CELL_PADDING, y + CELL_PADDING + 21 + lineIndex * LINE_HEIGHT);
      });
    });
    y += height;
  }

  function startPage() {
    pageNumber++;
    context.fillStyle = '#FFFFFF';
    context.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    context.fillStyle = '#0A2540';
    context.font = `600 32px ${font}`;
    const titleLines = wrapText(context, title, PAGE_WIDTH - MARGIN * 2);
    titleLines.forEach((line, index) => context.fillText(line, MARGIN, MARGIN + 32 + index * 40));
    y = MARGIN + titleLines.length * 40;
    context.font = `400 18px ${font}`;
    context.fillStyle = '#64748B';
    context.fillText(`Gerado em ${generatedAt} · ${rows.length - 1} computador(es)`, MARGIN, y + 28);
    context.fillText(`Página ${pageNumber}`, MARGIN, PAGE_HEIGHT - 30);
    y += 54;
    context.font = `600 20px ${font}`;
    const headers = rows[0].map(value => wrapText(context, String(value), columnWidth - CELL_PADDING * 2));
    drawCells(headers, 0, Math.max(...headers.map(lines => lines.length)), true);
    dataStartY = y;
  }

  async function finishPage() {
    const jpeg = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Falha ao renderizar o PDF.')), 'image/jpeg', 0.95);
    });
    pages.push(new Uint8Array(await jpeg.arrayBuffer()));
  }

  startPage();
  for (const values of rows.slice(1)) {
    context.font = `400 20px ${font}`;
    const cells = rows[0].map((_, index) => wrapText(context, String(values[index] ?? ''), columnWidth - CELL_PADDING * 2));
    const lineCount = Math.max(...cells.map(lines => lines.length));
    let lineIndex = 0;
    while (lineIndex < lineCount) {
      const available = Math.floor((TABLE_BOTTOM - y - CELL_PADDING * 2) / LINE_HEIGHT);
      const remaining = lineCount - lineIndex;
      // Mantém registros comuns inteiros e permite continuar textos maiores que uma página.
      if (available < 1 || (lineIndex === 0 && remaining > available && y > dataStartY)) {
        await finishPage();
        startPage();
        continue;
      }
      const count = Math.min(available, remaining);
      drawCells(cells, lineIndex, count);
      lineIndex += count;
    }
  }
  await finishPage();
  return assemblePdf(pages);
}

export async function downloadTablePdf(title: string, fileName: string, rows: (string | number)[][]) {
  const blob = await createTablePdf(title, rows);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${fileName}.pdf`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}
