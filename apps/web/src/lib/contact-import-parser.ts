import * as XLSX from 'xlsx';

export interface ParsedImportContact {
  phone: string;
  name?: string;
  tags?: string[];
  notes?: string;
}

export interface FileParseSummary {
  fileName: string;
  format: string;
  contacts: ParsedImportContact[];
}

const PHONE_HEADERS = [
  'phone',
  'tel',
  'telephone',
  'mobile',
  'cell',
  'whatsapp',
  'telegram',
  'contact',
  'number',
  'телефон',
  'тел',
  'номер',
  'мобильный',
  'сотовый',
  'контакт',
  'ватсап',
  'телеграм',
];

const NAME_HEADERS = [
  'name',
  'fullname',
  'full_name',
  'firstname',
  'first_name',
  'client',
  'customer',
  'guest',
  'fio',
  'имя',
  'фио',
  'клиент',
  'гость',
  'фамилия',
  'контактное лицо',
  'пользователь',
];

const LAST_NAME_HEADERS = ['lastname', 'last_name', 'surname', 'фамилия'];
const TAG_HEADERS = ['tag', 'tags', 'segment', 'group', 'category', 'тег', 'теги', 'сегмент', 'группа', 'категория'];
const NOTE_HEADERS = ['note', 'notes', 'comment', 'comments', 'info', 'description', 'заметка', 'заметки', 'комментарий', 'описание', 'примечание'];

/**
 * Normalizes a phone candidate to +<digits> (10..15 digits).
 * Russian 10-digit (9xxxxxxxxx) -> +79xxxxxxxxx, 11-digit starting with 8 -> +7...
 */
