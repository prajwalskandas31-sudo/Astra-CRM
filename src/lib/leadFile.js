import * as XLSX from 'xlsx';

/**
 * Lead Bulk Upload files: .csv, .xlsx, .xls (and .xl / .xlxs, names people really type) all go through the
 * same reader, so every format behaves the same way every time.
 *
 * The result is CSV text for the review box: one lead per line, cells quoted when they hold a comma or quote,
 * no byte-order mark, no blank lines. parseCsvLine reads it back, quotes included.
 */
export const LEAD_FILE_EXTENSIONS = ['.csv', '.xlsx', '.xls', '.xl', '.xlxs'];
export const LEAD_FILE_ACCEPT = [
  ...LEAD_FILE_EXTENSIONS,
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
].join(',');

export const isLeadFile = (name) => LEAD_FILE_EXTENSIONS.some(ext => String(name || '').toLowerCase().endsWith(ext));

const quote = (cell) => {
  const text = String(cell ?? '').replace(/\r?\n/g, ' ').trim();
  return /[",]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Rows of cells -> CSV text (blank rows dropped). */
export const rowsToCsv = (rows) => rows
  .map(r => (Array.isArray(r) ? r : []).map(quote))
  .filter(cells => cells.some(c => c !== ''))
  .map(cells => cells.join(','))
  .join('\n');

/** One CSV line -> trimmed cells, honouring "quoted, cells" and "" escapes. */
export const parseCsvLine = (line) => {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  const text = String(line || '').replace(/^﻿/, '').replace(/\r$/, '');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { cells.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
};

/** A header cell as compared with CONTACT NAME / CONTACT NUMBER / LANGUAGE. */
export const normalizeHeader = (cell) => String(cell || '').replace(/^﻿/, '').replace(/\s+/g, ' ').trim().toUpperCase();

const readBuffer = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(new Error('The file could not be read. Close it in Excel (or any other program) and try again.'));
  reader.readAsArrayBuffer(file);
});

/**
 * Reads a lead file into CSV text. CSV is parsed as plain text (phone numbers keep their leading zeros and
 * "+91"); Excel cells are taken as displayed, so a phone stored as a number is not turned into 9.88E+09.
 */
export const readLeadFile = async (file) => {
  if (!file) throw new Error('No file chosen.');
  if (!isLeadFile(file.name)) throw new Error('Unsupported file. Upload a .csv, .xlsx or .xls file.');
  const buffer = await readBuffer(file);
  const isCsv = file.name.toLowerCase().endsWith('.csv');
  let rows;
  if (isCsv) {
    // UTF-8 (with or without BOM); a file that is not valid UTF-8 is read as Windows-1252, as Excel saves it
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      text = new TextDecoder('windows-1252').decode(buffer);
    }
    rows = text.replace(/^﻿/, '').split(/\r\n|\n|\r/).map(parseCsvLine);
  } else {
    let workbook;
    try {
      workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', cellDates: false });
    } catch {
      throw new Error('This is not a readable Excel file. Open it in Excel, Save As .xlsx, and upload again.');
    }
    const sheet = workbook.SheetNames[0] && workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw new Error('The workbook has no sheets.');
    rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: false });
  }
  const csv = rowsToCsv(rows);
  if (!csv.trim()) throw new Error('The file is empty.');
  return csv;
};
