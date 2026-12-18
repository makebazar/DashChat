'use client';

import { useEffect, useState } from 'react';
import { BellRing, Send, CheckCircle2, Trash2, Loader2, Sparkles } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

interface Escalation {
  id: string;
  status: 'PENDING' | 'ANSWERED' | 'DISMISSED';
  clientMessage: string;
  questionForManager: string;
  managerAnswer: string | null;
  aiFinalReply: string | null;
  createdAt: string;
  answeredAt: string | null;
  conversation: {
    id: string;
    channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
    contact: { id: string; phone: string; name: string | null };
    account: { id: string; label: string; channel: string };
  };
}

export default function EscalationsPage() {
  const [items, setItems] = useState<Escalation[]>([]);
  const [filter, setFilter] = useState<'PENDING' | 'ANSWERED' | 'ALL'>('PENDING');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const load = async () => {
    const qs = filter !== 'ALL' ? `?status=${filter}` : '';
    const list = await apiFetch<Escalation[]>(`/api/ai/escalations${qs}`);
    setItems(list);
  };

  useEffect(() => {
    load();
  }, [filter]);

  useEffect(() => {
    const sock = getSocket();
    if (!sock) return;
    const onNew = (esc: Escalation) => {
      setItems((prev) => [esc, ...prev.filter((i) => i.id !== esc.id)]);
    };
    const onUpdated = (esc: Escalation) => {
      setItems((prev) =>
        filter === 'PENDING'
          ? prev.filter((i) => i.id !== esc.id)
          : prev.map((i) => (i.id === esc.id ? esc : i))
      );
    };
    const onDeleted = ({ id }: { id: string }) => {
      setItems((prev) => prev.filter((i) => i.id !== id));
    };
    sock.on('escalation:new', onNew);
    sock.on('escalation:updated', onUpdated);
    sock.on('escalation:deleted', onDeleted);
    return () => {
      sock.off('escalation:new', onNew);
      sock.off('escalation:updated', onUpdated);
      sock.off('escalation:deleted', onDeleted);
    };
  }, [filter]);

  const handleAnswer = async (id: string) => {
    const text = (answers[id] || '').trim();
    if (!text || sendingId) return;
    setSendingId(id);
    try {
      const updated = await apiFetch<Escalation>(`/api/ai/escalations/${id}/answer`, {
        method: 'POST',
        body: JSON.stringify({ managerAnswer: text }),
      });
      setAnswers((prev) => ({ ...prev, [id]: '' }));
      setItems((prev) =>
        filter === 'PENDING'
          ? prev.filter((i) => i.id !== id)
          : prev.map((i) => (i.id === id ? updated : i))
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Ошибка отправки ответа');
    } finally {
      setSendingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await apiFetch(`/api/ai/escalations/${id}`, { method: 'DELETE' });
      setItems((prev) => prev.filter((i) => i.id !== id));
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Ошибка удаления уточнения');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <AppShell>
      <div className="flex h-full flex-col overflow-auto p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-xl font-semibold text-white">
              <BellRing className="h-5 w-5 text-amber-400" />
              Уточнения AI (Вопросы менеджеру)
            </h1>
            <p className="text-xs text-slate-400">
              Когда клиент спрашивает то, чего нет в базе (например, свободное время записи), AI обещает уточнить и
              присылает вопрос сюда. Напишите короткий ответ — AI красиво сформулирует и сама ответит клиенту.
            </p>
          </div>
          <div className="flex gap-1.5 text-xs">
            {(
              [
                ['PENDING', 'Ждут ответа'],
                ['ANSWERED', 'Отвечено'],
                ['ALL', 'Все'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                onClick={() => setFilter(val)}
                className={`rounded-lg px-3 py-1.5 font-medium transition ${
                  filter === val
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-800/70 text-slate-400 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid gap-4">
          {items.length === 0 && (
            <div className="rounded-2xl border border-slate-800 bg-[#0d1321] p-12 text-center text-sm text-slate-500">
              {filter === 'PENDING'
                ? 'Сейчас нет открытых вопросов от AI-ассистента.'
                : 'История уточнений пока пуста.'}
            </div>
          )}

          {items.map((esc) => {
            const ch = esc.conversation.channel;
            return (
              <div
                key={esc.id}
                className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded px-2 py-0.5 text-[11px] font-bold ${
                        ch === 'WHATSAPP'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : ch === 'TELEGRAM'
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-purple-500/20 text-purple-300'
                      }`}
                    >
                      {ch}
                    </span>
                    <span className="text-sm font-semibold text-white">
                      {esc.conversation.contact.name || esc.conversation.contact.phone}
                    </span>
                    <span className="font-mono text-xs text-slate-400">
                      {esc.conversation.contact.phone}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-slate-500">
                    <span>
                      {new Date(esc.createdAt).toLocaleString('ru-RU', {
                        day: '2-digit',
                        month: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    <button
                      onClick={() => handleDelete(esc.id)}
                      disabled={deletingId === esc.id}
                      title="Удалить уточнение"
                      className="rounded-lg p-1 text-slate-500 hover:bg-slate-800 hover:text-rose-400 disabled:opacity-50"
                    >
                      {deletingId === esc.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                    <div className="mb-1 text-[11px] font-medium text-slate-400">
                      Сообщение клиента:
                    </div>
                    <div className="text-xs text-slate-200 whitespace-pre-wrap">
                      {esc.clientMessage}
                    </div>
                  </div>
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
                    <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-amber-300">
                      <Sparkles className="h-3 w-3" /> Что AI просит уточнить:
                    </div>
                    <div className="text-xs text-amber-100">{esc.questionForManager}</div>
                  </div>
                </div>

                {esc.status === 'PENDING' ? (
                  <div className="flex gap-2">
                    <input
                      value={answers[esc.id] || ''}
                      onChange={(e) => setAnswers((p) => ({ ...p, [esc.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAnswer(esc.id);
                        }
                      }}
                      placeholder="Напишите короткий ответ для AI (например: «Завтра в 14:00 занято, свободно в 16:30»)..."
                      className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-500"
                    />
                    <button
                      onClick={() => handleAnswer(esc.id)}
                      disabled={sendingId === esc.id || !(answers[esc.id] || '').trim()}
                      className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {sendingId === esc.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Send className="h-4 w-4" />
                      )}
                      Передать AI → клиенту
                    </button>
                  </div>
                ) : esc.status === 'DISMISSED' ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3 text-xs text-slate-400">
                    Закрыто без ответа AI
                  </div>
                ) : (
                  <div className="space-y-2 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs">
                    <div className="flex items-center gap-1.5 font-medium text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Ответ менеджера: <span className="text-slate-200 font-normal">{esc.managerAnswer}</span>
                    </div>
                    {esc.aiFinalReply && (
                      <div className="text-slate-300">
                        <span className="text-indigo-300 font-medium">AI отправила клиенту: </span>
                        {esc.aiFinalReply}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </AppShell>
  );
}
