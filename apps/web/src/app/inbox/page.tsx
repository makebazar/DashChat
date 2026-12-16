'use client';

import { useEffect, useRef, useState } from 'react';
import { Send, Check, CheckCheck, AlertCircle, Clock } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

interface Conversation {
  id: string;
  channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
  status: 'OPEN' | 'IN_PROGRESS' | 'CLOSED';
  unreadCount: number;
  lastMessage: string | null;
  lastMessageAt: string;
  contact: { id: string; phone: string; name: string | null };
  account: { id: string; label: string; channel: string; phone: string | null };
}

interface Message {
  id: string;
  conversationId: string;
  direction: 'INCOMING' | 'OUTGOING';
  body: string;
  status: 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
  error?: string | null;
  createdAt: string;
}

export default function InboxPage() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [filterChannel, setFilterChannel] = useState<string>('ALL');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const selected = conversations.find((c) => c.id === selectedId) || null;

  const loadConversations = async () => {
    const qs = filterChannel !== 'ALL' ? `?channel=${filterChannel}` : '';
    const list = await apiFetch<Conversation[]>(`/api/conversations${qs}`);
    setConversations(list);
  };

  useEffect(() => {
    loadConversations();
  }, [filterChannel]);

  useEffect(() => {
    if (!selectedId) {
      setMessages([]);
      return;
    }
    apiFetch<Message[]>(`/api/conversations/${selectedId}/messages`).then((msgs) => {
      setMessages(msgs);
      setConversations((prev) =>
        prev.map((c) => (c.id === selectedId ? { ...c, unreadCount: 0 } : c))
      );
      setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    });
  }, [selectedId]);

  useEffect(() => {
    const sock = getSocket();
    if (!sock) return;

    const onMessageNew = ({
      conversation,
      message,
    }: {
      conversation: Conversation;
      message: Message;
    }) => {
      setConversations((prev) => {
        const filtered = prev.filter((c) => c.id !== conversation.id);
        const updated =
          conversation.id === selectedId ? { ...conversation, unreadCount: 0 } : conversation;
        return [updated, ...filtered];
      });

      if (conversation.id === selectedId) {
        setMessages((prev) => {
          if (prev.some((m) => m.id === message.id)) return prev;
          return [...prev, message];
        });
        setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
      }
    };

    const onMessageUpdated = (updatedMsg: Message) => {
      setMessages((prev) => prev.map((m) => (m.id === updatedMsg.id ? updatedMsg : m)));
    };

    sock.on('message:new', onMessageNew);
    sock.on('message:updated', onMessageUpdated);
    return () => {
      sock.off('message:new', onMessageNew);
      sock.off('message:updated', onMessageUpdated);
    };
  }, [selectedId]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !draft.trim() || sending) return;
    setSending(true);
    try {
      const msg = await apiFetch<Message>(`/api/conversations/${selectedId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body: draft.trim() }),
      });
      setDraft('');
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    } finally {
      setSending(false);
    }
  };

  const handleStatusChange = async (status: Conversation['status']) => {
    if (!selectedId) return;
    const updated = await apiFetch<Conversation>(`/api/conversations/${selectedId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
  };

  return (
    <AppShell>
      <div className="flex h-full">
        {/* Conversation List */}
        <div className="flex w-96 flex-col border-r border-slate-800/80 bg-[#0b101d]">
          <div className="border-b border-slate-800/80 p-4">
            <h1 className="mb-3 text-base font-semibold text-white">Единое окно чатов</h1>
            <div className="flex gap-1.5 text-xs">
              {(['ALL', 'WHATSAPP', 'TELEGRAM', 'MAX'] as const).map((ch) => (
                <button
                  key={ch}
                  onClick={() => setFilterChannel(ch)}
                  className={`rounded-lg px-2.5 py-1.5 font-medium transition ${
                    filterChannel === ch
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-800/70 text-slate-400 hover:text-white'
                  }`}
                >
                  {ch === 'ALL' ? 'Все' : ch === 'WHATSAPP' ? 'WhatsApp' : ch === 'TELEGRAM' ? 'Telegram' : 'MAX'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60">
            {conversations.length === 0 && (
              <div className="p-8 text-center text-sm text-slate-500">
                Чатов пока нет. Запустите рассылку или дождитесь входящих сообщений.
              </div>
            )}
            {conversations.map((conv) => (
              <button
                key={conv.id}
                onClick={() => setSelectedId(conv.id)}
                className={`w-full p-4 text-left transition ${
                  selectedId === conv.id ? 'bg-indigo-600/15' : 'hover:bg-slate-800/40'
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        conv.channel === 'WHATSAPP'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : conv.channel === 'TELEGRAM'
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-purple-500/20 text-purple-300'
                      }`}
                    >
                      {conv.channel === 'WHATSAPP' ? 'WA' : conv.channel === 'TELEGRAM' ? 'TG' : 'MAX'}
                    </span>
                    <span className="truncate text-sm font-medium text-white">
                      {conv.contact.name || conv.contact.phone}
                    </span>
                  </div>
                  {conv.unreadCount > 0 && (
                    <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-indigo-600 px-1.5 text-[11px] font-semibold text-white">
                      {conv.unreadCount}
                    </span>
                  )}
                </div>
                <div className="truncate text-xs text-slate-400">
                  {conv.lastMessage || 'Нет сообщений'}
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                  <span>{conv.account.label}</span>
                  <span>
                    {new Date(conv.lastMessageAt).toLocaleTimeString('ru-RU', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* Active Chat Window */}
        <div className="flex flex-1 flex-col bg-[#090d16]">
          {!selected ? (
            <div className="flex flex-1 items-center justify-center text-sm text-slate-500">
              Выберите диалог слева, чтобы посмотреть переписку и ответить клиенту
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0d1321] px-6 py-3.5">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-white">
                      {selected.contact.name || selected.contact.phone}
                    </h2>
                    <span className="text-xs text-slate-400">{selected.contact.phone}</span>
                  </div>
                  <div className="text-xs text-slate-500">
                    Канал: {selected.channel} · Рабочий аккаунт: {selected.account.label}
                  </div>
                </div>
                <select
                  value={selected.status}
                  onChange={(e) => handleStatusChange(e.target.value as Conversation['status'])}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 outline-none"
                >
                  <option value="OPEN">Открыт</option>
                  <option value="IN_PROGRESS">В работе</option>
                  <option value="CLOSED">Закрыт</option>
                </select>
              </div>

              <div className="flex-1 overflow-y-auto p-6 space-y-3">
                {messages.map((msg) => {
                  const isOut = msg.direction === 'OUTGOING';
                  return (
                    <div key={msg.id} className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-lg rounded-2xl px-4 py-2.5 text-sm ${
                          isOut
                            ? 'bg-indigo-600 text-white rounded-br-sm'
                            : 'bg-slate-800 text-slate-100 rounded-bl-sm'
                        }`}
                      >
                        <div className="whitespace-pre-wrap break-words">{msg.body}</div>
                        <div
                          className={`mt-1 flex items-center justify-end gap-1 text-[10px] ${
                            isOut ? 'text-indigo-200' : 'text-slate-400'
                          }`}
                        >
                          <span>
                            {new Date(msg.createdAt).toLocaleTimeString('ru-RU', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          {isOut && (
                            <>
                              {msg.status === 'PENDING' && <Clock className="h-3 w-3" />}
                              {msg.status === 'SENT' && <Check className="h-3 w-3" />}
                              {(msg.status === 'DELIVERED' || msg.status === 'READ') && (
                                <CheckCheck className="h-3 w-3" />
                              )}
                              {msg.status === 'FAILED' && (
                                <span title={msg.error || 'Ошибка отправки'}>
                                  <AlertCircle className="h-3 w-3 text-rose-300" />
                                </span>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>

              <form
                onSubmit={handleSend}
                className="flex items-center gap-3 border-t border-slate-800/80 bg-[#0d1321] p-4"
              >
                <input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="Написать ответ клиенту..."
                  className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-sm text-white outline-none focus:border-indigo-500"
                />
                <button
                  type="submit"
                  disabled={sending || !draft.trim()}
                  className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                  Отправить
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </AppShell>
  );
}
