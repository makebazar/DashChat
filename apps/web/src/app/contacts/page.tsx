'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Upload,
  RefreshCw,
  Trash2,
  CheckCircle2,
  XCircle,
  HelpCircle,
  FileSpreadsheet,
  X,
  Loader2,
} from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';
import {
  deduplicateContacts,
  parseAnyImportFile,
  parseRawImportText,
  type FileParseSummary,
} from '@/lib/contact-import-parser';

interface Contact {
  id: string;
  phone: string;
  name: string | null;
  tags: string[];
  hasWhatsApp: boolean | null;
  hasTelegram: boolean | null;
  hasMax: boolean | null;
  tgUsername: string | null;
  checkedAt: string | null;
}

export default function ContactsPage() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState('');
  const [importTag, setImportTag] = useState('');
  const [parsedFiles, setParsedFiles] = useState<FileParseSummary[]>([]);
  const [parsingFiles, setParsingFiles] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadContacts = async () => {
    const list = await apiFetch<Contact[]>('/api/contacts');
    setContacts(list);
  };

  useEffect(() => {
    loadContacts();
  }, []);

  useEffect(() => {
    const sock = getSocket();
    if (!sock) return;
    const onUpdated = (updated: Contact) => {
      setContacts((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    };
    sock.on('contact:updated', onUpdated);
    return () => {
      sock.off('contact:updated', onUpdated);
    };
  }, []);

  const handleFilesSelected = async (fileList: FileList | File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    setParsingFiles(true);
    setNotice('');
    try {
      const files = Array.from(fileList);
      const results: FileParseSummary[] = [];
      for (const file of files) {
        const parsed = await parseAnyImportFile(file);
        results.push(parsed);
      }
      setParsedFiles((prev) => [...prev, ...results]);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Ошибка чтения файла');
    } finally {
      setParsingFiles(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const combinedToImport = useMemo(() => {
    const fromFiles = parsedFiles.flatMap((f) => f.contacts);
    const fromText = importText.trim() ? parseRawImportText(importText) : [];
    const extraTags = importTag
      .split(/[;,]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    return deduplicateContacts([...fromFiles, ...fromText], extraTags);
  }, [parsedFiles, importText, importTag]);

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (combinedToImport.length === 0 || importing) return;

    setImporting(true);
    setNotice('');
    try {
      const BATCH_SIZE = 1500;
      let totalImported = 0;
      let totalSkipped = 0;

      for (let i = 0; i < combinedToImport.length; i += BATCH_SIZE) {
        const chunk = combinedToImport.slice(i, i + BATCH_SIZE);
        setImportProgress(
          `Загрузка ${Math.min(i + chunk.length, combinedToImport.length)} / ${combinedToImport.length}...`
        );
        const res = await apiFetch<{ imported: number; skipped: number }>('/api/contacts/import', {
          method: 'POST',
          body: JSON.stringify({ contacts: chunk }),
        });
        totalImported += res.imported;
        totalSkipped += res.skipped;
      }

      setNotice(`Импортировано: ${totalImported}, пропущено: ${totalSkipped}`);
      setImportText('');
      setParsedFiles([]);
      setImportProgress('');
      setShowImport(false);
      loadContacts();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Ошибка импорта базы');
    } finally {
      setImporting(false);
      setImportProgress('');
    }
  };

  const handleCheckAll = async () => {
    setChecking(true);
    setNotice('');
    try {
      const res = await apiFetch<{
        total: number;
        queued: Record<string, number>;
        fromCache: Record<string, number>;
        errors: string[];
      }>('/api/contacts/check', {
        method: 'POST',
        body: JSON.stringify({ channels: ['WHATSAPP', 'TELEGRAM', 'MAX'] }),
      });
      const errText = res.errors.length ? ` | Внимание: ${res.errors.join(', ')}` : '';
      setNotice(
        `Проверка запущена (${res.total} конт.). В очереди WA: ${res.queued.WHATSAPP || 0}, TG: ${res.queued.TELEGRAM || 0}, MAX: ${res.queued.MAX || 0}${errText}`
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Ошибка проверки');
    } finally {
      setChecking(false);
    }
  };

  const handleDelete = async (id: string) => {
    await apiFetch(`/api/contacts/${id}`, { method: 'DELETE' });
    setContacts((prev) => prev.filter((c) => c.id !== id));
  };

  const renderBadge = (val: boolean | null) => {
    if (val === true)
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" /> Есть
        </span>
      );
    if (val === false)
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs text-rose-300">
          <XCircle className="h-3.5 w-3.5" /> Нет
        </span>
      );
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-800 px-2.5 py-0.5 text-xs text-slate-400">
        <HelpCircle className="h-3.5 w-3.5" /> Не проверен
      </span>
    );
  };

  return (
    <AppShell>
      <div className="flex h-full flex-col overflow-hidden p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-white">База контактов и Чекер номеров</h1>
            <p className="text-xs text-slate-400">
              Загрузите базу из любых файлов (Excel, CSV, TXT, JSON, vCard, HTML и др.) и проверьте, в каких мессенджерах доступен клиент
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              onClick={handleCheckAll}
              disabled={checking || contacts.length === 0}
              className="flex items-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-600/20 px-4 py-2 text-sm font-medium text-indigo-200 hover:bg-indigo-600/30 disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin' : ''}`} />
              Проверить WA + TG + MAX
            </button>
            <button
              onClick={() => setShowImport((v) => !v)}
              className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
            >
              <Upload className="h-4 w-4" />
              Импорт базы
            </button>
          </div>
        </div>

        {notice && (
          <div className="mb-4 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-2.5 text-xs text-indigo-200">
            {notice}
          </div>
        )}

        {showImport && (
          <form
            onSubmit={handleImport}
            className="mb-5 rounded-2xl border border-slate-800 bg-[#0d1321] p-5 space-y-4"
          >
            {/* Universal File Dropzone (accepts ANY file format) */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                handleFilesSelected(e.dataTransfer.files);
              }}
              className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 text-center transition ${
                dragActive
                  ? 'border-indigo-400 bg-indigo-500/10'
                  : 'border-slate-700 bg-slate-900/50 hover:border-slate-600'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={(e) => handleFilesSelected(e.target.files)}
                className="hidden"
              />
              {parsingFiles ? (
                <div className="flex items-center gap-2 text-sm text-indigo-300">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  Распознаём контакты из файлов...
                </div>
              ) : (
                <>
                  <FileSpreadsheet className="mb-2 h-7 w-7 text-indigo-400" />
                  <div className="text-sm font-medium text-white">
                    Перетащите любые файлы сюда или{' '}
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="text-indigo-400 underline hover:text-indigo-300"
                    >
                      выберите на компьютере
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Поддерживаются любые форматы: Excel (.xlsx, .xls, .ods), CSV / TSV (UTF-8 и Windows-1251), TXT, JSON / JSONL, vCard (.vcf), HTML, XML и любые текстовые выгрузки
                  </p>
                </>
              )}
            </div>

            {/* Uploaded files chips */}
            {parsedFiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {parsedFiles.map((f, idx) => (
                  <span
                    key={`${f.fileName}-${idx}`}
                    className="inline-flex items-center gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-xs text-indigo-200"
                  >
                    <span className="font-medium text-white">{f.fileName}</span>
                    <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {f.format}
                    </span>
                    <span className="text-emerald-300 font-semibold">{f.contacts.length} конт.</span>
                    <button
                      type="button"
                      onClick={() => setParsedFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-slate-400 hover:text-rose-400"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Optional manual text input */}
            <div>
              <div className="mb-1.5 text-xs text-slate-400">
                Или вставьте номера/таблицу вручную (поддерживаются CSV, TSV, JSON, vCard или просто список номеров):
              </div>
              <textarea
                rows={3}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={'+79991112233; Иван Петров\n8 (999) 444-55-66, Анна'}
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>

            {/* Live Preview */}
            {combinedToImport.length > 0 && (
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-emerald-300">
                    Готово к импорту (после очистки и дедупликации): {combinedToImport.length} конт.
                  </span>
                  <span className="text-slate-500">
                    Показаны первые {Math.min(5, combinedToImport.length)}
                  </span>
                </div>
                <div className="divide-y divide-slate-800/70 text-xs">
                  {combinedToImport.slice(0, 5).map((c) => (
                    <div key={c.phone} className="flex items-center justify-between gap-3 py-1">
                      <span className="font-mono text-white">{c.phone}</span>
                      <span className="truncate text-slate-300">{c.name || '—'}</span>
                      <span className="truncate text-slate-500">
                        {c.tags?.length ? c.tags.join(', ') : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <input
                value={importTag}
                onChange={(e) => setImportTag(e.target.value)}
                placeholder="Тег сегмента (опционально, через запятую: vip, клуб)"
                className="flex-1 min-w-[220px] rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                disabled={importing || combinedToImport.length === 0}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {importing && <Loader2 className="h-4 w-4 animate-spin" />}
                {importing
                  ? importProgress || 'Загрузка...'
                  : `Загрузить${combinedToImport.length > 0 ? ` (${combinedToImport.length})` : ''}`}
              </button>
            </div>
          </form>
        )}

        <div className="flex-1 overflow-auto rounded-2xl border border-slate-800/80 bg-[#0d1321]">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-slate-900/90 text-xs uppercase text-slate-400">
              <tr>
                <th className="px-4 py-3">Телефон</th>
                <th className="px-4 py-3">Имя</th>
                <th className="px-4 py-3">Теги</th>
                <th className="px-4 py-3">WhatsApp</th>
                <th className="px-4 py-3">Telegram</th>
                <th className="px-4 py-3">MAX</th>
                <th className="px-4 py-3 text-right">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {contacts.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                    База пуста. Нажмите «Импорт базы», чтобы добавить контакты.
                  </td>
                </tr>
              )}
              {contacts.map((c) => (
                <tr key={c.id} className="hover:bg-slate-800/30">
                  <td className="px-4 py-3 font-mono text-xs text-white">{c.phone}</td>
                  <td className="px-4 py-3 text-slate-200">{c.name || '—'}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {c.tags.map((t) => (
                        <span key={t} className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                          {t}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-3">{renderBadge(c.hasWhatsApp)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      {renderBadge(c.hasTelegram)}
                      {c.tgUsername && <span className="text-xs text-sky-400">@{c.tgUsername}</span>}
                    </div>
                  </td>
                  <td className="px-4 py-3">{renderBadge(c.hasMax)}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => handleDelete(c.id)}
                      className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AppShell>
  );
}
