'use client';

import { useEffect, useState } from 'react';
import { Play, Pause, Plus, Trash2 } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

interface Campaign {
  id: string;
  name: string;
  template: string;
  useAiRewrite?: boolean;
  aiRewritePrompt?: string | null;
  channelPriority: ('WHATSAPP' | 'TELEGRAM' | 'MAX')[];
  delayMinSec: number;
  delayMaxSec: number;
  status: 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED';
  totalCount: number;
  sentCount: number;
  failedCount: number;
  repliedCount: number;
  createdAt: string;
}

export default function CampaignsPage() {
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('{Добрый день|Здравствуйте}, {name}! ');
  const [useAiRewrite, setUseAiRewrite] = useState(false);
  const [aiRewritePrompt, setAiRewritePrompt] = useState('');
  const [cascade, setCascade] = useState<'MAX_TG_WA' | 'TG_MAX_WA' | 'TG_WA' | 'WA_TG' | 'MAX' | 'TG' | 'WA'>('MAX_TG_WA');
  const [delayMin, setDelayMin] = useState(15);
  const [delayMax, setDelayMax] = useState(45);
  const [tag, setTag] = useState('');
  const [error, setError] = useState('');

  const load = async () => {
    const list = await apiFetch<Campaign[]>('/api/campaigns');
    setCampaigns(list);
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    const sock = getSocket();
    if (!sock) return;
    const onUpdated = (updated: Campaign) => {
      setCampaigns((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    };
    sock.on('campaign:updated', onUpdated);
    return () => {
      sock.off('campaign:updated', onUpdated);
    };
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const priorityMap: Record<typeof cascade, ('TELEGRAM' | 'WHATSAPP' | 'MAX')[]> = {
      MAX_TG_WA: ['MAX', 'TELEGRAM', 'WHATSAPP'],
      TG_MAX_WA: ['TELEGRAM', 'MAX', 'WHATSAPP'],
      TG_WA: ['TELEGRAM', 'WHATSAPP'],
      WA_TG: ['WHATSAPP', 'TELEGRAM'],
      MAX: ['MAX'],
      TG: ['TELEGRAM'],
      WA: ['WHATSAPP'],
    };

    try {
      const created = await apiFetch<Campaign>('/api/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          name,
          template,
          useAiRewrite,
          aiRewritePrompt: aiRewritePrompt.trim() || undefined,
          channelPriority: priorityMap[cascade],
          delayMinSec: Number(delayMin),
          delayMaxSec: Number(delayMax),
          tag: tag.trim() || undefined,
        }),
      });
      setCampaigns((prev) => [created, ...prev]);
      setName('');
      setUseAiRewrite(false);
      setAiRewritePrompt('');
      setShowForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка создания кампании');
    }
  };

  const handleAction = async (id: string, action: 'start' | 'pause') => {
    const updated = await apiFetch<Campaign>(`/api/campaigns/${id}/${action}`, { method: 'POST' });
    setCampaigns((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
  };

  const handleDelete = async (id: string) => {
    await apiFetch(`/api/campaigns/${id}`, { method: 'DELETE' });
    setCampaigns((prev) => prev.filter((c) => c.id !== id));
  };

  return (
    <AppShell>
      <div className="flex h-full flex-col overflow-auto p-6">
        <div className="mb-5 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold text-white">Каскадные рассылки</h1>
            <p className="text-xs text-slate-400">
              Автоматическая отправка по приоритету каналов (MAX / Telegram / WhatsApp), со спинтаксом и защитными паузами
            </p>
          </div>
          <button
            onClick={() => setShowForm((v) => !v)}
            className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" />
            Новая рассылка
          </button>
        </div>

        {showForm && (
          <form
            onSubmit={handleCreate}
            className="mb-6 rounded-2xl border border-slate-800 bg-[#0d1321] p-5 space-y-4"
          >
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Название кампании</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Напоминание клиентам — декабрь"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Каскад каналов</label>
                <select
                  value={cascade}
                  onChange={(e) => setCascade(e.target.value as typeof cascade)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white outline-none"
                >
                  <option value="MAX_TG_WA">MAX → Telegram → WhatsApp</option>
                  <option value="TG_MAX_WA">Telegram → MAX → WhatsApp</option>
                  <option value="TG_WA">Telegram → WhatsApp</option>
                  <option value="WA_TG">WhatsApp → Telegram</option>
                  <option value="MAX">Только MAX</option>
                  <option value="TG">Только Telegram</option>
                  <option value="WA">Только WhatsApp</option>
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs text-slate-400">
                Текст сообщения (поддерживает <code className="text-indigo-300">{'{name}'}</code> и спинтакс{' '}
                <code className="text-indigo-300">{'{Привет|Добрый день}'}</code>)
              </label>
              <textarea
                rows={4}
                required
                value={template}
                onChange={(e) => setTemplate(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>

            <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-3.5 space-y-2.5">
              <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-indigo-200">
                <input
                  type="checkbox"
                  checked={useAiRewrite}
                  onChange={(e) => setUseAiRewrite(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950"
                />
                ✨ Уникализировать текст для каждого клиента через AI (защита от антиспама)
              </label>
              {useAiRewrite && (
                <input
                  value={aiRewritePrompt}
                  onChange={(e) => setAiRewritePrompt(e.target.value)}
                  placeholder="Доп. инструкция для AI (опционально, иначе используется из раздела AI-ассистент)"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                />
              )}
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Мин. пауза (сек)</label>
                <input
                  type="number"
                  min={1}
                  value={delayMin}
                  onChange={(e) => setDelayMin(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Макс. пауза (сек)</label>
                <input
                  type="number"
                  min={1}
                  value={delayMax}
                  onChange={(e) => setDelayMax(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Тег сегмента (пусто = вся база)</label>
                <input
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  placeholder="vip"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-300">
                {error}
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500"
              >
                Создать кампанию
              </button>
            </div>
          </form>
        )}

        <div className="grid gap-4">
          {campaigns.length === 0 && (
            <div className="rounded-2xl border border-slate-800 bg-[#0d1321] p-10 text-center text-sm text-slate-500">
              Кампаний пока нет. Создайте первую рассылку.
            </div>
          )}
          {campaigns.map((c) => {
            const done = c.sentCount + c.failedCount;
            const pct = c.totalCount > 0 ? Math.min(100, Math.round((done / c.totalCount) * 100)) : 0;
            return (
              <div
                key={c.id}
                className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <h2 className="text-base font-semibold text-white">{c.name}</h2>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                          c.status === 'RUNNING'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : c.status === 'COMPLETED'
                              ? 'bg-indigo-500/20 text-indigo-300'
                              : 'bg-slate-800 text-slate-300'
                        }`}
                      >
                        {c.status}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-slate-400">
                      Каскад: {c.channelPriority.join(' → ')} · Пауза: {c.delayMinSec}–{c.delayMaxSec}с
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {c.status !== 'RUNNING' && c.status !== 'COMPLETED' && (
                      <button
                        onClick={() => handleAction(c.id, 'start')}
                        className="flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500"
                      >
                        <Play className="h-3.5 w-3.5" /> Запустить
                      </button>
                    )}
                    {c.status === 'RUNNING' && (
                      <button
                        onClick={() => handleAction(c.id, 'pause')}
                        className="flex items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-amber-500"
                      >
                        <Pause className="h-3.5 w-3.5" /> Пауза
                      </button>
                    )}
                    <button
                      onClick={() => handleDelete(c.id)}
                      className="rounded-xl p-2 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full bg-indigo-500 transition-all" style={{ width: `${pct}%` }} />
                </div>

                <div className="grid grid-cols-4 gap-2 text-center text-xs">
                  <div className="rounded-xl bg-slate-900/80 p-2.5">
                    <div className="text-slate-400">Всего</div>
                    <div className="mt-0.5 text-sm font-semibold text-white">{c.totalCount}</div>
                  </div>
                  <div className="rounded-xl bg-slate-900/80 p-2.5">
                    <div className="text-slate-400">Отправлено</div>
                    <div className="mt-0.5 text-sm font-semibold text-emerald-400">{c.sentCount}</div>
                  </div>
                  <div className="rounded-xl bg-slate-900/80 p-2.5">
                    <div className="text-slate-400">Ответили</div>
                    <div className="mt-0.5 text-sm font-semibold text-indigo-400">{c.repliedCount}</div>
                  </div>
                  <div className="rounded-xl bg-slate-900/80 p-2.5">
                    <div className="text-slate-400">Ошибки / Пропуск</div>
                    <div className="mt-0.5 text-sm font-semibold text-rose-400">{c.failedCount}</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </AppShell>
  );
}
