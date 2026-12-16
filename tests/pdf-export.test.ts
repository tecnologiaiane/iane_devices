import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTablePdf } from '../src/utils/downloadTablePdf';

test('PDF exports native text with embedded fonts across multiple pages', async () => {
  const [regular, semibold] = await Promise.all([
    readFile(new URL('../src/assets/fonts/IBMPlexSans-Regular.ttf', import.meta.url)),
    readFile(new URL('../src/assets/fonts/IBMPlexSans-SemiBold.ttf', import.meta.url)),
  ]);
  const rows = [
    ['ID OCS', 'Computador', 'Sistema operacional', 'IP'],
    ...Array.from({length: 60}, (_, index) => [
      String(index + 1), `PC-Manutenção-${index + 1}`, 'Windows 11 — versão corporativa', `192.0.2.${index + 1}`,
    ]),
  ];
  const fonts = {regular: regular.toString('base64'), semibold: semibold.toString('base64')};
  const blob = await createTablePdf('Computadores — Inventário OCS', rows, fonts);
  const data = Buffer.from(await blob.arrayBuffer()).toString('latin1');
  assert.equal(blob.type, 'application/pdf');
  assert.ok(data.startsWith('%PDF-'));
  assert.ok(data.includes('/ToUnicode'), 'The PDF needs a mapping for text extraction and search.');
  assert.ok(data.includes('/FontFile2'), 'The PDF needs the actual font embedded.');
  assert.ok(!data.includes('/Subtype /Image'), 'Table content must be text.');
  assert.ok((data.match(/\/Type \/Page\b/g) || []).length > 1);
  await assert.rejects(createTablePdf('Inválido', [], fonts), /precisa de colunas/);
});