export function extractNormalizedPhone(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let str = String(raw).trim();
  if (!str) return null;

  // Handle Excel scientific notation like 7.9991234567E+10
  if (/^\d+(?:\.\d+)?[eE]\+\d+$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num)) str = Math.round(num).toString();
  }

  // Strip trailing ".0" from numeric Excel cells
  str = str.replace(/\.0+$/, '');

  // If string contains letters that look like a date/ID with few digits, reject early
  const digits = str.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;

  // Reject obvious dates like 202601011200 or timestamps
  if (/^\d{4}[-/.]\d{2}[-/.]\d{2}/.test(str)) return null;

  if (digits.length === 10 && digits.startsWith('9')) {
    return `+7${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('8')) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 11 && digits.startsWith('7')) {
    return `+${digits}`;
  }
  return `+${digits}`;
}

function cleanName(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const s = String(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length < 2 || s.length > 120) return undefined;
  // Don't treat pure numbers, emails, URLs, or dates as names
  if (/^[\d\s+\-().,/:]+$/.test(s)) return undefined;
  if (/^https?:\/\//i.test(s) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return undefined;
  return s;
}

function cleanTags(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[;,|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function cleanNotes(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  return s.slice(0, 2000);
}

function matchHeader(header: string, list: string[]): boolean {
  const h = header.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  return list.some((k) => h === k || h.includes(k));
}

function parseRowsMatrix(rows: unknown[][]): ParsedImportContact[] {
  if (!rows || rows.length === 0) return [];

  // Check if first non-empty row looks like headers
  let headerRowIdx = -1;
  let phoneCol = -1;
  let nameCol = -1;
  let lastNameCol = -1;
  let tagCol = -1;
  let noteCol = -1;

  for (let i = 0; i < Math.min(rows.length, 5); i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const cells = row.map((c) => String(c ?? '').trim());
    const foundPhone = cells.findIndex((c) => c && matchHeader(c, PHONE_HEADERS));
    const foundName = cells.findIndex((c) => c && matchHeader(c, NAME_HEADERS));
    if (foundPhone !== -1 || foundName !== -1) {
      headerRowIdx = i;
      phoneCol = foundPhone;
      nameCol = foundName;
      lastNameCol = cells.findIndex((c, idx) => idx !== nameCol && c && matchHeader(c, LAST_NAME_HEADERS));
      tagCol = cells.findIndex((c) => c && matchHeader(c, TAG_HEADERS));
      noteCol = cells.findIndex((c) => c && matchHeader(c, NOTE_HEADERS));
      break;
    }
  }

  const startIdx = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;
  const result: ParsedImportContact[] = [];

  for (let i = startIdx; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length === 0) continue;

    let phone: string | null = null;
    let usedPhoneCol = -1;

    if (phoneCol >= 0 && phoneCol < row.length) {
      phone = extractNormalizedPhone(row[phoneCol]);
      if (phone) usedPhoneCol = phoneCol;
    }

    // Fallback: scan all cells in row for a phone number
    if (!phone) {
      for (let c = 0; c < row.length; c++) {
        const candidate = extractNormalizedPhone(row[c]);
        if (candidate) {
          phone = candidate;
          usedPhoneCol = c;
          break;
        }
      }
    }

    if (!phone) continue;

    let name: string | undefined;
    if (nameCol >= 0 && nameCol !== usedPhoneCol && nameCol < row.length) {
      const first = cleanName(row[nameCol]);
      const last =
        lastNameCol >= 0 && lastNameCol !== usedPhoneCol && lastNameCol < row.length
          ? cleanName(row[lastNameCol])
          : undefined;
      name = [first, last].filter(Boolean).join(' ') || undefined;
    }

    // Fallback: pick first clean non-phone text cell as name
    if (!name) {
      for (let c = 0; c < row.length; c++) {
        if (c === usedPhoneCol || c === tagCol || c === noteCol) continue;
        const cand = cleanName(row[c]);
        if (cand) {
          name = cand;
          break;
        }
      }
    }

    const tags = tagCol >= 0 && tagCol < row.length ? cleanTags(row[tagCol]) : undefined;
    const notes = noteCol >= 0 && noteCol < row.length ? cleanNotes(row[noteCol]) : undefined;

    result.push({
      phone,
      ...(name ? { name } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(notes ? { notes } : {}),
    });
  }

  return result;
}

function decodeTextBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  // Check UTF-16 BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  // Try strict UTF-8 first; if invalid bytes (e.g. Russian Excel CP1251 CSV), fall back to windows-1251
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1251').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

function parseVCard(text: string): ParsedImportContact[] {
  const cards = text.split(/BEGIN:VCARD/i).slice(1);
  const out: ParsedImportContact[] = [];
  for (const card of cards) {
    const lines = card.replace(/\r\n[ \t]/g, '').split(/\r?\n/);
    let name: string | undefined;
    const phones: string[] = [];
    let notes: string | undefined;

    for (const line of lines) {
      if (/^FN[;:]/i.test(line)) {
        const val = line.slice(line.indexOf(':') + 1).trim();
        name = cleanName(val) || name;
      } else if (/^N[;:]/i.test(line) && !name) {
        const val = line
          .slice(line.indexOf(':') + 1)
          .split(';')
          .map((s) => s.trim())
          .filter(Boolean)
          .join(' ');
        name = cleanName(val) || name;
      } else if (/^TEL[;:]/i.test(line)) {
        const val = line.slice(line.indexOf(':') + 1).trim();
        const p = extractNormalizedPhone(val);
        if (p) phones.push(p);
      } else if (/^NOTE[;:]/i.test(line)) {
        notes = cleanNotes(line.slice(line.indexOf(':') + 1));
      }
    }

    for (const phone of phones) {
      out.push({ phone, ...(name ? { name } : {}), ...(notes ? { notes } : {}) });
    }
  }
  return out;
}

function extractFromJsonValue(data: unknown): ParsedImportContact[] {
  let items: unknown[] = [];
  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const arrKey = Object.keys(obj).find((k) => Array.isArray(obj[k]));
    if (arrKey) {
      items = obj[arrKey] as unknown[];
    } else {
      items = [obj];
    }
  }

  const out: ParsedImportContact[] = [];
  for (const item of items) {
    if (typeof item === 'string' || typeof item === 'number') {
      const p = extractNormalizedPhone(item);
      if (p) out.push({ phone: p });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const entries = Object.entries(rec);

    let phone: string | null = null;
    let phoneKey = '';
    for (const [k, v] of entries) {
      if (matchHeader(k, PHONE_HEADERS)) {
        const p = extractNormalizedPhone(v);
        if (p) {
          phone = p;
          phoneKey = k;
          break;
        }
      }
    }
    if (!phone) {
      for (const [k, v] of entries) {
        const p = extractNormalizedPhone(v);
        if (p) {
          phone = p;
          phoneKey = k;
          break;
        }
      }
    }
    if (!phone) continue;

    let name: string | undefined;
    let tags: string[] = [];
    let notes: string | undefined;

    for (const [k, v] of entries) {
      if (k === phoneKey) continue;
      if (!name && matchHeader(k, NAME_HEADERS)) {
        name = cleanName(v);
      } else if (matchHeader(k, TAG_HEADERS)) {
        tags = cleanTags(v);
      } else if (!notes && matchHeader(k, NOTE_HEADERS)) {
        notes = cleanNotes(v);
      }
    }

    out.push({
      phone,
      ...(name ? { name } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(notes ? { notes } : {}),
    });
  }
  return out;
}

function parseDelimitedOrFreeText(text: string): ParsedImportContact[] {
  const cleanText = text.replace(/^\uFEFF/, '');
  const lines = cleanText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  // Detect dominant delimiter (;, \t, |, ,)
  const sample = lines.slice(0, 20);
  const delimiters = [';', '\t', '|', ','];
  let bestDelim = '';
  let bestScore = 0;
  for (const d of delimiters) {
    const score = sample.filter((l) => l.includes(d)).length;
    if (score > bestScore) {
      bestScore = score;
      bestDelim = d;
    }
  }

  if (bestDelim && bestScore >= Math.max(1, Math.floor(sample.length * 0.4))) {
    const rows = lines.map((line) => {
      // Respect simple CSV quotes
      const cells: string[] = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === bestDelim && !inQuotes) {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      cells.push(cur.trim());
      return cells;
    });
    const fromTable = parseRowsMatrix(rows);
    if (fromTable.length > 0) return fromTable;
  }

  // Free-form text extraction: find phone numbers line by line (supports arbitrary logs, XML, HTML, docs)
  const stripped = cleanText.replace(/<[^>]+>/g, ' ');
  const out: ParsedImportContact[] = [];
  const phoneRegex = /(?:\+?\d[\d\s\-().]{8,18}\d)/g;

  for (const line of stripped.split(/\r?\n/)) {
    const matches = line.match(phoneRegex);
    if (!matches) continue;
    for (const rawMatch of matches) {
      const phone = extractNormalizedPhone(rawMatch);
      if (!phone) continue;
      // Extract remaining text on the same line as potential name
      const remainder = line
        .replace(rawMatch, ' ')
        .replace(/[;,|\t:]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const name = matches.length === 1 ? cleanName(remainder) : undefined;
      out.push({ phone, ...(name ? { name } : {}) });
    }
  }

  return out;
}

export function deduplicateContacts(
  contacts: ParsedImportContact[],
  extraTags: string[] = []
): ParsedImportContact[] {
  const map = new Map<string, ParsedImportContact>();
  for (const c of contacts) {
    const phone = extractNormalizedPhone(c.phone);
    if (!phone) continue;
    const prev = map.get(phone);
    const mergedTags = Array.from(
      new Set([...(prev?.tags || []), ...(c.tags || []), ...extraTags].filter(Boolean))
    );
    map.set(phone, {
      phone,
      name: prev?.name || c.name,
      ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
      notes: prev?.notes || c.notes,
    });
  }
  return Array.from(map.values());
}

export function parseRawImportText(text: string): ParsedImportContact[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (/BEGIN:VCARD/i.test(trimmed)) {
    return deduplicateContacts(parseVCard(trimmed));
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const fromJson = extractFromJsonValue(parsed);
      if (fromJson.length > 0) return deduplicateContacts(fromJson);
    } catch {
      // Not valid JSON, continue to delimited/free text
    }
  }
  return deduplicateContacts(parseDelimitedOrFreeText(trimmed));
}

export async function parseAnyImportFile(file: File): Promise<FileParseSummary> {
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const buffer = await file.arrayBuffer();

  // 1. Spreadsheet formats (Excel, ODS, Numbers, DBF, etc.)
  const spreadsheetExts = ['xlsx', 'xls', 'xlsm', 'xlsb', 'ods', 'dbf', 'dif', 'slk', 'numbers'];
  const isZipMagic =
    buffer.byteLength >= 4 &&
    new Uint8Array(buffer, 0, 2)[0] === 0x50 &&
    new Uint8Array(buffer, 0, 2)[1] === 0x4b;

  if (spreadsheetExts.includes(ext)) {
    try {
      const wb = XLSX.read(buffer, { type: 'array' });
      const all: ParsedImportContact[] = [];
      for (const sheetName of wb.SheetNames) {
        const sheet = wb.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false });
        all.push(...parseRowsMatrix(rows));
      }
      return {
        fileName: file.name,
        format: ext.toUpperCase(),
        contacts: deduplicateContacts(all),
      };
    } catch {
      // Fallback below
    }
  }

  // 2. Decode as text (handles UTF-8, UTF-16, Windows-1251)
  const text = decodeTextBuffer(buffer);

  // 3. vCard (.vcf / .vcard)
  if (ext === 'vcf' || ext === 'vcard' || /BEGIN:VCARD/i.test(text)) {
    return {
      fileName: file.name,
      format: 'vCard',
      contacts: deduplicateContacts(parseVCard(text)),
    };
  }

  // 4. JSON / JSONL / NDJSON
  if (ext === 'json' || ext === 'jsonl' || ext === 'ndjson') {
    try {
      const parsed = JSON.parse(text);
      return {
        fileName: file.name,
        format: 'JSON',
        contacts: deduplicateContacts(extractFromJsonValue(parsed)),
      };
    } catch {
      // Try JSONL (line-by-line JSON)
      const items: unknown[] = [];
      for (const line of text.split(/\r?\n/)) {
        const l = line.trim();
        if (!l) continue;
        try {
          items.push(JSON.parse(l));
        } catch {
          // skip
        }
      }
      if (items.length > 0) {
        return {
          fileName: file.name,
          format: 'JSONL',
          contacts: deduplicateContacts(extractFromJsonValue(items)),
        };
      }
    }
  }

  // 5. HTML tables (e.g. exported HTML reports from CRM/1C)
  if (ext === 'html' || ext === 'htm' || /<table[\s>]/i.test(text)) {
    try {
      const wb = XLSX.read(text, { type: 'string' });
      const all: ParsedImportContact[] = [];
      for (const sheetName of wb.SheetNames) {
        const sheet = wb.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false });
        all.push(...parseRowsMatrix(rows));
      }
      if (all.length > 0) {
        return {
          fileName: file.name,
          format: 'HTML',
          contacts: deduplicateContacts(all),
        };
      }
    } catch {
      // Fallback to text extraction
    }
  }

  // 6. Unknown ZIP-based file (e.g. renamed xlsx or docx) — try SheetJS first
  if (isZipMagic && !spreadsheetExts.includes(ext)) {
    try {
      const wb = XLSX.read(buffer, { type: 'array' });
      const all: ParsedImportContact[] = [];
      for (const sheetName of wb.SheetNames) {
        const sheet = wb.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false });
        all.push(...parseRowsMatrix(rows));
      }
      if (all.length > 0) {
        return {
          fileName: file.name,
          format: ext ? ext.toUpperCase() : 'Таблица',
          contacts: deduplicateContacts(all),
        };
      }
    } catch {
      // Fallback to text regex scan
    }
  }

  // 7. CSV / TSV / TXT / XML / Markdown / Any arbitrary file
  const contacts = parseDelimitedOrFreeText(text);
  return {
    fileName: file.name,
    format: ext ? ext.toUpperCase() : 'TEXT',
    contacts: deduplicateContacts(contacts),
  };
}
