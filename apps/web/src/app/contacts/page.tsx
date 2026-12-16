'use client';

import { useEffect, useState } from 'react';
import { Upload, RefreshCw, Trash2, CheckCircle2, XCircle, HelpCircle } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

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
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');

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

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    const lines = importText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsed = lines.map((line) => {
      const [phone, name] = line.split(/[;,]/).map((s) => s.trim());
      return {
        phone,
        name: name || undefined,
        tags: importTag.trim() ? [importTag.trim()] : [],
      };
    });

    if (parsed.length === 0) return;

    const res = await apiFetch<{ imported: number; skipped: number }>('/api/contacts/import', {
      method: 'POST',
      body: JSON.stringify({ contacts: parsed }),
    });
    setNotice(`Импортировано: ${res.imported}, пропущено: ${res.skipped}`);
    setImportText('');
    setShowImport(false);
    loadContacts();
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
              Загрузите базу номеров и проверьте, в каких мессенджерах (WhatsApp / Telegram / MAX) доступен каждый клиент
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
            className="mb-5 rounded-2xl border border-slate-800 bg-[#0d1321] p-5 space-y-3"
          >
            <div className="text-sm font-medium text-white">
              Вставьте номера (по одному на строку, можно в формате <code className="text-indigo-300">+79991234567; Иван</code>)
            </div>
            <textarea
              rows={5}
              required
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder={'+79991112233; Иван Петров\n89994445566; Анна'}
              className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
            />
            <div className="flex items-center gap-3">
              <input
                value={importTag}
                onChange={(e) => setImportTag(e.target.value)}
                placeholder="Тег сегмента (опционально, например: vip)"
                className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none"
              />
              <button
                type="submit"
                className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500"
              >
                Загрузить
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
